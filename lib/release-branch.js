'use strict';

// Who writes `refs/heads/release/<version>`: the area's release App, never a job on a working branch (#929). A run that cuts on the
// default branch makes the release commits with its own job token, writes no ref, and uploads a request, the artifact
// `release-branch` holding `release-branch.json`:
//
//   { "repo": "<owner>/<name>", "branch": "release/X.Y.Z", "commit": "<40-hex>", "mode": "create" | "fast-forward" | "replace" | "plan", "from": "<40-hex>" | null }
//
// A keyed job on `main` (the router's `branch` job, or turbot/shipyard's hub step for a plugin) then places the ref, trusting nothing
// but what it reads from GitHub:
//
//   parseRequest   the request's shape: exactly those five keys, a release branch, full commit ids, a known mode, and `from` null
//                  exactly for `create`.
//   checkCutRun    the run that asks: a run of this repo (and of no fork), on its default branch at a commit that branch's tip was at
//                  (a tag named like the branch gives a run the branch's name), not yet completed, and one of three
//                  sources, each held to its modes: the fixed caller `shipyard-release.yml` (a dispatch: any mode), a workflow of the
//                  repo's own that calls the published `cut.yml` at the run's own commit (a dispatch or a schedule: `create`,
//                  `fast-forward`, `replace`), and the repo's candidate test `test-candidate.yml` (a dispatch: `plan` alone).
//   readRequest    the run's newest `release-branch` artifact (lib/run-artifact.js `pickArtifact`), downloaded and parsed.
//   checkPlace     the mode's check of the ref below, read-only: the keyed jobs run it before the App's token is made.
//   place          the one write, with `writer` (a client made from the App's token) and nothing else: `create` makes a ref that is
//                  not there; `fast-forward` moves it from `from` with `force: false`; `replace` moves it from `from` with
//                  `force: true`; `plan` moves it from `from` with `force: false` when every commit above `from` is a production-plan
//                  commit (lib/candidate-test.js `planCommit`). A ref already at `commit` is placed, with no write; every refusal
//                  writes nothing.
//   findWaitingRun the hub's lookup, given no run: the newest unfinished dispatch of `shipyard-release.yml` on the default branch,
//                  at a commit that branch's tip was at, whose request names a ref not yet at its commit.
//   awaitBranch    what the asking run's `await` job runs: it starts the router's `branch` action on `main` (none for a plugin, whose
//                  step is central and polls on its own) and waits until the ref is at the request's commit.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { GitHubError } = require('./github');
const { ReleaseError, Refusal } = require('./release-git');
const { ownedByWorkflows } = require('./route');
const { pickArtifact } = require('./run-artifact');
const { planCommit, releaseOf, PLAN_LIMIT } = require('./candidate-test');
const { dispatchInputs } = require('./dispatch-inputs');

const ARTIFACT = 'release-branch';
const REQUEST_FILE = 'release-branch.json';
// The fixed caller every repo has, and the repo's own candidate test: the two sources named by their file.
const ROUTER_FILE = 'shipyard-release.yml';
const ROUTER_PATH = `.github/workflows/${ROUTER_FILE}`;
const CONFIG_PATH = '.github/shipyard.yml';
const CANDIDATE_TEST_PATH = '.github/workflows/test-candidate.yml';
// The branch the router's `branch` job runs on: `main` holds the `release` environment's key.
const KEY_BRANCH = 'main';
const MODES = Object.freeze(['create', 'fast-forward', 'replace', 'plan']);
const KEYS = Object.freeze(['repo', 'branch', 'commit', 'mode', 'from']);
// Which modes each source may ask for (decision 3 of #929).
const SOURCE_MODES = Object.freeze({
  router: MODES,
  caller: Object.freeze(['create', 'fast-forward', 'replace']),
  'candidate-test': Object.freeze(['plan']),
});
const SOURCE_EVENTS = Object.freeze({
  router: Object.freeze(['workflow_dispatch']),
  caller: Object.freeze(['workflow_dispatch', 'schedule']),
  'candidate-test': Object.freeze(['workflow_dispatch']),
});
const SOURCE_NAMES = Object.freeze({
  router: `the fixed caller ${ROUTER_PATH}`,
  caller: 'a workflow of the repo\'s own that calls the published cut.yml',
  'candidate-test': `the repo's candidate test ${CANDIDATE_TEST_PATH}`,
});

// The release-branch shape the rest of Shipyard reads (workflows/hub-release.yml, lib/candidate-test.js).
const RELEASE_BRANCH = /^release\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_ID = /^[1-9][0-9]{0,18}$/;
// A workflow file of the repo, as a run's `path` names it.
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;

// How long the asking run waits for the ref: an in-repo area's `branch` job starts at once; a plugin's central step polls every 15 minutes.
const WAIT_MS = 15 * 60 * 1000;
const PLUGIN_WAIT_MS = 45 * 60 * 1000;
const POLL_MS = 15 * 1000;
// The reads of the ref in a row that may fail before the wait gives up.
const READ_FAILURES_MAX = 5;
// The most a request file may be: five short keys.
const REQUEST_MAX_BYTES = 4096;
// The default branch's changes read in one call (GitHub's most): far more than a branch moves while a cut waits.
const ACTIVITY_PAGE = 100;

const lower = (s) => String(s || '').toLowerCase();
const short = (sha) => String(sha || '').slice(0, 7);
const show = (value, max = 80) => {
  const text = JSON.stringify(String(value));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// A run's workflow file, `.github/workflows/<file>`; GitHub may add `@<ref>`.
const workflowPath = (run) => String((run && run.path) || '').replace(/@.*$/, '');
const fullName = (x) => lower(x && x.full_name);
// A run of the repo's own branches: both the repo it ran in and the repo its commit came from are the repo.
const sameRepo = (run, repo) => fullName(run.repository) === lower(repo) && fullName(run.head_repository) === lower(repo);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Whether the default branch's tip was ever at the run's commit: null when it was, else what was seen, for a Refusal. GitHub names a
 * run on a tag by the tag's name, so a writer's tag named like the default branch, at a commit of their own, gives a run that branch's
 * `head_branch`: only the commit shows which files the run ran. A commit the branch merely reaches is not enough either: a merged
 * branch's own commits (one adding a workflow, the next taking it out) are reached and were never reviewed alone. A run of the branch
 * starts at its tip, so its commit is the tip now, or one the branch's activity shows it moving to or from. The tip and the activity
 * are read by the full ref, `refs/heads/<branch>`, which a tag of the same name never answers.
 */
async function offDefaultBranch(github, repo, defaultBranch, run) {
  const sha = run.head_sha;
  const tip = await github.getRefSha(repo, `heads/${defaultBranch}`);
  if (!tip) return `${defaultBranch}, the default branch, is not there`;
  if (tip === sha) return null;
  const ref = `refs/heads/${defaultBranch}`;
  const read = await github.listBranchActivity(repo, defaultBranch);
  const changes = read.filter((e) => e && e.ref === ref);
  if (changes.some((e) => e.before === sha || e.after === sha)) return null;
  // The newest changes come first: a full page whose oldest is newer than the run may not reach back to the run's start.
  const began = Date.parse(String(run.created_at || ''));
  const oldest = changes.length ? Date.parse(String(changes[changes.length - 1].timestamp || '')) : NaN;
  if (read.length >= ACTIVITY_PAGE && !(oldest <= began)) {
    return `${defaultBranch}, the default branch, moved more than ${ACTIVITY_PAGE} times since, so whether its tip was at it could not be read: cut again`;
  }
  return `${defaultBranch}, the default branch, was never at it (its tip is ${short(tip)}): a commit the branch reaches only through a merge, or does not hold, is not a commit a run of the branch starts at`;
}

/**
 * The request a cut run uploads, checked for its shape alone: a Refusal naming what is wrong, else the request, frozen.
 * @param {string} text the text of release-branch.json
 */
function parseRequest(text) {
  let value;
  try {
    value = JSON.parse(String(text));
  } catch {
    throw new Refusal(`${REQUEST_FILE} is not JSON. Nothing was placed`);
  }
  if (!isObject(value)) throw new Refusal(`${REQUEST_FILE} is not an object of the keys ${KEYS.join(', ')}. Nothing was placed`);
  const extra = Object.keys(value).filter((k) => !KEYS.includes(k));
  const missing = KEYS.filter((k) => !Object.hasOwn(value, k));
  if (extra.length || missing.length) {
    const said = [missing.length ? `lacks ${missing.join(', ')}` : '', extra.length ? `has ${extra.slice(0, 5).map((k) => show(k, 30)).join(', ')}, which it may not` : ''].filter(Boolean).join(' and ');
    throw new Refusal(`${REQUEST_FILE} ${said}: a request holds exactly ${KEYS.join(', ')}. Nothing was placed`);
  }
  const {
    repo, branch, commit, mode, from,
  } = value;
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Refusal(`the request's repo ${show(repo, 60)} is not <owner>/<name>. Nothing was placed`);
  if (typeof branch !== 'string' || !RELEASE_BRANCH.test(branch)) throw new Refusal(`the request's branch ${show(branch, 60)} is not a release branch (release/X.Y.Z). Nothing was placed`);
  if (typeof commit !== 'string' || !SHA.test(commit)) throw new Refusal(`the request's commit ${show(commit, 60)} is not a full 40-character commit id. Nothing was placed`);
  if (!MODES.includes(mode)) throw new Refusal(`the request's mode ${show(mode, 40)} is none of ${MODES.join(', ')}. Nothing was placed`);
  if (mode === 'create') {
    if (from !== null) throw new Refusal(`the request's mode is create, so its from must be null, not ${show(from, 60)}: a new branch moves from nothing. Nothing was placed`);
  } else if (typeof from !== 'string' || !SHA.test(from)) {
    throw new Refusal(`the request's mode is ${mode}, so its from must be the full 40-character commit the branch is at, not ${show(from, 60)}. Nothing was placed`);
  }
  return Object.freeze({
    repo, branch, commit, mode, from,
  });
}

/** Refuses a mode its source may not ask for. */
function checkMode(source, mode, runId) {
  if (!Object.hasOwn(SOURCE_MODES, source)) throw new ReleaseError(`${show(source, 30)} is no source of a release-branch request`);
  if (!SOURCE_MODES[source].includes(mode)) {
    throw new Refusal(`run ${runId} is a run of ${SOURCE_NAMES[source]}, which may ask only for ${SOURCE_MODES[source].join(', ')}, not ${show(mode, 30)}. Nothing was placed`);
  }
}

/**
 * Checks that run `run` (its id) may ask for a release branch of `repo`, from GitHub alone: `{ run, source }` when it may, a Refusal
 * naming what it saw when it may not. `mode`, when given, is checked against the source too.
 */
async function checkCutRun({
  github, run: runId, repo, defaultBranch, mode,
}) {
  if (!RUN_ID.test(String(runId))) throw new ReleaseError(`--run ${show(runId, 40)} is not a run id: it is the number of a workflow run`);
  if (typeof defaultBranch !== 'string' || !defaultBranch) throw new ReleaseError(`the default branch of ${repo} is not known`);
  const name = `run ${runId}`;
  const run = await github.getWorkflowRun(repo, runId);
  if (!run) throw new Refusal(`${name} is not a run of ${repo}. Nothing was placed`);
  if (fullName(run.repository) !== lower(repo)) throw new Refusal(`${name} ran in ${show(run.repository && run.repository.full_name, 60)}, not in ${repo}. Nothing was placed`);
  if (fullName(run.head_repository) !== lower(repo)) {
    throw new Refusal(`${name} ran on a commit of ${show(run.head_repository && run.head_repository.full_name, 60)}, not of ${repo}: a fork's run never asks for a release branch. Nothing was placed`);
  }
  if (run.head_branch !== defaultBranch) {
    throw new Refusal(`${name} ran on ${show(run.head_branch || 'no branch', 60)}, not on ${defaultBranch}, the default branch: only a run of the default branch's reviewed files asks for a release branch. Nothing was placed`);
  }
  if (run.status === 'completed') throw new Refusal(`${name} has completed (${show(run.conclusion || 'no result', 30)}): only a run still waiting for its branch asks for one. Nothing was placed`);
  if (!SHA.test(String(run.head_sha))) throw new Refusal(`GitHub gave no commit for ${name}. Nothing was placed`);
  const off = await offDefaultBranch(github, repo, defaultBranch, run);
  if (off) {
    throw new Refusal(`${name} ran at ${short(run.head_sha)}, and ${off}. A tag named like the default branch gives a run its name, so only a run at a commit the default branch's tip was at asks for a release branch. Nothing was placed`);
  }
  const file = workflowPath(run);
  let source;
  if (file === ROUTER_PATH) source = 'router';
  else if (file === CANDIDATE_TEST_PATH) source = 'candidate-test';
  else {
    if (!WORKFLOW_PATH.test(file)) throw new Refusal(`${name} is a run of ${show(file || 'no workflow', 80)}, none of the three that may ask for a release branch. Nothing was placed`);
    // The file as the run ran it: the default branch's tip may say something else.
    const text = await github.getFileText(repo, file, run.head_sha);
    if (text === null || text === undefined || !ownedByWorkflows([text]).includes('cut')) {
      throw new Refusal(`${name} is a run of ${file}, which at the run's commit ${short(run.head_sha)} ${text === null || text === undefined ? 'is not there' : 'does not call the published cut.yml'}: it is none of ${ROUTER_PATH}, a caller of cut.yml and ${CANDIDATE_TEST_PATH}. Nothing was placed`);
    }
    source = 'caller';
  }
  if (!SOURCE_EVENTS[source].includes(run.event)) {
    throw new Refusal(`${name} is a ${show(run.event || 'no', 30)} run of ${file}: ${SOURCE_NAMES[source]} asks for a release branch only from a ${SOURCE_EVENTS[source].join(' or ')} run. Nothing was placed`);
  }
  if (mode !== undefined) checkMode(source, mode, runId);
  return { run, source };
}

/**
 * The request run `runId` uploaded as its newest `release-branch` artifact: `{ state: 'picked', request }`, or `{ state }` (`none`,
 * `expired`, `unordered`) when there is none to read. A request that is not one is a Refusal.
 */
async function readRequest({
  github, repo, runId, tmp = process.env.RUNNER_TEMP || os.tmpdir(),
}) {
  const picked = pickArtifact(await github.listRunArtifacts(repo, runId), ARTIFACT);
  if (picked.state !== 'picked') return { state: picked.state };
  const { artifact } = picked;
  if (!Number.isSafeInteger(artifact.id) || artifact.id < 1) throw new GitHubError(`GitHub gave no id for the artifact ${ARTIFACT} of run ${runId}`, 200);
  const zip = await github.downloadArtifact(repo, artifact.id);
  const dir = fs.mkdtempSync(path.join(tmp, 'shipyard-release-branch-'));
  try {
    const file = path.join(dir, 'artifact.zip');
    fs.writeFileSync(file, zip);
    const files = path.join(dir, 'files');
    fs.mkdirSync(files);
    try {
      execFileSync('unzip', ['-q', '-o', file, REQUEST_FILE, '-d', files], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      if (e.code === 'ENOENT') throw new ReleaseError('unzip is not installed, so the request could not be read');
      throw new Refusal(`the artifact ${ARTIFACT} (id ${artifact.id}) of run ${runId} holds no ${REQUEST_FILE}. Nothing was placed`);
    }
    const at = path.join(files, REQUEST_FILE);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) throw new Refusal(`the artifact ${ARTIFACT} (id ${artifact.id}) of run ${runId} holds no file ${REQUEST_FILE}. Nothing was placed`);
    if (stat.size > REQUEST_MAX_BYTES) throw new Refusal(`${REQUEST_FILE} of run ${runId} is ${stat.size} bytes: a request is five short keys. Nothing was placed`);
    return { state: 'picked', request: parseRequest(fs.readFileSync(at, 'utf8')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The commits from `from` (not counted) up to `commit` are each a production-plan commit of the branch's release, at most PLAN_LIMIT
// of them, or a Refusal naming the first that is not.
async function checkPlanCommits(github, repo, request) {
  const { tag } = releaseOf(request.branch);
  let sha = request.commit;
  for (let n = 0; sha !== request.from; n += 1) {
    if (n >= PLAN_LIMIT) {
      throw new Refusal(`${short(request.commit)} is more than ${PLAN_LIMIT} commits above ${short(request.from)}, or not above it at all: a plan request places at most ${PLAN_LIMIT} production-plan commits above the branch's tip. Nothing was placed`);
    }
    const { problem, parent } = await planCommit(github, repo, sha, tag);
    if (problem) throw new Refusal(`${problem}, so it is not a production-plan commit (one parent, changing only releases/${tag}/): a plan request places only those above ${short(request.from)}. Nothing was placed`);
    if (!parent) throw new Refusal(`${short(sha)} has no parent, so ${short(request.commit)} is not above ${short(request.from)}. Nothing was placed`);
    sha = parent;
  }
}

/**
 * The mode's check of the request's ref as GitHub holds it, read with `github` alone and writing nothing: `{ due: false }` when the
 * ref is already at the commit, `{ due: true }` when the one write may be made, a Refusal when it may not. The keyed jobs run it
 * (`release-branch --check`) before the App's token is made, and `place` runs it again straight before the write.
 */
async function checkPlace({ github, repo, request }) {
  if (lower(request.repo) !== lower(repo)) throw new Refusal(`the request is for ${show(request.repo, 60)}, not ${repo}, the repo this step places a branch in. Nothing was placed`);
  const { branch, commit, mode, from } = request;
  const at = await github.getRefSha(repo, `heads/${branch}`);
  if (at === commit) return { due: false, branch, commit, mode };
  if (mode === 'create') {
    if (at) throw new Refusal(`${branch} of ${repo} is already there, at ${short(at)}, not at ${short(commit)}: a create request makes a branch that is not there. Nothing was placed`);
  } else if (at !== from) {
    throw new Refusal(`${branch} of ${repo} is ${at ? `at ${short(at)}` : 'not there'}, not at ${short(from)}, where the ${mode} request expects it: it moved since the run read it. Nothing was placed`);
  }
  if (mode === 'plan') await checkPlanCommits(github, repo, request);
  return { due: true, branch, commit, mode };
}

/**
 * Places the request's ref with `writer`, the one client made from the App's token, after `checkPlace`. `{ placed: true, wrote }`:
 * `wrote` false when the ref was already at the commit. A Refusal writes nothing.
 */
async function place({
  github, writer, repo, request,
}) {
  const { due } = await checkPlace({ github, repo, request });
  const { branch, commit, mode, from } = request;
  if (!due) return { placed: true, wrote: false, branch, commit, mode };
  try {
    if (mode === 'create') await writer.createBranch(repo, branch, commit);
    else if (mode === 'replace') await writer.replaceBranch(repo, branch, commit);
    else await writer.updateBranch(repo, branch, commit);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 422) {
      throw new Refusal(`GitHub refused to ${mode === 'create' ? 'create' : 'move'} ${branch} of ${repo} to ${short(commit)} (${e.message}): the branch moved, or the commit is not ${mode === 'create' ? 'there' : `above ${short(from)}`}. Nothing was placed`);
    }
    throw e;
  }
  return { placed: true, wrote: true, branch, commit, mode };
}

/**
 * The hub's lookup for a repo it is given no run of: the newest unfinished `workflow_dispatch` run of the fixed caller on the
 * default branch, at a commit that branch's tip was at, that holds a request whose ref is not yet at its commit. `{ runId, request, defaultBranch }`, or null when none waits.
 */
async function findWaitingRun({ github, repo, tmp }) {
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new GitHubError(`${repo} could not be read`, 404);
  const runs = (await github.listDispatchedRuns(repo, ROUTER_FILE))
    .filter((r) => r && r.status !== 'completed' && r.event === 'workflow_dispatch' && r.head_branch === defaultBranch
      && workflowPath(r) === ROUTER_PATH && sameRepo(r, repo) && RUN_ID.test(String(r.id)))
    .sort((a, b) => Number(b.id) - Number(a.id));
  for (const run of runs) {
    const read = await readRequest({
      github, repo, runId: String(run.id), tmp,
    });
    if (read.state !== 'picked') continue;
    if (lower(read.request.repo) !== lower(repo)) continue;
    if ((await github.getRefSha(repo, `heads/${read.request.branch}`)) === read.request.commit) continue;
    // A run on a same-named tag, at a commit the default branch's tip was never at, is no waiting run: it would hide an older one.
    if (!SHA.test(String(run.head_sha)) || await offDefaultBranch(github, repo, defaultBranch, run)) continue;
    return { runId: String(run.id), request: read.request, defaultBranch };
  }
  return null;
}

/** The inputs of the fixed caller's `branch` action for the asking run, built as every Shipyard dispatch is (lib/dispatch-inputs.js). */
function branchInputs(runId) {
  const id = Number(runId);
  if (!RUN_ID.test(String(runId)) || !Number.isSafeInteger(id)) throw new ReleaseError(`--run ${show(runId, 40)} is not a run id: it is the number of a workflow run`);
  return dispatchInputs(ROUTER_FILE, 'branch', { run: id }, {});
}

/**
 * Asks for the request's ref and waits for it: dispatches the fixed caller's `branch` action on `main` for run `runId` (none for a
 * plugin, whose central step finds the run itself), then reads the ref every POLL_MS until it is at the commit, for `wait` (15 minutes,
 * 45 for a plugin). `{ placed: true, waitedMs }`; a Refusal when the dispatch is refused for want of the files on `main`, or the wait ends.
 */
async function awaitBranch({
  github, repo, request, runId, plugin = false, wait, now = Date.now, sleep = sleepFor, pollMs = POLL_MS, say = () => {},
}) {
  if (lower(request.repo) !== lower(repo)) throw new Refusal(`the request is for ${show(request.repo, 60)}, not ${repo}, the repo this run is of. Nothing was placed`);
  const limit = wait === undefined ? (plugin ? PLUGIN_WAIT_MS : WAIT_MS) : wait;
  const { branch, commit } = request;
  const inputs = branchInputs(runId);
  if (!plugin) {
    try {
      await github.dispatchWorkflow(repo, ROUTER_FILE, KEY_BRANCH, inputs);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      if (e.status === 404) {
        throw new Refusal(`${KEY_BRANCH} of ${repo} has no ${ROUTER_PATH} to start (GitHub answered 404): the release branch is placed by the branch job of ${ROUTER_PATH} on ${KEY_BRANCH}, which reads ${CONFIG_PATH} there too. Nothing was placed. Put both files on ${KEY_BRANCH} through a PR into ${KEY_BRANCH}, byte for byte the same as on the default branch, then cut again`);
      }
      throw new GitHubError(`could not start the branch action of ${ROUTER_FILE} on ${KEY_BRANCH}: ${e.message}`, e.status);
    }
    say(`Started the branch action of ${ROUTER_FILE} on ${KEY_BRANCH} for run ${runId}: waiting for ${branch} to be at ${short(commit)}.`);
  } else {
    say(`Waiting for turbot/shipyard's hub-release workflow to place ${branch} at ${short(commit)}: it looks every 15 minutes.`);
  }
  const began = now();
  let failures = 0;
  let at = null;
  for (;;) {
    try {
      at = await github.getRefSha(repo, `heads/${branch}`);
      failures = 0;
    } catch (e) {
      if (!(e instanceof GitHubError) || ++failures >= READ_FAILURES_MAX) throw e;
      say(`Could not read ${branch} (${e.message}); trying again.`);
    }
    if (at === commit) {
      say(`${branch} is at ${short(commit)}.`);
      return { placed: true, waitedMs: now() - began };
    }
    if (now() - began >= limit) {
      const where = at ? `at ${short(at)}` : 'not there';
      const read = plugin
        ? "read turbot/shipyard's hub-release workflow's runs, whose branch step places it"
        : `read the run of ${ROUTER_PATH} on ${KEY_BRANCH} that this run started (action branch, run ${runId}), whose branch job places it`;
      throw new Refusal(`refs/heads/${branch} of ${repo} is ${where}, not at ${commit}, after ${Math.round(limit / 60000)} minutes: ${read}`);
    }
    await sleep(pollMs);
  }
}

module.exports = {
  parseRequest,
  checkCutRun,
  checkMode,
  readRequest,
  checkPlace,
  place,
  findWaitingRun,
  awaitBranch,
  branchInputs,
  ARTIFACT,
  REQUEST_FILE,
  MODES,
  SOURCE_MODES,
  WAIT_MS,
  PLUGIN_WAIT_MS,
  POLL_MS,
};
