'use strict';

// `shipyard release-branch`: the keyed placer of `release/<version>` and the wait for it (lib/release-branch.js).
//
//   --check [--run <id>] [--repo <owner>/<name>]
//       In the keyed job, before the App's token is made: every read-only check `--place` makes (the run, its request and the ref),
//       with the job's own token and no RELEASE_TOKEN, writing nothing. It says, as `place` (`true` when the one write is due, else
//       `false`) and `run` (the run checked, empty when none waits) in $GITHUB_OUTPUT, whether the job goes on to make the token.
//   --place [--run <id>] [--repo <owner>/<name>]
//       In the keyed job on `main`, after `--check` and the token: checks run <id> of the repo from GitHub again (lib/release-branch.js
//       `checkCutRun`), reads its newest `release-branch` artifact, checks the request's repo is the repo it acts on and its mode is one
//       the run's source may ask for, and places the ref with RELEASE_TOKEN, the App's token, which is used for that one write and
//       nothing else. With no `--run` (turbot/shipyard's hub step) it finds the waiting run itself (`findWaitingRun`), and exits 0
//       when none waits. Nothing `--check` found is trusted: every check is made again straight before the write.
//   --await --request <file> --run <id> [--plugin]
//       In the asking run's `await` job: reads that run's own request, starts the router's `branch` action on `main` for the run
//       (none for a plugin), and waits until the ref is at the request's commit.
//
// Reads with GITHUB_TOKEN (or GH_TOKEN), the job's own token; the repo is `--repo` or GITHUB_REPOSITORY; GITHUB_API_URL when it is not
// github.com. The command never makes a token: the workflow mints RELEASE_TOKEN.
//
// Exit 0: placed, already placed, checked, or (--place or --check with no --run) no run waits. Exit 1: refused, with one line why, as
// an `::error` annotation. Exit 2: a usage mistake, a missing token, or GitHub could not be read.

const { createClient, GitHubError } = require('./github');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const {
  checkCutRun, checkMode, readRequest, checkPlace, place, findWaitingRun, awaitBranch, parseRequest, ARTIFACT,
} = require('./release-branch');
const fs = require('node:fs');

const USAGE = 'usage: shipyard release-branch --check|--place [--run <id>] [--repo <owner>/<name>] | shipyard release-branch --await --request <file> --run <id> [--plugin]';
const FLAGS = { '--run': 'run', '--repo': 'repo', '--request': 'request' };
const SWITCHES = {
  '--check': 'check', '--place': 'place', '--await': 'await', '--plugin': 'plugin',
};

const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :').trim().slice(0, 600);
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

// The run that asks (`runId`, or the waiting one found when none is given), checked from GitHub with `github` alone, with its request
// and (unless `ref` is false: `place` makes it itself) the mode's check of the ref: `{ runId, request, due }`, or null when no run
// waits. Writes nothing.
async function checkAsk({
  github, repo, runId: given, tmp, say, ref = true,
}) {
  let runId = given;
  let request = null;
  let defaultBranch;
  if (!runId) {
    const found = await findWaitingRun({ github, repo, tmp });
    if (!found) {
      say(`No run of ${repo} waits for its release branch.`);
      return null;
    }
    ({ runId, request, defaultBranch } = found);
    say(`Run ${runId} of ${repo} waits for ${request.branch}.`);
  } else {
    defaultBranch = await github.defaultBranch(repo);
    if (!defaultBranch) throw new GitHubError(`${repo} could not be read`, 404);
  }
  const { source } = await checkCutRun({
    github, run: runId, repo, defaultBranch,
  });
  if (!request) {
    const read = await readRequest({
      github, repo, runId, tmp,
    });
    if (read.state === 'none') throw new Refusal(`run ${runId} has no artifact ${ARTIFACT}: it asked for no release branch. Nothing was placed`);
    if (read.state === 'expired') throw new Refusal(`the newest artifact ${ARTIFACT} of run ${runId} has expired, and an older attempt's is never read in its place. Nothing was placed`);
    if (read.state === 'unordered') throw new Refusal(`run ${runId} holds more than one artifact ${ARTIFACT} and GitHub did not say when each was made, so none is read. Nothing was placed`);
    ({ request } = read);
  }
  if (request.repo.toLowerCase() !== repo.toLowerCase()) throw new Refusal(`the request of run ${runId} is for ${JSON.stringify(request.repo)}, not ${repo}, the repo this step places a branch in. Nothing was placed`);
  checkMode(source, request.mode, runId);
  if (!ref) return { runId, request, due: undefined };
  const { due } = await checkPlace({ github, repo, request });
  return { runId, request, due };
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (msg) => out.write(`${oneLine(msg)}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, {}, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\n--check makes every read-only check of --place and writes nothing; --place checks a cut run from GitHub and places its release branch with RELEASE_TOKEN; --await asks for that and waits. Exit 1: refused. Exit 2: any other failure.\n`);
      return 0;
    }
    if ([opts.check, opts.place, opts.await].filter(Boolean).length !== 1) throw new ReleaseError('give one of --check, --place and --await');
    const repo = opts.repo || env.GITHUB_REPOSITORY;
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new ReleaseError('--repo <owner>/<name> is required (or set GITHUB_REPOSITORY)');
    if (opts.run !== undefined && !/^[1-9][0-9]{0,18}$/.test(opts.run)) throw new ReleaseError('--run must be the id of a workflow run (digits)');
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const client = (t) => createClient({ token: t, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

    if (opts.check) {
      if (opts.request !== undefined || opts.plugin) throw new ReleaseError('--request and --plugin go with --await, not --check');
      if (!token) throw new ReleaseError('release-branch needs GITHUB_TOKEN, the job\'s own token, to read the run');
      const github = io.github || client(token);
      const asked = await checkAsk({
        github, repo, runId: opts.run, tmp: env.RUNNER_TEMP, say,
      });
      if (asked) {
        const { runId, request, due } = asked;
        say(due
          ? `Run ${runId} may place ${request.branch} of ${repo} at ${request.commit} (${request.mode}): the write is due.`
          : `${request.branch} of ${repo} is already at ${request.commit}: nothing to write, for run ${runId}.`);
      }
      if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `place=${asked && asked.due ? 'true' : 'false'}\nrun=${asked ? asked.runId : ''}\n`);
      return 0;
    }

    if (opts.place) {
      if (opts.request !== undefined || opts.plugin) throw new ReleaseError('--request and --plugin go with --await, not --place');
      // The App's token, for the one write. Without it nothing is read either: a job that cannot write must not look as if it placed.
      if (!env.RELEASE_TOKEN) throw new ReleaseError('release-branch --place needs RELEASE_TOKEN, the release App\'s token, for the one write of the ref');
      if (!token) throw new ReleaseError('release-branch needs GITHUB_TOKEN, the job\'s own token, to read the run');
      const github = io.github || client(token);
      const writer = io.writer || client(env.RELEASE_TOKEN);
      // Every check again, straight before the write (`place` checks the ref): nothing an earlier step found is trusted.
      const asked = await checkAsk({
        github, repo, runId: opts.run, tmp: env.RUNNER_TEMP, say, ref: false,
      });
      if (!asked) return 0;
      const { runId, request } = asked;
      const done = await place({
        github, writer, repo, request,
      });
      say(done.wrote
        ? `Placed ${done.branch} of ${repo} at ${done.commit} (${done.mode}), for run ${runId}.`
        : `${done.branch} of ${repo} is already at ${done.commit}: nothing to write, for run ${runId}.`);
      return 0;
    }

    const file = need(opts, 'request', '--request');
    const runId = need(opts, 'run', '--run');
    if (!token) throw new ReleaseError('release-branch needs GITHUB_TOKEN, the job\'s own token, to start the branch job and read the ref');
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new ReleaseError(`cannot read the request at ${file}: ${e.code || e.message}`);
    }
    const request = parseRequest(text);
    const github = io.github || client(token);
    await awaitBranch({
      github, repo, request, runId, plugin: opts.plugin === true, now: io.now, sleep: io.sleep, say,
    });
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      out.write(`::error title=Release branch::${escapeData(oneLine(e.message))}\n`);
      err.write(`shipyard release-branch: refused: ${oneLine(e.message)}\n`);
      return 1;
    }
    if (e instanceof ReleaseError) {
      err.write(`shipyard release-branch: ${oneLine(e.message)}\n${USAGE}\n`);
      return 2;
    }
    if (e instanceof GitHubError) {
      err.write(`shipyard release-branch: ${oneLine(e.message)}\n`);
      return 2;
    }
    throw e;
  }
}

module.exports = { run, USAGE };
