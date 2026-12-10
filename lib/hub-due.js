'use strict';

// The hub's central steps (docs/release-hub.md): a plugin repo holds no key, so turbot/shipyard's `hub-release` workflow gates and
// tags its releases from outside, and learns of an approval and a merge by polling (decision 5 of #18). This file answers the
// two questions that poll and the two central steps ask:
//
//   - which steps are due now in the area's repos (`dueSteps`, run by `shipyard hub-due`): a gate for an approved open release
//     PR whose head the App has not gated since the last thing that could change its verdict, a tag for the newest release
//     PR merged into `main` while its tag, its Release, its Shipped comment or its merge-back is still to make, and a branch
//     (#929) for a repo whose cut waits for its release branch: the hub App places `release/<version>`, never the plugin's job;
//   - whether a repo is one the central steps may act on (`checkHubRepo`, run by `shipyard release-gate --repo` and
//     `shipyard tag --repo`): its `release_area` property is the area given, and the config on its `main` has the kind given.
//
// It reads GitHub only and writes nothing.
//
// The branch step is due (`branchDue`) while an unfinished `workflow_dispatch` run of the fixed caller on the repo's default branch
// holds a `release-branch` artifact and its `branch-await / await` job has not finished. That job waits until the ref is at the
// request's commit and ends within a few seconds of it (lib/release-branch.js `awaitBranch`), so "its await job is still going" is
// "its ref is not yet at its commit" read from the run's job list. The poll reads with the Start App's token, which holds no
// `actions` permission (docs/plan.md, the Start App's decision): GitHub lets any token list the runs, jobs and artifacts of a public
// repo, but downloads an artifact only for a token with `actions: read`. So the poll never opens the request: the branch job does,
// with the hub App's read token, through `shipyard release-branch --check --repo` (`findWaitingRun`) before its write token is made,
// and `--place` checks the run, the request and the ref again before it writes. A private repo's runs are not the Start App's to read; GitHub answers 404 and its
// branch step is never due: a person starts it by hand (`step: branch` with the repo).
//
// What the branch look costs: one call a repo a pass (the fixed caller's dispatched runs) while no run of it is going, and three more
// for a repo with an unfinished one (its default branch, the run's jobs, the run's artifacts). For the 4 pilot repos that is 4 calls a
// pass more (about 24 a pass and 96 an hour with the gate and the tag); for all 327 it is 327 a pass more (about 1,980 a pass and
// 7,900 an hour), still under the Start App's 12,500 an hour.

const { GitHubError } = require('./github');
const { Refusal } = require('./release-git');
const { workBranchOf } = require('./merge-back');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { PROPERTY } = require('./schedule');
const { RELEASE_STATUS, SECOND_APPROVER_WAIT } = require('./record');
const { checkRunFinished } = require('./check-run');
const { pickArtifact } = require('./run-artifact');
const { ARTIFACT } = require('./release-branch');

// A release merged longer ago than this is not looked at: its tag was made, or a person has taken it over (lib/start.js
// `releasePulls` reads the same window).
const RECENT_MERGE_MS = 14 * 24 * 60 * 60 * 1000;
// The branch a hub release PR goes into, the one the central steps act on.
const RELEASE_BASE = 'main';
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;
// The fixed caller whose cut asks for a release branch, and the job of that run that waits for it: workflows/router.yml's
// `branch-await`, which calls release-branch.yml's `await`. GitHub names a called job `<the caller's job> / <its own>`, after any
// outer caller's name.
const ROUTER_FILE = 'shipyard-release.yml';
const ROUTER_PATH = `.github/workflows/${ROUTER_FILE}`;
const AWAIT_JOB = /(?:^|\/ )branch-await \/ await$/;
const RUN_ID = /^[1-9][0-9]{0,18}$/;

const show = (value, max = 80) => {
  const text = JSON.stringify(String(value));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const time = (iso) => {
  const t = Date.parse(String(iso || ''));
  return Number.isFinite(t) ? t : null;
};
const sameRepo = (p, repo) => Boolean(p && p.head && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase());
// A release PR of the repo into `main`, as `shipyard cut` opens it: a `release/X.Y.Z` branch of the same repo.
const isReleasePr = (p, repo) => sameRepo(p, repo) && RELEASE_HEAD.test(String(p.head.ref)) && Boolean(p.base) && p.base.ref === RELEASE_BASE;

// The App's own `shipyard/release` check runs: by the App's id when it is given, else any check run of that name.
const ownGate = (appId) => (r) => Boolean(r) && r.name === RELEASE_STATUS && (appId === null || (r.app && Number(r.app.id) === appId));
// Newest first: a check run's id grows with each one GitHub makes, a re-run included.
const newestFirst = (a, b) => (Number(b.id) || 0) - (Number(a.id) || 0);

/**
 * Whether the gate is due for an open release PR: an `APPROVED` review at its head, and the App's newest `shipyard/release`
 * there absent, not finished, or finished without success and older than a review at the head or a finished check run at the
 * head that is not the App's own; a gate that waits only for a second approval (`SECOND_APPROVER_WAIT`) is due on the same two things,
 * not on every poll. Two reads: the reviews, then (only for an approved head) the head's check runs.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function gateDue({
  github, repo, pr, appId = null,
}) {
  const head = pr.head && pr.head.sha;
  const reviews = (await github.listPullReviews(repo, pr.number)).filter((r) => r && r.commit_id === head);
  if (!reviews.some((r) => String(r.state).toUpperCase() === 'APPROVED')) return { due: false, why: 'no approval of its head' };
  const runs = await github.listCheckRuns(repo, head);
  const own = ownGate(appId);
  const gate = runs.filter(own).sort(newestFirst)[0];
  if (!gate) return { due: true, why: `approved, and no ${RELEASE_STATUS} at its head` };
  if (!checkRunFinished(gate)) {
    // A gate that waits only for one more approval (the head's approval covers part of the changes) changes with a review of
    // the head, or a check run at the head that finishes (it may fail, which holds), so it is not posted again every poll
    // until one of them comes.
    const since = time(gate.started_at);
    const waitsForApproval = String((gate.output && gate.output.title) || '').startsWith(SECOND_APPROVER_WAIT);
    if (waitsForApproval && since !== null && !reviews.some((r) => time(r.submitted_at) > since)
      && !runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > since)) {
      return { due: false, why: `${RELEASE_STATUS} at its head waits for a second approval, and nothing there is newer` };
    }
    return { due: true, why: `approved, and the ${RELEASE_STATUS} at its head is not finished` };
  }
  if (gate.conclusion === 'success') return { due: false, why: `${RELEASE_STATUS} passed at its head` };
  const at = time(gate.completed_at);
  if (at === null) return { due: true, why: `${RELEASE_STATUS} at its head has no time it finished` };
  // A HOLD does not end the gating of a head: a second approval (rule 9) or a check run again changes the verdict.
  if (reviews.some((r) => time(r.submitted_at) > at)) return { due: true, why: `a review of its head came after the ${RELEASE_STATUS} that did not pass` };
  if (runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > at)) {
    return { due: true, why: `a check run at its head finished after the ${RELEASE_STATUS} that did not pass` };
  }
  return { due: false, why: `${RELEASE_STATUS} did not pass at its head, and nothing there is newer` };
}

// The work branch the cut recorded, read as the merge-back reads it (lib/merge-back.js `workBranchOf`, which walks down from the
// head to the cut commit). A cut that recorded none, or one out of reach, is no branch: a person's to do.
async function workBranchOfHead(github, repo, pr, tag) {
  try {
    return { branch: await workBranchOf(github, repo, pr.head.sha, tag) };
  } catch (e) {
    if (e instanceof Refusal) return { branch: null };
    throw e;
  }
}

/**
 * Whether the tag is due for a release PR merged into `main`: its tag is not made, or the tag is made and the work branch the cut
 * recorded does not hold the merge commit and no merge-back PR of it is in `open` (the repo's open PRs, already read). The central
 * tag makes the tag, the Release, the Shipped comment and the merge-back in that order and stops at the first that fails, so a
 * merge-back that is missing means a later run still has work. At most three reads: the tag, the head commit, the comparison.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function tagDue({
  github, repo, pr, open, tagPrefix = 'v',
}) {
  const tag = `${tagPrefix}${RELEASE_HEAD.exec(pr.head.ref)[1]}`;
  if (!(await github.getTagRef(repo, tag))) return { due: true, why: `${tag} is not tagged` };
  const { branch: into } = await workBranchOfHead(github, repo, pr, tag);
  if (!into) return { due: false, why: `${tag} is tagged, and the cut recorded no work branch to merge it back into: that is a person's to do` };
  const openBack = (open || []).find((p) => p && p.head && p.base && p.head.ref === RELEASE_BASE && p.base.ref === into && sameRepo(p, repo));
  if (openBack) return { due: false, why: `${tag} is tagged, and its merge-back #${openBack.number} is open` };
  const status = await github.compareStatus(repo, pr.merge_commit_sha, into);
  if (status === 'ahead' || status === 'identical') return { due: false, why: `${tag} is tagged, and ${into} holds it` };
  return { due: true, why: `${tag} is tagged, but ${into} does not hold it and no merge-back PR is open` };
}

// A run of the repo's own branches: both the repo it ran in and the repo its commit came from are the repo.
const runOfRepo = (r, repo) => [r.repository, r.head_repository].every((x) => Boolean(x) && String(x.full_name).toLowerCase() === repo.toLowerCase());

/**
 * Whether the branch step is due for a repo: the newest unfinished `workflow_dispatch` run of the fixed caller on its default branch
 * whose `branch-await / await` job has not finished and which holds a `release-branch` artifact (the header says why that is the ref
 * not yet placed). One read while no run is going; a workflow GitHub does not find (404) has no run waiting.
 * @returns {Promise<{due: boolean, why: string, run?: string}>}
 */
async function branchDue({ github, repo }) {
  let runs;
  try {
    runs = await github.listDispatchedRuns(repo, ROUTER_FILE);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return { due: false, why: `${repo} has no ${ROUTER_FILE} this token can read` };
    throw e;
  }
  const going = (runs || [])
    .filter((r) => r && r.status !== 'completed' && r.event === 'workflow_dispatch' && String(r.path || '').replace(/@.*$/, '') === ROUTER_PATH
      && runOfRepo(r, repo) && RUN_ID.test(String(r.id)))
    .sort((a, b) => Number(b.id) - Number(a.id));
  if (!going.length) return { due: false, why: `no run of ${ROUTER_FILE} is going` };
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new GitHubError(`${repo} could not be read`, 404);
  for (const run of going.filter((r) => r.head_branch === defaultBranch)) {
    const waiting = (await github.listRunJobs(repo, run.id)).find((j) => j && AWAIT_JOB.test(String(j.name)) && j.status !== 'completed');
    if (!waiting) continue;
    if (pickArtifact(await github.listRunArtifacts(repo, run.id), ARTIFACT).state !== 'picked') continue;
    return { due: true, why: `run ${run.id} on ${defaultBranch} waits for its release branch`, run: String(run.id) };
  }
  return { due: false, why: `no run of ${ROUTER_FILE} on ${defaultBranch} waits for its release branch` };
}

/**
 * Every step due in the area's repos, in the order of the repo names: `[{ repo, pr, step: 'gate' | 'tag', why }]`, and
 * `{ repo, step: 'branch', why }` (no PR) for a repo whose cut waits for its release branch. A repo whose `release_area` is not
 * `area` is never read past the org's property list. A repo that cannot be read is named in `failed` and the others are still
 * read; the branch look is read on its own, so a failure there (`step: 'branch'` in `failed`) leaves the repo's gate and tag found.
 * Writes nothing.
 */
async function dueSteps({
  github, org, area, appId = null, tagPrefix = 'v', now = Date.now(), property = PROPERTY,
}) {
  const repos = (await github.listOrgPropertyValues(org))
    .filter((r) => r.properties[property] === area)
    .map((r) => r.repo)
    .sort();
  const due = [];
  const failed = [];
  for (const repo of repos) {
    try {
      const open = await github.listOpenPulls(repo);
      for (const pr of open.filter((p) => isReleasePr(p, repo)).sort((a, b) => a.number - b.number)) {
        const d = await gateDue({
          github, repo, pr, appId,
        });
        if (d.due) due.push({ repo, pr: pr.number, step: 'gate', why: d.why });
      }
      const merged = (await github.listRecentClosedPulls(repo))
        .filter((p) => isReleasePr(p, repo) && time(p.merged_at) !== null && time(p.merged_at) >= now - RECENT_MERGE_MS)
        .sort((a, b) => time(b.merged_at) - time(a.merged_at))[0];
      if (merged) {
        const d = await tagDue({
          github, repo, pr: merged, open, tagPrefix,
        });
        if (d.due) due.push({ repo, pr: merged.number, step: 'tag', why: d.why });
      }
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      failed.push({ repo, error: e.message });
    }
    try {
      const d = await branchDue({ github, repo });
      if (d.due) due.push({ repo, step: 'branch', why: d.why });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      failed.push({ repo, step: 'branch', error: e.message });
    }
  }
  return { repos, due, failed };
}

/**
 * Refuses a repo the central steps may not act on: its `release_area` property is not `area`, or the config on its `main` is not
 * `.github/shipyard.yml` with `kind: <kind>`. Each check runs only when its value is given. Returns the repo's facts
 * (`{ defaultBranch, area }`, from lib/github.js `repoFacts`) when the area was checked, else null.
 * @throws {Refusal}
 */
async function checkHubRepo({
  github, repo, area, kind, warn = () => {},
}) {
  let facts = null;
  if (area !== undefined && area !== null) {
    facts = await github.repoFacts(repo);
    if (!facts) throw new Refusal(`${repo} is not a repo this token can read`);
    if (facts.area !== area) {
      throw new Refusal(`${repo}'s release_area is ${facts.area === null ? 'not set' : show(facts.area, 60)}, not ${show(area, 60)}: the central steps act only on the repos of their area`);
    }
  }
  if (kind !== undefined && kind !== null) {
    let loaded;
    try {
      loaded = await loadReaderConfig({ github, repo, ref: RELEASE_BASE }, { warn });
    } catch (e) {
      if (e instanceof GitHubError) throw e;
      throw new Refusal(`the config on ${RELEASE_BASE} of ${repo} cannot be read (${String(e.message).slice(0, 200)}), so its kind is not known`);
    }
    const found = loaded.file === YAML_FILE && loaded.config && typeof loaded.config.kind === 'string' ? loaded.config.kind : null;
    if (found !== kind) {
      throw new Refusal(`${RELEASE_BASE} of ${repo} ${found === null ? `has no ${YAML_FILE} that names a kind` : `says kind: ${show(found, 40)}`}, not kind: ${kind}: the central steps act only on that kind`);
    }
  }
  return facts;
}

module.exports = {
  dueSteps, gateDue, tagDue, branchDue, checkHubRepo, isReleasePr, RECENT_MERGE_MS, RELEASE_BASE, AWAIT_JOB,
};
