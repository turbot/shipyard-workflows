'use strict';

// `shipyard run-artifact --run <run id> --name <artifact name> --dir <folder>`: download one named artifact of a workflow run
// of this repo into the folder, the one the rule in lib/run-artifact.js picks (the artifact made last, never an older attempt's,
// never "the first with the name"), by its id. The workflows use it where they used `gh run download --name` or
// `actions/download-artifact` with a `run-id`, which take an attempt's artifact by the order GitHub lists them in.
//
// Needs `GITHUB_REPOSITORY` and `GITHUB_TOKEN` (or `GH_TOKEN`), with `actions: read`; `GITHUB_API_URL` when it is not github.com.
// `unzip` unpacks the artifact.
//
// Exit 0: the artifact is in the folder, and one line says which. Exit 3: the run has no artifact of that name. Exit 4: the
// newest one has expired, and no other is used. Exit 2: anything else (a usage mistake, GitHub could not be read, the artifacts
// cannot be put in order, the download or the unzip failed), with the reason on stderr. The files reach the folder only once the
// whole artifact is unpacked.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createClient, GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { pickArtifact } = require('./run-artifact');

const USAGE = 'usage: shipyard run-artifact --run <run id> --name <artifact name> --dir <folder>';
const FLAGS = { '--run': 'run', '--name': 'name', '--dir': 'dir' };

const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :').trim().slice(0, 300);

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (msg) => err.write(`shipyard run-artifact: ${oneLine(msg)}\n`);
  let tmp = null;
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n\nDownloads the artifact of that name that the run made last. Exit 3: none of that name. Exit 4: the newest has expired. Exit 2: any other failure.\n`);
      return 0;
    }
    const runId = need(opts, 'run', '--run');
    const name = need(opts, 'name', '--name');
    const dir = need(opts, 'dir', '--dir');
    if (!/^[1-9]\d{0,18}$/.test(runId)) throw new ReleaseError('--run must be the id of a workflow run (digits)');
    // Any name GitHub allows an artifact (no control character and none of " \ / : < > | * ?): it is only compared with the names in the
    // run's list and shown on one line, never a path or a shell word, so a caller's `release assets` reads as it did.
    if (!/^[^\u0000-\u001f\u007f"\\/:<>|*?]{1,255}$/.test(name)) throw new ReleaseError('--name must be an artifact name (one line, up to 255 characters, with none of " \\ / : < > | * ?)');
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('run-artifact needs GITHUB_REPOSITORY, as <owner>/<name>');
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token) throw new ReleaseError('run-artifact needs GITHUB_TOKEN, to read the run\'s artifacts');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

    let artifacts;
    try {
      artifacts = await github.listRunArtifacts(repo, runId);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      say(`could not read the artifacts of run ${runId}: ${e.message}`);
      return 2;
    }
    const picked = pickArtifact(artifacts, name);
    if (picked.state === 'none') {
      say(`run ${runId} has no artifact named ${name}`);
      return 3;
    }
    if (picked.state === 'unordered') {
      say(`run ${runId} has more than one artifact named ${name}, and GitHub did not say when each was made: none is read, as it could be an earlier attempt's`);
      return 2;
    }
    const { artifact } = picked;
    const made = artifact.created_at ? ` made at ${artifact.created_at}` : '';
    if (picked.state === 'expired') {
      say(`the newest artifact named ${name} of run ${runId} (id ${artifact.id}${made}) has expired: an older attempt's is not read in its place`);
      return 4;
    }
    if (!Number.isSafeInteger(artifact.id) || artifact.id < 1) {
      say(`GitHub gave no id for the artifact named ${name} of run ${runId}`);
      return 2;
    }
    let zip;
    try {
      zip = await github.downloadArtifact(repo, artifact.id);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      say(`could not download the artifact named ${name} (id ${artifact.id}) of run ${runId}: ${e.message}`);
      return 2;
    }
    tmp = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'shipyard-artifact-'));
    const file = path.join(tmp, 'artifact.zip');
    fs.writeFileSync(file, zip);
    const unpacked = path.join(tmp, 'files');
    fs.mkdirSync(unpacked);
    try {
      execFileSync('unzip', ['-q', '-o', file, '-d', unpacked], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      say(`could not unpack the artifact named ${name} (id ${artifact.id}) of run ${runId}: ${e.code === 'ENOENT' ? 'unzip is not installed' : String((e.stderr && e.stderr.toString()) || e.message).split('\n')[0]}`);
      return 2;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.cpSync(unpacked, dir, { recursive: true });
    out.write(`Downloaded the artifact ${name} (id ${artifact.id}${made}) of run ${runId} into ${dir}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ReleaseError) {
      say(e.message);
      err.write(`${USAGE}\n`);
      return 2;
    }
    throw e;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { run, USAGE };
