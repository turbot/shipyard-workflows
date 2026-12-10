'use strict';

// `shipyard ship-hook`: a repo's own ship, `.github/workflows/ship.yml` on a release branch (lib/ship-hook.js), for the router's
// ship-hook job.
//
//   shipyard ship-hook --branch <main|main-<x>|main-<x.y>> --sha <the release merge's commit> --out <file>
//     Takes a run of the branch's ship.yml at that commit that passed or is still running, else starts ship.yml on the branch with
//     no inputs and waits up to 120 minutes for it. Appends `run=<id>` (or empty), `state=<success|failure|error>` and
//     `assets=<release-assets, or empty>` to `--out` (appended, so it can be $GITHUB_OUTPUT). Prints the reason as an `::error::`
//     line for a `failure` or an `error`. Exit 0 for `success`, 1 for `failure` or `error`, 2 when it could not run.
//
// Needs `GITHUB_REPOSITORY` and `GITHUB_TOKEN` (or `GH_TOKEN`) with `actions: write` (to start the run) and `actions: read`.
// Exit 2: a usage mistake, or GitHub could not be read or written outside the run's own result.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { ReleaseError, lineOf } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { runShipHook } = require('./ship-hook');

const USAGE = 'usage: shipyard ship-hook --branch <main|main-<x>|main-<x.y>> --sha <commit> --out <file>';
const FLAGS = { '--branch': 'branch', '--sha': 'sha', '--out': 'out' };

const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :').trim().slice(0, 600);

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (msg) => err.write(`shipyard ship-hook: ${oneLine(msg)}\n`);
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const branch = need(opts, 'branch', '--branch');
    if (lineOf(branch) === null) throw new ReleaseError(`--branch must be a release branch (main, main-<x> or main-<x.y>), not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
    const sha = need(opts, 'sha', '--sha');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ReleaseError('--sha must be a full 40-character commit id');
    const outFile = need(opts, 'out', '--out');
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('ship-hook needs GITHUB_REPOSITORY, as <owner>/<name>');
    const token = env.GH_TOKEN || env.GITHUB_TOKEN;
    if (!token && !io.github) throw new ReleaseError('ship-hook needs GH_TOKEN or GITHUB_TOKEN');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

    const result = await runShipHook({
      github, repo, branch, sha, say,
      ...(io.sleep ? { sleep: io.sleep } : {}), ...(io.now ? { now: io.now } : {}),
    });
    fs.appendFileSync(outFile, `run=${result.runId || ''}\nstate=${result.state}\nassets=${result.assets}\n`);
    if (result.state === 'success') {
      say(`${result.state}: run ${result.runId} passed${result.assets ? ` and uploaded ${result.assets}` : ' and uploaded no files'}`);
      return 0;
    }
    out.write(`::error::${oneLine(result.why)}\n`);
    return 1;
  } catch (e) {
    if (e instanceof ReleaseError || e instanceof GitHubError) {
      say(e.message);
      return 2;
    }
    throw e;
  }
}

module.exports = { run, USAGE };
