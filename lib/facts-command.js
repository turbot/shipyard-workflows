'use strict';

// `shipyard facts --repo <owner>/<name> --to <commit>`: write facts.json for the range from the
// newest release tag to the commit. Exit 0 when written, 1 when refused (the commit's workflow files are held by no branch or
// tag, so the cut could not push it, the commit lacks the newest commit of its release branch (`main`), the cut could not place its
// release branch (lib/gate-on-main.js `branchPlacerMessage`), or the router's gate workflow is not on `main`,
// which a kind with no candidate build also needs when the commit holds the repo's own candidate test, `.github/workflows/test-candidate.yml`,
// that the router records it from), 2 when the facts could not be made
// (no tag, a clone without GitHub's newest release tag, a range with no start, an API error, a detector
// that failed, a signs file for another range). Nothing is written then.
//
// `--detect-only` runs only the repo's breaking-change detector, at the range the facts would read, and writes the signs file
// (lib/facts.js `detectSigns`) to `--out` (`signs.json`) in place of the facts: cut.yml runs it in a job whose token is
// read-only. `--signs <file>` makes the facts with the signs that file holds, and runs no detector: cut.yml's job that holds
// the write token. Exit 0 when written, 2 when it could not be made (and, with `--signs`, a file for another range).

const fs = require('node:fs');
const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { CheckError } = require('./changelog-line');
const { buildFacts, detectSigns } = require('./facts');
const {
  ReleaseError, Refusal, git, resolveCommit, isBranchName, lineOf,
} = require('./release-git');
const { parseFixes } = require('./reship');
const { parseOptions, need, readJson } = require('./release-args');
const { releaseSettingsOf } = require('./release-settings');
const { YAML_FILE } = require('./repo-config');
const { unpushableMessage } = require('./pushable');
const {
  routerGateWorkflow, ownRecordGateWorkflow, gateMissingMessage, branchPlacer, branchPlacerMessage,
} = require('./gate-on-main');
const { containsBaseMessage } = require('./contains-base');
const { ownedByWorkflows } = require('./route');
const { workflowFiles } = require('./workflow-texts');
const { PATH: CANDIDATE_TEST_FILE } = require('./candidate-test');
const { changelogCollisions, report: preflightReport } = require('./facts-preflight');

const USAGE = 'usage: shipyard facts --repo <owner>/<name> [--to <commit>] [--from <tag>] [--tag-prefix <prefix>] [--base <release branch>] [--dir <checkout>] [--out <facts.json>] [--fixes "<sha> <sha> ..." --work-branch <branch>] [--detect-only | --signs <signs.json>]\n       shipyard facts --area <release_area> --repo <owner>/<name> [--to <work branch tip>] [--dir <checkout>] [--changelog <path>] [--out <facts.json>]';
const FLAGS = {
  '--area': 'area', '--changelog': 'changelog', '--repo': 'repo', '--to': 'to', '--from': 'from', '--tag-prefix': 'tagPrefix', '--base': 'base', '--dir': 'dir', '--out': 'out', '--fixes': 'fixes', '--work-branch': 'workBranch', '--signs': 'signs',
};
const SWITCHES = { '--detect-only': 'detectOnly' };

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  // The refusals a `--area` preflight has found so far (see `refuse` below): a check that then fails outright still reports them.
  const refusals = [];
  try {
    const opts = parseOptions(argv, FLAGS, { dir: '.', to: 'HEAD', tagPrefix: 'v', base: 'main' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-cut.md for what the facts hold.\n`);
      return 0;
    }
    if (opts.detectOnly && opts.signs !== undefined) throw new ReleaseError('--detect-only writes the signs file and --signs reads one: give one of them');
    // `--area`: the preflight of a repo's first prep, before its `release_area` property is set (docs/release-cut.md, "The first
    // prep, before the area is set"). It takes the area from the flag, makes every check the first prep makes, prints every
    // refusal and flag, and writes no file unless `--out` asks for the facts.
    const preflight = opts.area !== undefined;
    if (preflight) {
      if (!opts.area.trim()) throw new ReleaseError('--area needs the release area the repo is to be set to, such as pipelings');
      if (opts.detectOnly || opts.signs !== undefined || opts.fixes !== undefined || opts.workBranch !== undefined) {
        throw new ReleaseError('--area checks a first prep: it takes none of --detect-only, --signs, --fixes and --work-branch');
      }
    } else if (opts.changelog !== undefined) {
      throw new ReleaseError('--changelog is for --area, which checks the CHANGELOG file the cut would write');
    }
    const changelogFile = opts.changelog === undefined ? 'CHANGELOG.md' : opts.changelog;
    if (path.isAbsolute(changelogFile) || changelogFile.split(/[\\/]/).includes('..') || /^-|[\r\n]/.test(changelogFile)) {
      throw new ReleaseError(`--changelog must be a path inside the repo, not ${JSON.stringify(String(changelogFile).slice(0, 80))}`);
    }
    if (opts.out === undefined && !preflight) opts.out = opts.detectOnly ? 'signs.json' : 'facts.json';
    const repo = opts.repo || env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('--repo is required, as <owner>/<name> (or set GITHUB_REPOSITORY)');
    const dir = path.resolve(need(opts, 'dir', '--dir'));
    // A patch (docs/release-cut.md, "A patch"): `--to` is the tip of the production tag's branch, and the fixes are merge
    // commits of the work branch. Both flags or neither.
    if ((opts.fixes === undefined) !== (opts.workBranch === undefined)) throw new ReleaseError('--fixes and --work-branch go together: a patch names its fixes and the work branch they merged into');
    const fixes = opts.fixes === undefined ? [] : parseFixes(opts.fixes);
    if (opts.fixes !== undefined && !fixes.length) throw new ReleaseError('--fixes names no commit: a patch takes at least one fix');
    if (opts.workBranch !== undefined && (!isBranchName(opts.workBranch) || lineOf(opts.workBranch) !== null)) {
      throw new ReleaseError(`--work-branch must be a work branch (develop, or the repo's workBranch), not ${JSON.stringify(String(opts.workBranch).slice(0, 80))}: a patch is started on the branch its fixes merged into`);
    }

    // The branch the release PR goes into, as the cut's `--base` names it (cut.yml passes its `base` input): the commit must hold its tip.
    if (!isBranchName(opts.base) || lineOf(opts.base) === null) {
      throw new ReleaseError(`--base must be a release branch (main, or main-<x.y>), not ${JSON.stringify(String(opts.base).slice(0, 80))}`);
    }

    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, sleep: io.sleep });
    const toSha = resolveCommit(dir, opts.to);
    // The repo's config at the commit being released, with its tag prefix and work branch: from `.github/shipyard.yml`
    // through `resolveConfig`; with no file, from the flags (lib/release-settings.js).
    const settings = await releaseSettingsOf({ dir, rev: toSha }, {
      repo, github, tagPrefix: opts.tagPrefix, workBranch: opts.workBranch || null, warn: (line) => err.write(`Warning: ${line}\n`),
      ...(preflight ? { area: opts.area } : {}),
    });
    // A refusal stops the facts; in a preflight it is kept, and the checks go on, so one run names every one.
    const nothing = preflight ? 'Nothing was written.' : 'No facts were written.';
    const refuse = (message) => {
      if (!preflight) throw new Refusal(message);
      refusals.push(message);
    };

    // Only the detector: none of the checks below, which are the facts' own, and nothing else from GitHub.
    if (opts.detectOnly) {
      const signs = await detectSigns({
        dir, repo, to: toSha, from: opts.from, tagPrefix: settings.tagPrefix, github, config: settings.config, configPath: settings.file || YAML_FILE, execFileImpl: io.execFileImpl,
        note: (line) => out.write(`${line}\n`), fixes,
      });
      fs.writeFileSync(opts.out, `${JSON.stringify(signs, null, 2)}\n`);
      out.write(`Signs written to ${opts.out}: ${signs.detector ? `${signs.signs.length} breaking sign${signs.signs.length === 1 ? '' : 's'} from the repo's detector` : 'the repo has no detector'}, from ${signs.from} to ${signs.to.slice(0, 7)}.\n`);
      return 0;
    }
    // The detector's signs, made by `--detect-only` in another job: read here as data, and checked against the range below.
    const signs = opts.signs === undefined ? undefined : readJson(opts.signs, 'signs file');

    // The cut pushes a new `release/<version>` ref at this commit with a token that has no `workflows` permission, which GitHub
    // refuses when no branch or tag tip holds the commit's workflow files (the start's check, lib/pushable.js). The prep run makes
    // its facts first, so it learns here, before any report is written, that the cut would stop. A patch's commit is the tip of
    // its base, a branch, so it always passes.
    const why = unpushableMessage(dir, toSha, { branch: settings.workBranch, nothing });
    if (why) refuse(why);

    // The release PR goes into `--base` (`main`), and the release check fails a candidate that lacks that branch's newest commit
    // (`contains-base`), after the cut has pushed its branch and opened the PR. So the prep run stops here, before the cut, when the
    // branch holds a commit the commit lacks (lib/contains-base.js). A patch's commit is the tip of its own release branch, and its prep run may name no `--base`: not asked.
    if (!fixes.length) {
      const behind = containsBaseMessage(dir, toSha, { branch: opts.base, workBranch: settings.workBranch, nothing });
      if (behind) refuse(behind);
    }

    // The router starts the release gate by dispatching its `shipyard-release.yml` on `main` and reads `.github/shipyard.yml` there, and a
    // repo's `main` holds both only after its first router release merges (lib/gate-on-main.js). A repo the router releases without either there would have the cut push its
    // release branch and then fail to start the gate, so the prep run stops here, before the cut.
    const files = workflowFiles(dir, toSha);
    const workflows = files.map((f) => f.text);
    // A kind with no candidate build is recorded by the router from the repo's own candidate test when the commit holds it (the prep
    // reads the default branch, where the router reads the file), so it needs the gate on `main` as a kind with one does.
    const candidateTest = files.some((f) => f.file === CANDIDATE_TEST_FILE);
    // A repo that owns its record and passes it `gate-workflow: shipyard-release.yml` starts the same gate on `main`, so it needs the same files there.
    const gate = routerGateWorkflow({
      file: settings.file, settings: settings.config, owned: ownedByWorkflows(workflows), candidateTest,
    })
      || ownRecordGateWorkflow({ file: settings.file, texts: workflows });
    if (gate) {
      const missing = await gateMissingMessage({ github, repo, workflow: gate, nothing });
      if (missing) refuse(missing);
    }

    // Who places the release branch the cut makes (lib/gate-on-main.js `branchPlacer`): a cut that asks the release App for it needs
    // the router's files on `main`, and a cut by the job token is refused by a rule on `release/**` that holds `creation`. Either would
    // stop after the cut's commits, so the prep run stops here instead.
    const placer = branchPlacer({
      file: settings.file, settings: settings.config, owned: ownedByWorkflows(workflows), files,
    });
    const unplaceable = await branchPlacerMessage({
      github, repo, placer, nothing,
    });
    if (unplaceable) refuse(unplaceable);

    const makeFacts = () => buildFacts({
      dir, repo, to: toSha, from: opts.from, tagPrefix: settings.tagPrefix, github, config: settings.config, configPath: settings.file || YAML_FILE, execFileImpl: io.execFileImpl, fetchImpl: io.fetch,
      note: (line) => out.write(`${line}\n`), fixes, workBranch: settings.workBranch, signs,
    });
    if (preflight) {
      let made = null;
      let notMade = null;
      try {
        made = await makeFacts();
      } catch (e) {
        // What the first prep could not make facts of (a tag not in the history, no start) is told with the refusals, never in place of them.
        if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof CheckError)) throw e;
        notMade = e.message;
      }
      if (made) refusals.push(...changelogCollisions({ dir, sha: toSha, facts: made, file: changelogFile }));
      if (made && opts.out !== undefined) fs.writeFileSync(opts.out, `${JSON.stringify(made, null, 2)}\n`);
      return preflightReport({ out, err, repo, area: opts.area, refusals, facts: made, notMade });
    }
    const facts = await makeFacts();
    fs.writeFileSync(opts.out, `${JSON.stringify(facts, null, 2)}\n`);
    out.write(`Facts written to ${opts.out}: ${facts.prs.length} PRs from ${facts.range.from} to ${facts.range.to.slice(0, 7)}${facts.firstRelease ? ` (the first release, ${facts.firstRelease.version})` : ''}${facts.patch ? ` (a patch of ${facts.patch.fixes.length} fix${facts.patch.fixes.length === 1 ? '' : 'es'} from ${facts.patch.workBranch})` : ''}${facts.mergeBacks.length ? ` (and ${facts.mergeBacks.length} merge-back, not counted)` : ''}, ${facts.flags.length} flags, ${facts.breaking.length} breaking signs.\n`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard facts: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof CheckError)) throw e;
    for (const r of refusals) err.write(`shipyard facts: refused: ${r}\n`);
    err.write(`shipyard facts: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
