'use strict';

// `shipyard after-ship --tag <tag> --workflows <a.yml,b.yml> [--ref <branch>] [--wait-minutes <n>]`: the router's `after-ship` job.
// Starts each workflow it is given (the router gives it the repo's `test-shipped.yml`) on the default branch with the tag as their `version` input, waits for every run to
// end (up to `--wait-minutes`, 30 by default), and hands the results to the report: a dispatch of the release file's action
// `after-ship-report` on that branch, where the `slack` environment lets the Slack reply run (lib/after-ship-report-command.js). The
// repo is `GITHUB_REPOSITORY`.
//
// Exit 0 when every workflow passed and the report was handed over; 1 when one did not pass (failed, timed out, or did not start), or,
// with `--await-report`, passed with no run named (below), which fails the job so the router run shows red; 2 when it could not run
// (a bad option, a report that could not be dispatched).
// The report is handed over whatever the results are.
//
// `--await-report <minutes>` (the router passes it for a repo that sets `announceAfterShip`) then waits, up to that long, for the run
// of the release file the hand-over started to end, so the jobs that follow this one (`announce-proved`, `page-proved`) find the
// report on the release PR that says whether the release is live (lib/live-hold.js). The run is the one GitHub names in the answer to
// the dispatch (`return_run_details`), never one picked from the runs the job can see: another dispatch of the release file that ends
// first, or runs long, neither ends this wait early nor holds it. When GitHub names no run, the job does not guess: it says so and does
// not wait. The wait changes no exit code: a report still running when it ends is said in the log, and those jobs then hold the release
// until they are run again once the report's run has ended (no new test is needed). With it, a run of the
// workflow is named only when it is the one run since the start (`onlyOwn`): with two or more (another release's, or one by hand),
// none is named and a pass still fails this job (exit 1). The report then proves the release only from one of them whose run name
// names the tag; when it does, nothing is run again, and only a report that says the release is not live sends a person to run this
// job again.

const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError } = require('./release-git');
const { parseOptions } = require('./release-args');
const { ACTIONS } = require('./route');
const { ROUTER_WORKFLOW } = require('./dispatch-inputs');
const {
  WORKFLOW_FILE, RELEASE_TAG, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, MAX_WORKFLOWS, runAfterShip, resultsOf, passedAll,
} = require('./after-ship');

const USAGE = 'usage: shipyard after-ship --tag <tag> --workflows <a.yml,b.yml> [--ref <branch>] [--wait-minutes <1-180>] [--await-report <1-30>]';
const FLAGS = {
  '--tag': 'tag', '--workflows': 'workflows', '--ref': 'ref', '--wait-minutes': 'wait', '--await-report': 'awaitReport',
};
const MAX_AWAIT_REPORT_MINUTES = 30;
const REPORT_POLL_MS = 15 * 1000;

/**
 * Waits for run `runId` (the report's own, from the dispatch's answer) to end, up to `waitMs`. Returns true when it has ended, false when
 * the wait ran out first. A read that fails, or finds no such run yet, is looked at again at the next poll, and the wait still ends it.
 */
async function awaitReport({
  github, repo, runId, waitMs, pollMs = REPORT_POLL_MS, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }),
}) {
  const deadline = now() + waitMs;
  for (;;) {
    try {
      const run = await github.getWorkflowRun(repo, runId);
      if (run && run.status === 'completed') return true;
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
    }
    if (now() + pollMs > deadline) return false;
    await sleep(pollMs);
  }
}
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/;
const REPORT_ACTION = 'after-ship-report';

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-gate.md, "What test-shipped.yml reports".\n`);
      return 0;
    }
    if (!opts.tag || !RELEASE_TAG.test(opts.tag)) throw new ReleaseError('--tag is required: the release tag, such as v1.5.0');
    const files = String(opts.workflows || '').split(',').map((f) => f.trim()).filter(Boolean);
    if (!files.length || files.length > MAX_WORKFLOWS || !files.every((f) => WORKFLOW_FILE.test(f))) {
      throw new ReleaseError(`--workflows is required: 1 to ${MAX_WORKFLOWS} workflow file names, comma-separated, such as test.yml`);
    }
    if (opts.ref !== undefined && !BRANCH.test(opts.ref)) throw new ReleaseError('--ref must be a branch name');
    if (opts.wait !== undefined && (!/^[0-9]{1,3}$/.test(opts.wait) || Number(opts.wait) < 1 || Number(opts.wait) > MAX_WAIT_MINUTES)) {
      throw new ReleaseError(`--wait-minutes is a number of minutes, 1 to ${MAX_WAIT_MINUTES}`);
    }
    if (opts.awaitReport !== undefined && (!/^[0-9]{1,2}$/.test(opts.awaitReport) || Number(opts.awaitReport) < 1 || Number(opts.awaitReport) > MAX_AWAIT_REPORT_MINUTES)) {
      throw new ReleaseError(`--await-report is a number of minutes, 1 to ${MAX_AWAIT_REPORT_MINUTES}`);
    }
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) throw new ReleaseError('GITHUB_REPOSITORY is required, as <owner>/<name>');
    const waitMinutes = opts.wait === undefined ? DEFAULT_WAIT_MINUTES : Number(opts.wait);
    const github = io.github || createClient({
      token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep,
    });
    const ref = opts.ref || await github.defaultBranch(repo);
    if (!ref || !BRANCH.test(ref)) throw new ReleaseError('the repo\'s default branch could not be read');

    const results = await runAfterShip({
      github, repo, ref, tag: opts.tag, files, waitMs: waitMinutes * 60 * 1000, now: io.now, sleep: io.sleep, pollMs: io.pollMs, discoverMs: io.discoverMs,
      say: (line) => out.write(line),
      // A pass decides the announcement of a repo that sets `announceAfterShip`: a run is named only when it is the one since the start.
      onlyOwn: opts.awaitReport !== undefined,
    });

    // The report goes over whatever the results are: a failure and a time-out reach the thread the same way a pass does.
    if (!Object.hasOwn(ACTIONS, REPORT_ACTION)) throw new ReleaseError(`the router has no ${REPORT_ACTION} action`);
    const args = { tag: opts.tag, wait: waitMinutes, results: resultsOf(results) };
    let reportRun = null;
    try {
      // With `--await-report` GitHub names the run the hand-over started, which the wait below follows.
      reportRun = await github.dispatchWorkflow(repo, ROUTER_WORKFLOW, ref, { action: REPORT_ACTION, args: JSON.stringify(args) }, { returnRun: opts.awaitReport !== undefined });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new ReleaseError(`the results could not be handed to the report (${ROUTER_WORKFLOW} on ${ref} answered ${e.status || 'nothing'}): nothing was posted in Slack`);
    }
    out.write(`Handed the results to the report on ${ref}.\n`);
    if (opts.awaitReport !== undefined) {
      const minutes = Number(opts.awaitReport);
      const ended = Number.isSafeInteger(reportRun) && reportRun > 0 && await awaitReport({
        github, repo, runId: reportRun, waitMs: minutes * 60 * 1000, pollMs: io.pollMs, now: io.now, sleep: io.sleep,
      });
      out.write(ended
        ? 'The report has run: the announcement that follows reads it.\n'
        : `::warning title=after-ship::${escapeData(`the report's run ${reportRun ? `had not ended after ${minutes} minutes` : 'could not be told from the answer to its dispatch'}, so the announcement that follows may find no report and hold the release: once the report's after-ship-report run has ended (run it again if it failed), run the held announce-proved and page-proved jobs again; running this job again would start the test again`)}\n`);
    }

    // A pass with no run named, for a repo that sets `announceAfterShip`: this job cannot tell whether it is this release's, so it is
    // red. The report can: it proves the release from a run whose name names the tag (lib/after-ship-report-command.js), with no new
    // test. So the error sends a person to the report's line first, and to running this job again (a new test) only when it says the
    // release is not live.
    const unnamed = opts.awaitReport !== undefined ? results.filter((r) => r.result === 'passed' && !(r.run > 0)) : [];
    if (passedAll(results) && !unnamed.length) return 0;
    for (const r of results.filter((x) => x.result !== 'passed')) {
      // A named run that was still running proves the release if it passes later, with no new test: say that, not "run this job again".
      const later = opts.awaitReport !== undefined && r.result === 'timed-out' && r.run > 0
        ? `. If run ${r.run} passes once it has ended, run the report's after-ship-report run again: it proves ${opts.tag} from that run with no new test`
        : '';
      err.write(`::error title=after-ship::${escapeData(`${r.workflow} did not pass: ${r.result}${r.conclusion ? ` (${r.conclusion})` : ''}${r.detail ? `: ${r.detail}` : ''}${later}`)}\n`);
    }
    for (const r of unnamed) {
      err.write(`::error title=after-ship::${escapeData(`${r.workflow} passed, but more than one run of it started after ${opts.tag}'s start, so this job named none as ${opts.tag}'s. The report proves ${opts.tag} with no new test when one of them names ${opts.tag} in its run name: if its line says ${opts.tag} is proved, run nothing again; only if it says ${opts.tag} is not live, run this job again, which starts the test again`)}\n`);
    }
    return 1;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    err.write(`shipyard after-ship: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no|must))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
