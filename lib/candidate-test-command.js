'use strict';

// `shipyard candidate-test`: a repo's own candidate test, `.github/workflows/test-candidate.yml` on its default branch
// (lib/candidate-test.js), for the router.
//
//   shipyard candidate-test --start --default-branch <name> --branch <release/X.Y.Z> --sha <commit> [--own-run-url <url>]
//                           [--no-record] --out <file>
//     Reads the head's test first and, only when it has none, posts `shipyard/candidate-test` `pending` on the commit, starts
//     the default branch's test-candidate.yml with the inputs branch, commit and version, waits up to 120 minutes for it and
//     posts the result on the commit. Then it starts the record of the branch's open release PR (`record` on
//     shipyard-release.yml), unless `--no-record` (a repo that runs its own record, which reads the status). Writes `run=<id>`
//     (the test run, or empty) and `state=<state>`: `success`, `failure` or `error` for a test it ran, or `running` or `done`
//     when the head was already covered and it started nothing. Exit 0 whatever the test's result: the status holds the release.
//
//   shipyard candidate-test --find --default-branch <name> --branch <ref> --sha <commit> --out <file>
//     Writes `test=<none|running|done>` and `test-run=<id>` (or empty) for the head `--sha` of the branch `--branch`, with the
//     reason on stderr. A head with no status is read below the production-plan commits the test pushed above it (each changes
//     only `releases/v<X.Y.Z>/`). A branch that is not release/X.Y.Z has no plan commits: only its head is read.
//
//   shipyard candidate-test --settle --default-branch <name> --branch <release/X.Y.Z> --sha <commit> --out <file>
//     For a head whose test was run again ("Re-run failed jobs"): when the head's status links a test run whose latest attempt
//     (the second or later) ended with another result than the status says, posts the status again from the run, on the commit it
//     is on and linking the same run. Writes `settled=<true|false>` and `state=<the status's state when settled, else the head's
//     test: none, running or done>`. Starts no test and no record: the record runs it first, and for a repo that owns `record` the router's
//     candidate-test job runs it on a `record` dispatch. Exit 0 whatever it finds; exit 2 when GitHub cannot be read or written (the
//     status is left as it was and no `--out` file is written).
//
//   shipyard candidate-test --tip --branch <release/X.Y.Z> --sha <the cut's commit> --dir <release-pr folder> --out <file>
//     After the test, for a cut that made the branch: reads the branch's tip. When the test pushed only production-plan commits
//     above the cut's commit, it writes the tip into `<dir>/sha` (the `release-pr` artifact's file: the branch's tip, one value, no
//     newline) and `moved=true`, `sha=<tip>` to `--out`, for the step that uploads the artifact again. Otherwise it changes no file
//     and writes `moved=false`; `why=<reason>` says what is wrong when some other commit is above the cut's (the fleet's hook then
//     refuses the branch, as it should for code no test saw). Exit 0 whatever it finds.
//
// Needs `GITHUB_REPOSITORY` and `GITHUB_TOKEN` (or `GH_TOKEN`). `--start` needs `actions: write` (to start the test and the
// record), `statuses: write` and `pull-requests: read`; `--settle` needs `actions: read`, `statuses: write` and `contents: read`; `--find` needs `actions: read`, `statuses: read` and `contents: read`
// (the commits and trees of the walk); `--tip` needs `contents: read`. Exit 2: a usage mistake, or GitHub could not be read or written.

const fs = require('node:fs');
const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const {
  startTest, settleTest, findTest, releaseTip, releaseOf,
} = require('./candidate-test');

const USAGE = [
  'usage: shipyard candidate-test --start --default-branch <name> --branch <release/X.Y.Z> --sha <commit> [--own-run-url <url>] [--no-record] --out <file>',
  '       shipyard candidate-test --find --default-branch <name> --branch <ref> --sha <commit> --out <file>',
  '       shipyard candidate-test --settle --default-branch <name> --branch <release/X.Y.Z> --sha <commit> --out <file>',
  '       shipyard candidate-test --tip --branch <release/X.Y.Z> --sha <the cut\'s commit> --dir <release-pr folder> --out <file>',
].join('\n');
const FLAGS = {
  '--default-branch': 'defaultBranch', '--branch': 'branch', '--sha': 'sha', '--own-run-url': 'ownRunUrl', '--out': 'out', '--dir': 'dir',
};
const SWITCHES = { '--start': 'start', '--find': 'find', '--settle': 'settle', '--tip': 'tip', '--no-record': 'noRecord' };
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :').trim().slice(0, 300);

function checkBranch(name, flag) {
  if (!BRANCH.test(name) || name.includes('..')) throw new ReleaseError(`${flag} must be a branch name`);
  return name;
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (msg) => err.write(`shipyard candidate-test: ${oneLine(msg)}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, {}, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    if ([opts.start, opts.find, opts.settle, opts.tip].filter(Boolean).length !== 1) throw new ReleaseError('give one of --start, --find, --settle and --tip');
    if (!opts.start && opts.ownRunUrl !== undefined) throw new ReleaseError('--own-run-url goes with --start only');
    if (opts.dir !== undefined && !opts.tip) throw new ReleaseError('--dir goes with --tip only');
    if (opts.tip && opts.defaultBranch !== undefined) throw new ReleaseError('--default-branch goes with --start, --find and --settle only');
    const defaultBranch = opts.tip ? null : checkBranch(need(opts, 'defaultBranch', '--default-branch'), '--default-branch');
    const branch = checkBranch(need(opts, 'branch', '--branch'), '--branch');
    const sha = need(opts, 'sha', '--sha');
    const outFile = need(opts, 'out', '--out');
    if (opts.ownRunUrl !== undefined && !/^https:\/\/[^\s]+$/.test(opts.ownRunUrl)) throw new ReleaseError('--own-run-url must be an https URL');
    if ((opts.start || opts.settle || opts.tip) && !releaseOf(branch)) throw new ReleaseError(`--branch must be a release branch, release/X.Y.Z, not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('candidate-test needs GITHUB_REPOSITORY, as <owner>/<name>');
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token && !io.github) throw new ReleaseError('candidate-test needs GITHUB_TOKEN');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

    if (opts.tip) {
      const dir = need(opts, 'dir', '--dir');
      const shaFile = path.join(dir, 'sha');
      if (!fs.existsSync(shaFile) || fs.readFileSync(shaFile, 'utf8').trim() !== sha) throw new ReleaseError(`${shaFile} is not the --sha: the folder is not the release-pr artifact of this cut`);
      const tip = await releaseTip({
        github, repo, branch, sha,
      });
      if (tip.state === 'moved') {
        fs.writeFileSync(shaFile, tip.sha);
        say(`the test pushed only production-plan commits: the release PR is bound to the tip ${tip.sha.slice(0, 7)}, not the cut's ${sha.slice(0, 7)}`);
      } else if (tip.why) {
        say(`warning: ${tip.why}; the release-pr artifact stays at the cut's ${sha.slice(0, 7)}`);
      }
      fs.writeFileSync(outFile, `moved=${tip.state === 'moved'}\nsha=${tip.sha}\nwhy=${tip.why}\n`);
      return 0;
    }

    if (opts.settle) {
      const settled = await settleTest({
        github, repo, defaultBranch, branch, sha, say,
      });
      fs.writeFileSync(outFile, `settled=${settled.settled}\nstate=${settled.state}\n`);
      return 0;
    }

    if (opts.find) {
      const release = releaseOf(branch);
      const found = await findTest({
        github, repo, defaultBranch, sha, tag: release ? release.tag : null, queueMoved: Boolean(opts.noRecord),
      });
      if (found.why) say(found.why);
      if (found.runId) say(`the candidate test of this head is run ${found.runId}${found.sha !== sha ? `, from the status on ${found.sha.slice(0, 7)} below its plan commits` : ''}`);
      fs.writeFileSync(outFile, `test=${found.state}\ntest-run=${found.runId || ''}\n`);
      return 0;
    }

    const result = await startTest({
      github, repo, defaultBranch, branch, sha, ownRunUrl: opts.ownRunUrl || '', record: !opts.noRecord, say,
      ...(io.sleep ? { sleep: io.sleep } : {}), ...(io.now ? { now: io.now } : {}),
    });
    fs.writeFileSync(outFile, `run=${result.runId || ''}\nstate=${result.state}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ReleaseError || e instanceof GitHubError) {
      say(e.message);
      return 2;
    }
    throw e;
  }
}

module.exports = { run, USAGE };
