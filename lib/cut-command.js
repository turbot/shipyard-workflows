'use strict';

// `shipyard cut --facts <facts.json> --prep <prep.json>`: make `release/<version>` on the remote at the
// commit the facts read (a patch's facts, from `shipyard facts --fixes`, add the fixes picked on after it), with the
// CHANGELOG section committed (a light cut commits no file; the facts, prep file and notes go in the release PR's body)
// through GitHub's API (so the commit is signed), and write the `release-pr` artifact the fleet's hook
// opens the PR from. An open release PR that holds the facts' range and has a pending `/prepare-again` request gets one more
// commit with the new prep instead, and `prepared-again/` under `--out` in place of the artifact (lib/prepare-again-cut.js).
// A `--trigger` of a scheduled cadence (`hourly`, `every-<N>h`, `daily` or `weekly`; how the prep job was started) carries a range whose every PR the prep groups `Internal`: no branch, no
// number and no release-pr files, and `carried/note.md` under `--out` says what was carried (lib/carry.js).
// `--branch-by token|app` says who writes `release/<version>` (#929). `token`, the default, is the job token above, as it always was.
// `app` writes no ref on any path (the cut, a light cut, a patch, a re-ship, a prepare-again): the commits are still made with the job
// token, and the cut writes `release-branch.json` in `--out`, beside the release-pr files (or beside `prepared-again/`), the request
// the area's release App places from `main` (lib/release-branch.js). cut.yml uploads it as the artifact `release-branch`.
// Exit 0 when cut, 1 when refused (an open or merged untagged candidate holds the number, the facts are stale, the
// prep file fails lint-prep), 2 when the cut could not run (an unreadable file, an API error, a ref the
// token may not write).

const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { LintError } = require('./lint-prep');
const { cut, cutLight, reshipCut } = require('./cut');
const { isLight } = require('./light');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need, readJson } = require('./release-args');
const { describeSkipped } = require('./next-number');
const { ownTag } = require('./shipyard-version');
const { releaseSettingsOf } = require('./release-settings');
const { TRIGGERS } = require('./prep-job');
const { BRANCH_BY } = require('./api-commit');
const { REQUEST_FILE } = require('./release-branch');

const USAGE = 'usage: shipyard cut --facts <facts.json> [--prep <prep.json>: a light release has none] [--dir <checkout>] [--out <release-pr dir>] [--base <branch>] [--work-branch <branch>] [--within <ref>] [--date YYYY-MM-DD] [--changelog <path>] [--trigger <how the prep job started>] [--shipyard-sha <commit>] [--branch-by token|app]\n       shipyard cut --reship <version> [--fixes \"<sha> <sha> ...\" --work-branch <branch>] [--tag-prefix <prefix>] [--repo <owner>/<name>] [--dir <checkout>] [--out <release-pr dir>] [--changelog <path>] [--shipyard-sha <commit>] [--branch-by token|app]';
const FLAGS = {
  '--facts': 'facts', '--prep': 'prep', '--dir': 'dir', '--out': 'out', '--base': 'base', '--work-branch': 'workBranch', '--within': 'within', '--date': 'date', '--changelog': 'changelog',
  '--reship': 'reship', '--tag-prefix': 'tagPrefix', '--repo': 'repo', '--fixes': 'fixes',
  '--shipyard-sha': 'shipyardSha', '--trigger': 'trigger', '--branch-by': 'branchBy',
};

// The numbers the cut passed because they were used, for the line a cut prints: a cut uses up its number.
function skippedText(artifact) {
  const skipped = artifact.skipped || [];
  if (!skipped.length) return '';
  return ` (skipped ${describeSkipped(skipped)}: a cut never makes a used number again)`;
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const now = io.now || (() => new Date());
  try {
    const opts = parseOptions(argv, FLAGS, {
      dir: '.', out: 'release-pr', base: 'main', changelog: 'CHANGELOG.md', branchBy: 'token',
    });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-cut.md for the number, the branch and the artifact.\n--branch-by app writes no ref: the commits are made as with token, and ${REQUEST_FILE} in --out asks the area's release App to place the branch (lib/release-branch.js).\n`);
      return 0;
    }
    if (!BRANCH_BY.includes(opts.branchBy)) throw new ReleaseError(`--branch-by must be ${BRANCH_BY.join(' or ')}, not ${JSON.stringify(String(opts.branchBy).slice(0, 40))}`);
    const { branchBy } = opts;
    // What the line a cut prints says of its branch: made, or asked for.
    const placed = (branch, commit) => (branchBy === 'app' ? `${branch} asked for at ${commit.slice(0, 7)} (${REQUEST_FILE} in ${opts.out}, for the release App to place)` : `${branch} at ${commit.slice(0, 7)}`);
    // The Shipyard that cuts, written into the release data: the version of the code that runs (`io.shipyardTag` stands in for it in a
    // test) and the published commit the workflow names (`--shipyard-sha`). Each is null when unknown.
    if (opts.shipyardSha !== undefined && !/^[0-9a-f]{40}$/.test(opts.shipyardSha)) throw new ReleaseError('--shipyard-sha must be a full 40-character commit');
    const shipyard = {
      tag: Object.hasOwn(io, 'shipyardTag') ? io.shipyardTag : ownTag(),
      commit: opts.shipyardSha === undefined ? null : opts.shipyardSha,
    };
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const warn = (line) => err.write(`Warning: ${line}\n`);
    if (opts.reship !== undefined) {
      // A re-ship cuts the version that merged, from the release data its PR's body carries (or the files an older cut left on the base): no facts, no prep
      // file, no level. `--base` is the merged PR's. `--work-branch` is the branch the run started on: it
      // is where `--fixes` must be, and with none it is set aside, not refused (a run of cut.yml passes
      // it for every cut).
      const clash = ['facts', 'prep', 'date', 'within', 'trigger'].filter((k) => opts[k] !== undefined).map((k) => `--${k}`);
      if (clash.length) throw new ReleaseError(`--reship cuts the version that merged, from its release PR's data: leave out ${clash.join(' and ')}${clash.includes('--within') ? ' (a re-ship is checked against the tip of its base)' : ''}`);
      if (opts.repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(opts.repo)) throw new ReleaseError('--repo must be <owner>/<name>');
      const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, sleep: io.sleep });
      // The repo's config at the checkout's HEAD: for a repo on shipyard.yml the tag prefix is its own, and a `--tag-prefix`
      // that disagrees is refused before anything is read or cut. The run branch is where a re-ship's fixes are, not the work branch.
      const settings = await releaseSettingsOf({ dir: path.resolve(opts.dir), rev: 'HEAD' }, {
        repo: opts.repo || env.GITHUB_REPOSITORY || undefined, github, tagPrefix: opts.tagPrefix === undefined ? 'v' : opts.tagPrefix, warn,
      });
      const { artifact } = await reshipCut({
        dir: path.resolve(opts.dir),
        version: opts.reship,
        tagPrefix: settings.tagPrefix,
        repo: opts.repo || null,
        github,
        out: path.resolve(opts.out),
        changelogFile: opts.changelog,
        fixes: opts.fixes === undefined ? [] : opts.fixes,
        runBranch: opts.workBranch || null,
        warn,
        shipyard,
        branchBy,
      });
      out.write(`Cut the re-ship of ${artifact.tag}: ${placed(artifact.branch, artifact.commit)}, for #${artifact.reship.releasePr} and its failed run ${artifact.reship.failedRun.id}; artifact in ${opts.out}.\n`);
      return 0;
    }
    if (opts.trigger !== undefined && !TRIGGERS.includes(opts.trigger)) throw new ReleaseError(`--trigger must be one of ${TRIGGERS.join(', ')}, not ${JSON.stringify(opts.trigger.slice(0, 40))}`);
    if (opts.tagPrefix !== undefined || opts.repo !== undefined || opts.fixes !== undefined) throw new ReleaseError('--tag-prefix, --repo and --fixes go with --reship: a cut reads the first two from the facts, and takes no fixes');
    if (opts.within !== undefined && (/^-/.test(opts.within) || /[\r\n]/.test(opts.within))) throw new ReleaseError(`--within must be a ref, not ${JSON.stringify(opts.within)}`);
    const facts = readJson(need(opts, 'facts', '--facts'), 'facts');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, sleep: io.sleep });
    // The repo's config at the commit the facts read, and the work branch it sets: for a repo on shipyard.yml the facts' tag
    // prefix must be `v` and a `--work-branch` must be the default branch (a disagreeing flag is refused); for a repo on
    // release.json, or on neither, the flag is the work branch, as it has always been. Facts too broken to read are left
    // to the cut, which names what is wrong with them.
    const factsReadable = facts && facts.range && typeof facts.range.to === 'string' && facts.repo && typeof facts.repo.name === 'string';
    const settings = factsReadable
      ? await releaseSettingsOf({ dir: path.resolve(opts.dir), rev: facts.range.to }, {
        repo: facts.repo.name, github, tagPrefix: facts.tagPrefix, workBranch: opts.workBranch || null, warn,
      })
      : { workBranch: opts.workBranch || null };
    // A light release (lib/light.js) has no prep file: its facts say so, and the version is the day's.
    if (isLight(facts)) {
      if (opts.prep !== undefined) throw new ReleaseError('--prep: a light release has no prep file (its repo\'s config says `profile: light`)');
      const { artifact } = await cutLight({
        dir: path.resolve(opts.dir), facts, github, out: path.resolve(opts.out), base: opts.base, within: opts.within || null, workBranch: settings.workBranch, date: opts.date || now().toISOString().slice(0, 10), shipyard, branchBy,
      });
      out.write(`Cut ${artifact.tag} (a light release): ${placed(artifact.branch, artifact.commit)}, artifact in ${opts.out}${skippedText(artifact)}.\n`);
      return 0;
    }
    const prep = readJson(need(opts, 'prep', '--prep'), 'prep file');
    const made = await cut({
      dir: path.resolve(opts.dir),
      facts,
      prep,
      github,
      out: path.resolve(opts.out),
      base: opts.base,
      within: opts.within || null,
      workBranch: settings.workBranch,
      changelogFile: opts.changelog,
      date: opts.date || now().toISOString().slice(0, 10),
      shipyard,
      trigger: opts.trigger === undefined ? null : opts.trigger,
      branchBy,
    });
    if (made.carried) {
      out.write(`Carried, not cut: nothing users see in ${made.carried.prs.length} change${made.carried.prs.length === 1 ? '' : 's'} (${made.carried.prs.map((n) => `#${n}`).join(', ')}), so no branch, release PR or version number was made; the note is in ${path.join(opts.out, 'carried')}.\n`);
      return 0;
    }
    if (made.preparedAgain) {
      const p = made.preparedAgain;
      const where = p.branchRequest ? `for ${p.branch}, asked to move to ${p.sha.slice(0, 7)} (${REQUEST_FILE} in ${opts.out}, for the release App to place)` : `on ${p.branch}, now at ${p.sha.slice(0, 7)}`;
      out.write(`Prepared ${p.tag} again on #${p.pr} for request ${p.request}: one commit ${where}; the new body is in ${path.join(opts.out, 'prepared-again')}, and no release-pr files were written.\n`);
      return 0;
    }
    const { artifact } = made;
    const patchText = artifact.patch ? ` (a patch of ${artifact.base}, with ${artifact.patch.fixes.map((f) => `#${f.pr}`).join(', ')} picked from ${artifact.workBranch})` : '';
    out.write(`Cut ${artifact.tag}${patchText}: ${placed(artifact.branch, artifact.commit)}, artifact in ${opts.out}${skippedText(artifact)}.\n`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard cut: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof LintError || e instanceof GitHubError)) throw e;
    err.write(`shipyard cut: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required)|--branch-by must)/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
