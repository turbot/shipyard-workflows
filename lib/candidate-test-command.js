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
// Needs `GITHUB_REPOSITORY` and `GITHUB_TOKEN` (or `GH_TOKEN`). `--start` needs `actions: write` (to start the test and the
// record), `statuses: write` and `pull-requests: read`; `--find` needs `actions: read`, `statuses: read` and `contents: read`
// (the commits and trees of the walk). Exit 2: a usage mistake, or GitHub could not be read or written.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { startTest, findTest, releaseOf } = require('./candidate-test');

const USAGE = [
  'usage: shipyard candidate-test --start --default-branch <name> --branch <release/X.Y.Z> --sha <commit> [--own-run-url <url>] [--no-record] --out <file>',
  '       shipyard candidate-test --find --default-branch <name> --branch <ref> --sha <commit> --out <file>',
].join('\n');
const FLAGS = {
  '--default-branch': 'defaultBranch', '--branch': 'branch', '--sha': 'sha', '--own-run-url': 'ownRunUrl', '--out': 'out',
};
const SWITCHES = { '--start': 'start', '--find': 'find', '--no-record': 'noRecord' };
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
    if (Boolean(opts.start) === Boolean(opts.find)) throw new ReleaseError('give one of --start and --find');
    if (opts.find && opts.ownRunUrl !== undefined) throw new ReleaseError('--own-run-url goes with --start only');
    const defaultBranch = checkBranch(need(opts, 'defaultBranch', '--default-branch'), '--default-branch');
    const branch = checkBranch(need(opts, 'branch', '--branch'), '--branch');
    const sha = need(opts, 'sha', '--sha');
    const outFile = need(opts, 'out', '--out');
    if (opts.ownRunUrl !== undefined && !/^https:\/\/[^\s]+$/.test(opts.ownRunUrl)) throw new ReleaseError('--own-run-url must be an https URL');
    if (opts.start && !releaseOf(branch)) throw new ReleaseError(`--branch must be a release branch, release/X.Y.Z, not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('candidate-test needs GITHUB_REPOSITORY, as <owner>/<name>');
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token && !io.github) throw new ReleaseError('candidate-test needs GITHUB_TOKEN');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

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
