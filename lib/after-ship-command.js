'use strict';

// `shipyard after-ship --tag <tag> --workflows <a.yml,b.yml> [--ref <branch>] [--wait-minutes <n>]`: the router's `after-ship` job.
// Starts each workflow it is given (the router gives it the repo's `test-shipped.yml`) on the default branch with the tag as their `version` input, waits for every run to
// end (up to `--wait-minutes`, 30 by default), and hands the results to the report: a dispatch of the release file's action
// `after-ship-report` on that branch, where the `slack` environment lets the Slack reply run (lib/after-ship-report-command.js). The
// repo is `GITHUB_REPOSITORY`.
//
// Exit 0 when every workflow passed and the report was handed over; 1 when one did not pass (failed, timed out, or did not start),
// which fails the job so the router run shows red; 2 when it could not run (a bad option, a report that could not be dispatched).
// The report is handed over whatever the results are.

const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError } = require('./release-git');
const { parseOptions } = require('./release-args');
const { ACTIONS } = require('./route');
const { ROUTER_WORKFLOW } = require('./dispatch-inputs');
const {
  WORKFLOW_FILE, RELEASE_TAG, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, MAX_WORKFLOWS, runAfterShip, resultsOf, passedAll,
} = require('./after-ship');

const USAGE = 'usage: shipyard after-ship --tag <tag> --workflows <a.yml,b.yml> [--ref <branch>] [--wait-minutes <1-180>]';
const FLAGS = {
  '--tag': 'tag', '--workflows': 'workflows', '--ref': 'ref', '--wait-minutes': 'wait',
};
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
    });

    // The report goes over whatever the results are: a failure and a time-out reach the thread the same way a pass does.
    if (!Object.hasOwn(ACTIONS, REPORT_ACTION)) throw new ReleaseError(`the router has no ${REPORT_ACTION} action`);
    const args = { tag: opts.tag, wait: waitMinutes, results: resultsOf(results) };
    try {
      await github.dispatchWorkflow(repo, ROUTER_WORKFLOW, ref, { action: REPORT_ACTION, args: JSON.stringify(args) });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new ReleaseError(`the results could not be handed to the report (${ROUTER_WORKFLOW} on ${ref} answered ${e.status || 'nothing'}): nothing was posted in Slack`);
    }
    out.write(`Handed the results to the report on ${ref}.\n`);

    if (passedAll(results)) return 0;
    for (const r of results.filter((x) => x.result !== 'passed')) {
      err.write(`::error title=after-ship::${escapeData(`${r.workflow} did not pass: ${r.result}${r.conclusion ? ` (${r.conclusion})` : ''}${r.detail ? `: ${r.detail}` : ''}`)}\n`);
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
