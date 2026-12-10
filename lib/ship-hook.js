'use strict';

// A repo's own ship: the file `.github/workflows/ship.yml` on a release branch (`main`, `main-<x>` or `main-<x.y>`). After a
// release PR merges, the router's `ship-hook` job runs this so the tag waits on the repo's deploy and hands the Release the files
// the deploy built.
//
//   runShipHook  makes sure one run of ship.yml at the merge commit passes, and says so: `{ state, runId, url, assets, why }`.
//                It first looks for a run already there: a `workflow_dispatch` run of the file on the branch at exactly the
//                merge commit (`isShipRun`). The newest such run is taken when it passed (no second deploy is made) or is
//                still queued or running (it is waited on); one that ended any other way is not taken. With none to take it
//                dispatches ship.yml on the branch with no inputs (ship.yml trusts none), takes the oldest new run of it, and
//                waits up to LIMIT_MINUTES. Only a run at the merge commit is ever a `success`: a dispatch runs at the branch's
//                tip, so a branch that moved before the run started is a `failure` naming both commits. On a pass it lists
//                the run's artifacts: `release-assets` (ARTIFACT) is handed on as `assets`, and none is `assets: ''`, a Release
//                with no files.
//   state        `success`: the run at the merge commit passed. `failure`: it failed, was cancelled, ran at another commit or did
//                not finish in time (it is left running: it may be part way through a deploy). `error`: it could not be started,
//                no run of it showed up, or its files cannot be read (expired, or more than one with no order to pick by), so no
//                Release is made without files the ship meant to hand over.
//
// GitHub is the only thing read: no checkout, and nothing of the repo's is run here. The clock and the sleep are the caller's,
// so a test never waits.

const { GitHubError } = require('./github');
const { lineOf, ReleaseError } = require('./release-git');
const { pickArtifact } = require('./run-artifact');

const FILE = 'ship.yml';
const PATH = `.github/workflows/${FILE}`;
// The artifact a ship uploads for the Release's files (the name `lib/router-inputs.js` hands the tag as `assets`).
const ARTIFACT = 'release-assets';
const LIMIT_MINUTES = 120;
const POLL_MS = 30 * 1000;
// How long GitHub may take to list the run it was asked to start.
const DISCOVER_MS = 10 * 60 * 1000;
// The reads in a row that may fail while a run is waited on before the wait gives up.
const READ_FAILURES_MAX = 5;

const SHA = /^[0-9a-f]{40}$/;

const lower = (s) => String(s || '').toLowerCase();
const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
const short = (sha) => String(sha).slice(0, 7);
// A run's workflow file, `.github/workflows/<file>`; GitHub may add `@<ref>`.
const workflowPath = (run) => String((run && run.path) || '').replace(/@.*$/, '');
const sameRepo = (run, repo) => {
  const of = (x) => lower(x && x.full_name);
  return of(run.repository) === lower(repo) && (!run.head_repository || of(run.head_repository) === lower(repo));
};
// A run of the repo's ship: a `workflow_dispatch` run of ship.yml in this repo (its head repository too) on `branch`. A run of
// another file, another branch, another event or a fork is never one.
const isShipRun = (run, { repo, branch }) => Boolean(run) && run.event === 'workflow_dispatch' && run.head_branch === branch
  && workflowPath(run) === PATH && sameRepo(run, repo);

const runLabel = (run) => `${FILE} run ${run.id}${run.html_url ? ` (${run.html_url})` : ''}`;

/**
 * Makes sure one run of the repo's ship.yml at `sha`, the release merge on `branch`, passes: `{ state, runId, url, assets, why }`.
 * `runId` is the run's id as a string (or null when none showed up), `assets` is `release-assets` or '', and `why` says what
 * went wrong (empty on `success`). A failed, late or missing run is a result, not a throw. Throws only when an input is wrong or
 * GitHub cannot be read.
 */
async function runShipHook({
  github, repo, branch, sha, say = () => {},
  sleep = sleepFor, now = Date.now, discoverMs = DISCOVER_MS, pollMs = POLL_MS, limitMs = LIMIT_MINUTES * 60 * 1000,
}) {
  if (lineOf(branch) === null) throw new ReleaseError(`--branch must be a release branch (main, main-<x> or main-<x.y>), not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
  if (!SHA.test(String(sha))) throw new ReleaseError('--sha must be a full 40-character commit id');
  const mine = (r) => isShipRun(r, { repo, branch });
  const result = (state, run, why = '', assets = '') => ({
    state, runId: run ? String(run.id) : null, url: (run && run.html_url) || '', assets, why,
  });

  // A run already there at the merge commit: the newest is taken when it passed or is still going.
  let run = null;
  const there = (await github.listDispatchedRuns(repo, FILE)).filter((r) => mine(r) && lower(r.head_sha) === sha).sort((a, b) => b.id - a.id);
  if (there.length) {
    const [newest] = there;
    if (newest.status !== 'completed' || newest.conclusion === 'success') {
      run = newest;
      say(newest.status === 'completed'
        ? `${runLabel(run)} passed at ${short(sha)}: no second deploy is made, its result is taken.`
        : `${runLabel(run)} is already running at ${short(sha)}: waiting for it, no second deploy is made.`);
    } else {
      say(`${runLabel(newest)} at ${short(sha)} ended ${oneLine(newest.conclusion || 'with no result')}: it is not taken, ${FILE} is started again.`);
    }
  }

  if (!run) {
    let before;
    try {
      before = new Set((await github.listDispatchedRuns(repo, FILE)).map((r) => r.id));
      await github.dispatchWorkflow(repo, FILE, branch, {});
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      return result('error', null, `could not start ${PATH} on ${branch}: it must take workflow_dispatch with no required input (${oneLine(e.message)})`);
    }
    say(`Started ${FILE} on ${branch} for the merge ${short(sha)}: waiting up to ${LIMIT_MINUTES} minutes for it.`);
    const began = now();
    let failures = 0;
    while (!run) {
      try {
        // The oldest new run of the file: a dispatch made after this one is never taken for it.
        const runs = (await github.listDispatchedRuns(repo, FILE)).filter((r) => !before.has(r.id) && mine(r)).sort((a, b) => a.id - b.id);
        if (runs.length) [run] = runs;
        failures = 0;
      } catch (e) {
        if (!(e instanceof GitHubError) || ++failures >= READ_FAILURES_MAX) throw e;
        say(`Could not list the runs of ${FILE} (${oneLine(e.message)}); trying again.`);
      }
      if (run) break;
      if (now() - began >= discoverMs) {
        return result('error', null, `${FILE} was started on ${branch} and no run of it showed up in ${Math.round(discoverMs / 60000)} minutes`);
      }
      await sleep(pollMs);
    }
    say(`The ship is ${runLabel(run)}.`);
    if (lower(run.head_sha) !== sha) {
      return result('failure', run, `${runLabel(run)} ran at ${run.head_sha ? short(run.head_sha) : 'an unknown commit'}, not at the release merge ${short(sha)}: ${branch} moved before it started. The later push's run ships the later commit, and nothing is tagged for ${short(sha)}`);
    }
  }

  // Wait for it to end.
  const deadline = now() + limitMs;
  let failures = 0;
  for (;;) {
    if (run.status === 'completed') break;
    if (now() >= deadline) {
      return result('failure', run, `${runLabel(run)} did not finish in ${Math.round(limitMs / 60000)} minutes; it was left running`);
    }
    await sleep(pollMs);
    try {
      run = (await github.getWorkflowRun(repo, run.id)) || run;
      failures = 0;
    } catch (e) {
      if (!(e instanceof GitHubError) || ++failures >= READ_FAILURES_MAX) throw e;
      say(`Could not read ${FILE} run ${run.id} (${oneLine(e.message)}); trying again.`);
    }
  }
  if (run.conclusion !== 'success') {
    return result('failure', run, `${runLabel(run)} ended ${oneLine(run.conclusion || 'with no result').slice(0, 30)}: nothing is tagged`);
  }

  // The files the ship uploaded for the Release.
  const picked = pickArtifact(await github.listRunArtifacts(repo, run.id), ARTIFACT);
  if (picked.state === 'expired') {
    return result('error', run, `${runLabel(run)} passed, but its artifact ${ARTIFACT} has expired: the Release cannot be given its files`);
  }
  if (picked.state === 'unordered') {
    return result('error', run, `${runLabel(run)} passed, but it holds more than one artifact ${ARTIFACT} and they cannot be put in order: the Release cannot be given its files`);
  }
  if (picked.state === 'none') say(`${runLabel(run)} uploaded no ${ARTIFACT}: the Release has no files.`);
  return result('success', run, '', picked.state === 'picked' ? ARTIFACT : '');
}

module.exports = {
  runShipHook, isShipRun, FILE, PATH, ARTIFACT, LIMIT_MINUTES, POLL_MS, DISCOVER_MS,
};
