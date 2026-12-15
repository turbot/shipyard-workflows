'use strict';

// `shipyard prerelease-check`: the step between a Go CLI prerelease's build and its publish that holds the build's Linux binaries to
// the limits the prerelease's commit declares (docs/release-cli.md, "The Linux limit"), as the ship does for a release. It runs on
// `main`, in its own job (workflows/prerelease-check.yml), for every Go CLI prerelease with files: the build runs the work branch's code
// and keeps no checkout of shipyard, no `id-token` and no secret, so nothing of shipyard's runs there, and the job that holds the
// release key does not check anything itself.
//
//   shipyard prerelease-check --commit <sha> --branch <work branch> --tag <prerelease tag> --assets <name> --build-workflow <file>
//     --build-run <id> --dir <folder> [--go-mod go.mod]
//
// The limits are `build.glibc` and `build.glibcxx` of `.github/shipyard.yml` at `--commit`, read from GitHub, as the prerelease
// reads its other settings (lib/prerelease-command.js): the commit the build is of, whose own file told the build whether to keep its
// binaries. Never `main`'s, where the run started: a limit only the work branch declares is held, and one only `main` declares is not.
//
// The build (workflows/go-cli-prerelease-build.yml) keeps, when its commit declares a limit, the binaries goreleaser made, the
// `dist/artifacts.json` that lists them and the Go version file, under one folder for each build environment, as the artifact
// `<assets>-<tag>-binaries`, beside the archives it uploads as `<assets>-<tag>`. This step reads the build run from GitHub first and
// refuses it unless it is this commit's successful build on this branch, as the publish does. It takes both artifacts from one list of
// the run's artifacts (the ones the run made last, lib/run-artifact.js), reads the run again to see it was not run again meanwhile,
// downloads the binaries by their id into `--dir` and reads each environment's with `shipyard linux-binaries`' own check
// (lib/linux-binaries.js). The files are data: they are read with `readelf` and `go version -m`, which open a file and never run it.
// What is held is the binaries the build kept, not the archives that are published: the same binaries the archives were made from in
// that build, as the ship's check holds the binaries goreleaser built before it collects the archives.
//
// On a pass it writes `assets-artifact=<id>` to GITHUB_OUTPUT: the id of the archives' artifact it took with the binaries, which the
// publish takes by that id and refuses when the run has made newer files since (lib/prerelease-build.js). A commit that declares no
// limit passes with nothing read, and names the archives' artifact all the same.
//
// Exit 0: every binary is within the limits and reports the pinned Go version, or the commit declares no limit. Exit 1: a binary is
// not, or the run is not this commit's build (a refusal), and each problem is an `::error` line naming the binary and the versions.
// Exit 2: the check could not run (no files to read, no readelf, a limit that is not a version), which is never a pass.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { checkBuildRun, buildArtifact, binariesArtifact } = require('./prerelease-build');
const { checkBinaries, CheckError, VERSION } = require('./linux-binaries');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { pickArtifact } = require('./run-artifact');
const { downloadArtifactInto, DownloadError } = require('./run-artifact-command');

const USAGE = 'usage: shipyard prerelease-check --commit <sha> --branch <work branch> --tag <prerelease tag> --assets <artifact name> --build-workflow <file> --build-run <id> --dir <folder to download the binaries artifact to> [--go-mod <file, default go.mod>]';
const FLAGS = {
  '--commit': 'commit',
  '--branch': 'branch',
  '--tag': 'tag',
  '--assets': 'assets',
  '--build-workflow': 'buildWorkflow',
  '--build-run': 'buildRun',
  '--dir': 'dir',
  '--go-mod': 'goMod',
};
const COMMIT = /^[0-9a-f]{40}$/;
const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;
// A build environment's folder in the artifact: the name the build gave it (`default` when the repo names none).
const ENVIRONMENT = /^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/;

const show = (value, max = 80) => {
  const text = JSON.stringify(String(value));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const short = (sha) => String(sha || '').slice(0, 7);

function checkOptions(opts) {
  if (!COMMIT.test(opts.commit || '')) throw new ReleaseError('--commit must be the full 40-character commit');
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(opts.branch || '')) throw new ReleaseError(`--branch must be a branch name, not ${show(opts.branch || '')}`);
  if (!/^[A-Za-z0-9._+-]{1,80}$/.test(opts.tag || '')) throw new ReleaseError(`--tag must be the prerelease's tag, not ${show(opts.tag || '')}`);
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(opts.assets || '')) throw new ReleaseError(`--assets must be an artifact name of letters, digits, dot, underscore and hyphen, not ${show(opts.assets || '')}`);
  if (!/^[A-Za-z0-9._-]{1,100}\.ya?ml$/.test(opts.buildWorkflow || '')) throw new ReleaseError(`--build-workflow must be the file name of the build workflow, not ${show(opts.buildWorkflow || '')}`);
  const value = opts.goMod;
  if (!PLAIN_PATH.test(value) || value.startsWith('/') || value.startsWith('-') || value.includes('..')) {
    throw new ReleaseError('--go-mod is a path inside the checkout, with letters, digits, dot, underscore, hyphen and slash only');
  }
}

/**
 * The Linux limits `.github/shipyard.yml` declares at `commit` (`build.glibc`, `build.glibcxx`), read from GitHub: `{ glibc, glibcxx }`,
 * each empty when not declared. A commit with no such file, or one whose `build` settings are not valid (and so are left out of the
 * config), is a check that could not run: its limit is not known, and an unknown limit is never read as none.
 */
async function limitsAt({ github, repo, commit }) {
  let loaded;
  try {
    loaded = await loadReaderConfig({ github, repo, ref: commit }, { warn: () => {} });
  } catch (e) {
    if (e instanceof GitHubError) throw new GitHubError(`could not read ${YAML_FILE} at ${short(commit)}: ${e.message}`, e.status);
    throw new CheckError(`could not read ${YAML_FILE} at ${short(commit)}, so its Linux limit is not known: ${e.message}`);
  }
  if (loaded.file !== YAML_FILE) throw new CheckError(`${YAML_FILE} could not be read at ${short(commit)}, the commit the prerelease is built from, so its Linux limit is not known`);
  const bad = (loaded.errors || []).filter((e) => /^build[. ]/.test(e));
  if (bad.length) throw new CheckError(`${YAML_FILE} at ${short(commit)} has build settings that are not valid, so its Linux limit is not known: ${bad.join(' ')}`);
  const build = loaded.config && typeof loaded.config.build === 'object' && loaded.config.build ? loaded.config.build : {};
  const limits = {};
  for (const key of ['glibc', 'glibcxx']) {
    const value = build[key];
    if (value === undefined || value === null || value === '') {
      limits[key] = '';
    } else if (typeof value === 'string' && VERSION.test(value)) {
      limits[key] = value;
    } else {
      throw new CheckError(`build.${key} in ${YAML_FILE} at ${short(commit)} is not a version such as 2.28, so the Linux limit is not known`);
    }
  }
  return limits;
}

// The step's output, which the publish reads. A failed write fails the step: a publish with no id must not run.
function output(env, text) {
  if (!env.GITHUB_OUTPUT) return;
  try {
    fs.appendFileSync(env.GITHUB_OUTPUT, text);
  } catch (e) {
    throw new ReleaseError(`cannot write the step's outputs: ${e.code || e.message}`);
  }
}

// The build environments in the downloaded folder: one folder each, never a link and never a name that is not an environment's.
function environmentsIn(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    throw new CheckError(`there are no binaries to read in ${path.basename(dir) || dir} (${e.code || e.message})`);
  }
  const names = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const odd = names.filter((n) => !ENVIRONMENT.test(n));
  if (odd.length) throw new CheckError(`the binaries artifact holds a folder that is not a build environment's: ${show(odd[0], 60)}`);
  if (!names.length) throw new CheckError('the binaries artifact holds no build environment\'s binaries, so there is nothing to hold to the limit');
  return names;
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, { goMod: 'go.mod' });
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    for (const [key, flag] of [['commit', '--commit'], ['branch', '--branch'], ['tag', '--tag'], ['assets', '--assets'], ['buildWorkflow', '--build-workflow'], ['buildRun', '--build-run'], ['dir', '--dir']]) need(opts, key, flag);
    checkOptions(opts);
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('no repo: set GITHUB_REPOSITORY');
    const github = io.github || createClient({ token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, sleep: io.sleep });

    // The run is read from GitHub and refused unless it is this commit's build, before anything in its files is read.
    const files = buildArtifact(opts.assets, opts.tag);
    const build = await checkBuildRun({
      github, repo, runId: opts.buildRun, commit: opts.commit, branch: opts.branch, workflow: opts.buildWorkflow, artifact: files,
    });
    const limits = await limitsAt({ github, repo, commit: opts.commit });
    if (!limits.glibc && !limits.glibcxx) {
      output(env, `assets-artifact=${build.artifact.id}\n`);
      say(`::notice title=Prerelease check::${short(opts.commit)} declares no Linux limit (build.glibc, build.glibcxx in ${YAML_FILE}), so no binary of ${opts.tag} is held to one. The publish takes the files of run ${opts.buildRun} it read, artifact ${build.artifact.id}.`);
      return 0;
    }

    // The binaries come from the same list as the files: the ones the run made last of each name.
    const kept = binariesArtifact(opts.assets, opts.tag);
    const picked = pickArtifact(build.artifacts, kept);
    if (picked.state === 'none') {
      throw new CheckError(`${short(opts.commit)} declares a Linux limit, and run ${opts.buildRun} has no artifact ${show(kept, 100)}: the build keeps its binaries under that name when the commit it builds declares a limit, and without them the limit cannot be held. Nothing was published`);
    }
    if (picked.state === 'expired') throw new CheckError(`the artifact ${show(kept, 100)} of run ${opts.buildRun} has expired, and an earlier attempt's is never read in its place. Nothing was published. Start the prerelease again`);
    if (picked.state === 'unordered') throw new CheckError(`run ${opts.buildRun} holds more than one artifact ${show(kept, 100)} and GitHub did not say when each was made, so none is read: it could be an earlier attempt's. Nothing was published`);
    // The run read again: the files and the binaries are one attempt's only if no attempt began while they were listed.
    const again = await github.getWorkflowRun(repo, opts.buildRun);
    if (!again || again.run_attempt !== build.run.run_attempt || again.status !== 'completed' || again.conclusion !== 'success') {
      throw new Refusal(`run ${opts.buildRun} was run again while its artifacts were read, so its files and binaries may not be one build's. Start the prerelease again. Nothing was published`);
    }

    // A folder that already holds something would be read as the build's: it must be empty, or not there yet.
    const dir = path.resolve(opts.dir);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new CheckError(`${path.basename(dir) || dir} already holds files, which would be read as the build's binaries: give --dir a new folder`);
    try {
      await downloadArtifactInto({
        github, repo, runId: opts.buildRun, artifact: picked.artifact, dir, tmpRoot: env.RUNNER_TEMP || os.tmpdir(),
      });
    } catch (e) {
      if (!(e instanceof DownloadError)) throw e;
      throw new CheckError(`${e.message}. Without the binaries the limit cannot be held. Nothing was published. Run the job again once the artifact is there`);
    }

    const environments = environmentsIn(dir);
    const problems = [];
    let checked = 0;
    let linux = 0;
    for (const name of environments) {
      // A build of a repo that names no environments must hold a Linux binary itself. One of the named environments (the build keeps a
      // `named` file in its folder, which is not its folder's name: a repo may name an environment `default`) that built none (a macOS
      // build) is no problem on its own: some environment must have built one.
      const root = path.join(dir, name);
      const result = await checkBinaries({
        repo: root, dist: 'dist', goMod: opts.goMod, limits, linuxOptional: fs.existsSync(path.join(root, 'named')), exec: io.exec,
      });
      checked += result.checked;
      linux += result.linux;
      for (const problem of result.problems) problems.push(fs.existsSync(path.join(root, 'named')) ? `${name}: ${problem}` : problem);
    }
    if (!linux && !problems.length) problems.push('a Linux limit is declared, and no build environment built a Linux binary to hold it to');
    for (const problem of problems) out.write(`::error title=Prerelease check::${escapeData(problem)}\n`);
    if (problems.length) {
      err.write(`shipyard prerelease-check: ${problems.length} problem${problems.length === 1 ? '' : 's'} in ${checked} binaries of ${opts.tag}. Nothing was published\n`);
      return 1;
    }
    output(env, `assets-artifact=${build.artifact.id}\n`);
    const held = [limits.glibc && `GLIBC_${limits.glibc}`, limits.glibcxx && `GLIBCXX_${limits.glibcxx}`].filter(Boolean).join(' and ');
    say(`::notice title=Prerelease check::${checked} binaries of ${opts.tag} are within the limits ${short(opts.commit)} declares (${held}) and report the Go version the repo pins.`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      out.write(`::error title=Prerelease check::${escapeData(e.message)}\n`);
      err.write(`shipyard prerelease-check: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof CheckError)) throw e;
    out.write(`::error title=Prerelease check::${escapeData(e.message)}\n`);
    err.write(`shipyard prerelease-check: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
