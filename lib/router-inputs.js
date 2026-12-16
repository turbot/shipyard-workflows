'use strict';

// What the jobs of `workflows/router.yml` take, from the router's decision (lib/route.js) and the repo's resolved settings
// (lib/resolve.js). The router's first job prints these as its outputs, and each later job passes them to the published workflow
// it calls, so a value a job needs is worked out, and checked, once, before any flow runs.
//
//   pr                  the release PR: a dispatch's `args.pr`, else the PR of the event. Needed by `record`, `gate` and
//                       `prepare-again`, and by a `recheck` dispatch whatever it runs.
//   comment             a `prepare-again` dispatch's `args.comment`, the ID of the `/prepare-again` comment, which the job reads
//                       again from GitHub
//   prepare-again-note  why a `/prepare-again` is refused although the router decided it, or empty: the request is applied by the
//                       router's cut and its record, so a repo that owns `cut` or `record` (its `own` list or a workflow of its
//                       own), or whose kind has no candidate build for the record and no candidate test of its own
//                       (`.github/workflows/test-candidate.yml`), cannot be prepared again here. The job replies on the PR with it
//                       and files nothing. A repo with the candidate test is prepared again: the router tests the PR's new head. An
//                       npm package is refused too: its digest covers CHANGELOG.md, which a new prep changes, and a prepared-again
//                       record keeps the old digest, so its ship would stop at the merge (close the PR and cut again)
//   commit, prep        a `prep` dispatch's `args.commit` (the commit the prep job read) and `args.prep` (the prep file, as JSON)
//   patch               `true` for a `prep` dispatch that asks for a patch (`args.patch: true`, with `args.fixes`), else empty: the cut
//                       is then a patch of the base's tip with the fixes picked on (docs/how-we-release.md, "Patches and patch lines")
//   trigger             a `prep` dispatch's `args.trigger`, how the prep job was started (a scheduled cadence such as `daily`, `weekly`, `hourly` or `every-6h`, `by hand`, `release:now`, `re-ship`,
//                       `prepare again`), else empty. The cut carries a scheduled start whose every change the prep groups
//                       `Internal` (docs/how-we-release.md, "Nothing users see"); a dispatch with no trigger cuts, as it always has
//   approvers           the area's approver team, `<org>/<team>`, for the release check's `/level` comments
//   candidate           the published workflow that builds and tests the candidate before the record, by kind: `go-cli`
//                       (go-cli-results.yml), `go-library` (go-library-candidate.yml), `npm-package` (npm-package-candidate.yml,
//                       which the route step hands the release's version, `candidate-version`) or `terraform-provider`
//                       (terraform-provider-candidate.yml); `test` for a kind with none whose
//                       candidate test the router runs (the record reads that test's run, which the route job finds from its
//                       `shipyard/candidate-test` status, and judges it: record.yml `judge-run`); empty for a kind with neither,
//                       and when no record runs
//   test-no-record      `true` where the `test-candidate` flow runs for a repo the router records nothing for (it owns `record`, or
//                       its kind has no such step): the test's end then starts no `record` (`shipyard candidate-test --no-record`),
//                       and the repo's own record reads the `shipyard/candidate-test` status. Else empty
//   binary, make-target, test-target, consumer
//                       that workflow's inputs: the program is named as the repo is; `build.make` and `build.test` of a
//                       go-cli; a go-library's first `consumers` entry, its main consumer
//   ci-workflows        the repo's workflow files that are named `test-pr.yml` or hold a job named `ci` (the `ci` contract, which
//                       a repo drops once it has moved to `test-pr.yml`), each once, which the record runs on the release PR's head
//   tag-signal          for a push that tags: `merge` for a go-library (the tag is the publish), `ship-job` for every other kind (the ship
//                       job's result is what lets it tag: a go-cli's `ship` job, an npm package's `ship-npm-package`, a Terraform provider's
//                       `ship-terraform-provider`, or the `ship-hook` job that runs the repo's own
//                       `.github/workflows/ship.yml`); empty when no tag runs, and for a service, docs-site or shipyard repo with no
//                       `ship-hook` flow, whose ship nothing in this run reports
//   ship-kind           which of the router's ship jobs a push runs: `go-cli` (the `ship` job, go-cli-ship.yml), `npm-package` (the
//                       `ship-npm-package` job, npm-package-ship.yml) or `terraform-provider` (the `ship-terraform-provider` job,
//                       terraform-provider-ship.yml), the kind, when the repo runs `ship` on a push; else empty
//   tag-from-shipped    `true` for a push of a repo that makes its own tag, when that tag comes only from the repo's
//                       `/shipped` flow (its own `tag.yml` caller runs on a comment and passes no `ship-result`: `callerSignal` in lib/tag-signal.js says `shipped`, and
//                       `shippedMergesBack` says it leaves `merge-back` on), else empty. That flow tags and merges back with no time limit, so the push's
//                       merge-back waits for no tag, ends well when there is none and leaves the merge-back to it
//   build-image, runner, platform, siblings
//                       a Go CLI's build environment, for its ship, its candidate and its prerelease's build: `build.image` (a container image the build runs
//                       in, empty to install goreleaser on the runner), `build.runner` (`ubuntu-latest` unless named), `build.platform`
//                       and `build.siblings` (public repos the build needs beside the repo, comma-separated); empty for every other
//                       kind, and when none of the ship, the record and the prerelease runs
//   build-environments  `build.environments` for the same three, as compact JSON: a list of `{name, runner, image, platform, goreleaser}`
//                       with each one the file leaves out empty (the runner `ubuntu-latest`), so the workflows build each environment's
//                       targets in a job of its own. Empty when the file names none, and then build-image, runner and platform are the
//                       one environment; with it they are empty but the default runner, and a cgo build needs no `build.image`
//   max-glibc, max-glibcxx
//                       `build.glibc` and `build.glibcxx`, the newest glibc and GLIBCXX the Linux binaries may need, for the ship, the
//                       candidate and the prerelease's build (a `prerelease-files` run, on the work branch at the prerelease's commit, so
//                       the limits are that commit's), which keeps its binaries for the check where one is declared; empty when the
//                       file declares none, and then nothing is checked or kept. The `prerelease` run on `main` passes them to no job:
//                       its check reads the limits at the prerelease's commit itself (lib/prerelease-check-command.js), never `main`'s
//   tag-note            why no tag is made although the router decided it, or empty: a repo that owns its `ship` but not its `tag` has no
//                       result of that ship in this run, and a tag with none could tag a release that failed to ship, so it owns `tag`
//                       too, and tags in its own ship workflow once the ship passes (a service, docs-site or shipyard repo may instead
//                       add `.github/workflows/ship.yml` and drop `ship` from `own`). A service, docs-site or shipyard repo that owns
//                       neither and whose pushed branch holds no `ship.yml` has no ship at all to wait for, so it is never tagged at the
//                       merge alone: the note names both ways, the `ship.yml` or its own ship and tag. Empty with the `ship-hook` flow
//   page-targets        where the changelog page may go, `<owner>/<name>:<folder>/` entries, comma-separated: the product's own site
//                       under `announce.page`; empty when the repo has no page
//   homebrew-tap, homebrew-formula, homebrew-binary, homebrew-desc, homebrew-homepage, homebrew-license, homebrew-versioned,
//   homebrew-archive    the Homebrew job's inputs, for a Go CLI whose push tags: the tap (the repo's owner's `homebrew-tap`), the formula
//                       (the repo's name), the program (the repo's name), the description, homepage and license (the file's, else the
//                       repo's on GitHub), whether the versioned copy is written (`true` or `false`) and the archive's file name,
//                       the file's or the one `.goreleaser.yml` makes, or with `build.environments` the one every environment's goreleaser
//                       file makes (lib/goreleaser.js; empty: the formula's own default). All
//                       empty for another kind, and where the ship is not run or no tag is made
//   after-ship          the repo's `test-shipped.yml`, the one workflow the `after-ship` job starts (a comma-separated list for the command), when that flow runs
//   after-ship-wait     the minutes the `after-ship` job waits for it to end: the file's `afterShipWaitMinutes`, else 30. The
//                       report's own run (an `after-ship-report` dispatch) names the minutes the job waited, `args.wait`, for its words
//   announce-held       `true` on a push whose `after-ship` flow runs and whose file sets `announceAfterShip`: the announcement and the
//                       page wait for `after-ship` (their `-proved` jobs) instead of following the tag, and each holds itself until a run
//                       of test-shipped.yml has passed for the release (lib/live-hold.js), and the `after-ship` job waits for the
//                       report's run (its limit 10 minutes longer); empty otherwise, and nothing changes
//   after-ship-timeout the `after-ship` job's own limit in minutes: the wait and a quarter hour more (GitHub's expressions have no sum)
//   after-ship-tag, after-ship-results
//                       an `after-ship-report` dispatch's `args.tag` and `args.results` (what each workflow came to), checked, the
//                       results as compact JSON
//   product, floating-major, assets
//                       the tag's inputs: the product's name (empty: the repo's), whether `tag.floatingMajor` is on, and the artifact a
//                       go-cli's or an npm package's ship job uploads (`release-assets`; empty for every other kind). A `shipped` dispatch may name one
//                       of its own: `args.assets` with the `args.assets-run-id` of the run that uploaded it
//   shipped-assets-run-id
//                       that run id, or empty
//   announce-tag        an `announce` dispatch's `args.tag`, the release tag to announce
//   reship, fixes       a `reship` dispatch's `args.reship` (the version, X.Y.Z) and `args.fixes` (full commit ids, space-separated);
//                       a patch's `args.fixes`, the same list, which a patch must name
//   pre-branch, pre-version, pre-kind
//                       a `prerelease` dispatch's `args.branch` (the work branch when absent), `args.version` and `args.pre`
//                       (`alpha`, `beta` or `rc`); its `args.commit` is `commit`
//   pre-build           the published workflow that builds a prerelease's files, by kind: `go-cli`
//                       (go-cli-prerelease-build.yml, which then also sets `make-target`, and `assets` to the artifact it uploads); empty for a
//                       kind whose prerelease has no files. A Go CLI built with cgo and no `build.image` is refused, naming it. The `prerelease`
//                       run on `main` starts that build on the work branch (`prerelease-build` job) and the build is the `prerelease-files` run
//   pre-tag             a `prerelease-files` dispatch's `args.tag`, the prerelease tag the build is made for (v1.5.0-rc.1)
//   check-wait-minutes  the file's `checkWaitMinutes`, for the record's `check-wait-minutes` (the record job and its prepared-again mode), as a
//                       whole number of minutes, or empty when the file sets none (the record then keeps its own default). The file
//                       allows up to 180 and the record at most 60 (RECORD_MAX_WAIT_MINUTES), so a larger value is passed as 60
//   check-wait-note     what was done to a value above that, or empty (and empty where no record or cut runs)
//   gate-workflow       the fixed file the record starts the release gate through on `main`, `shipyard-release.yml`, where a record
//                       or a cut (whose prepared-again record follows it) runs; empty for a kind whose gate is central (a plugin:
//                       turbot/shipyard's `hub-release` workflow gates it, lib/kinds.js), whose record then starts no gate in the repo
//   read-team           `true` where the release check runs and may read the approver team in the repo's `release` environment; empty
//                       for a kind whose steps are central, which has no such environment: its check reads no team
//   record-note         why the record is not run although the router decided it, or empty: the record reads the candidate's
//                       results, and Shipyard has no candidate build for every repo yet (a kind with no published candidate
//                       workflow). Such a repo adds its own candidate test, `.github/workflows/test-candidate.yml`, or owns its
//                       `record`
//
// A value that does not hold what the flow needs is a RouteError naming the input, so the router's first job fails and no
// flow runs. Nothing here reads a file, the clock or the network.

const { RouteError, HOOK_KINDS, SHIP_HOOK_PATH, TEST_SHIPPED } = require('./route');
const { TRIGGERS } = require('./prep-job');
const { parseYaml } = require('./contract');
const { PLAIN_TEXT, SPDX, FORMULA, TAP, archiveOk } = require('./config');
const { archiveOfGoreleaser } = require('./goreleaser');
const {
  DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, resultsOf,
} = require('./after-ship');

const SHA = /^[0-9a-f]{40}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// A value shown in an error: one line, cut short, so an input never writes a workflow command or a long line.
const shown = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').slice(0, 60);

// `args.fixes`: full commit ids separated by spaces, at most MAX_FIXES. A reship may name none; a patch must (its caller checks).
function fixesOf(value) {
  const fixes = typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : null;
  if (!fixes || fixes.length > MAX_FIXES || !fixes.every((f) => SHA.test(f))) throw new RouteError(`args.fixes must be full 40-character commit ids separated by spaces (at most ${MAX_FIXES}), not ${JSON.stringify(shown(value))}`);
  return fixes;
}
const positive = (v) => Number.isSafeInteger(v) && v > 0;

// The flows that read the release PR's number, and must have it, and the one action that does whatever its flows are: a `recheck`
// starts the check of that PR (the router's `check-start`) and records it, also for a repo that owns its record and so runs no
// `record` here (lib/route.js).
const NEEDS_PR = Object.freeze(['record', 'gate', 'prepare-again', 'recheck']);
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const PRE_KINDS = Object.freeze(['alpha', 'beta', 'rc']);
const PRE_TAG = /^[A-Za-z0-9._-]{0,50}(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(alpha|beta|rc)\.[1-9][0-9]{0,5}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const MAX_FIXES = 100;
// The most minutes record.yml waits (its `check-wait-minutes` input), though the file's `checkWaitMinutes` allows up to 180.
const RECORD_MAX_WAIT_MINUTES = 60;
// How long the `after-ship` job of a repo that sets `announceAfterShip` waits for the report's run (the router's `AWAIT`).
const AWAIT_REPORT_MINUTES = 10;
// What the `after-ship` job's own limit holds beyond the wait: the start, the finding of each run and the hand-over of the report.
const AFTER_SHIP_SLACK_MINUTES = 15;
// The artifact a go-cli's, an npm package's or a Terraform provider's ship job uploads, which the tag job attaches to the GitHub Release
// (go-cli-ship.yml, npm-package-ship.yml and terraform-provider-ship.yml `artifact`; a provider's is uploaded by its `sign` job, signed).
const SHIP_ARTIFACT = 'release-assets';
// The runner the Go CLI workflows use when none is named (their own default, which an empty input would not keep).
const DEFAULT_RUNNER = 'ubuntu-latest';
// The published workflow that makes a kind's candidate results before its record.
const CANDIDATES = Object.freeze({
  'go-cli': 'go-cli', 'go-library': 'go-library', 'npm-package': 'npm-package', 'terraform-provider': 'terraform-provider',
});
// The kinds whose ship is Shipyard's own, each run by a job of the router of its own (the route job's `ship-kind`).
const SHIP_KINDS = Object.freeze(['go-cli', 'npm-package', 'terraform-provider']);
// The fixed file every repo holds, through which the record starts the release gate on `main`.
const GATE_WORKFLOW = 'shipyard-release.yml';
// The `candidate` of a repo whose record reads its own candidate test's run: no job of the router's builds it.
const TESTED = 'test';
/**
 * True when the router runs the repo's candidate test and records from it: the default branch holds
 * `.github/workflows/test-candidate.yml`, and the router runs the repo's cut (a repo that owns `cut` tests in its own cut workflow).
 * @param {{own?: string[], flows?: string[]}} settings  `resolveConfig`'s settings
 * @param {string[]} [owned]  flows a workflow of the repo's own runs (`ownedByWorkflows`)
 * @param {boolean} [candidateTest]  the default branch holds the file
 */
function testedHere(settings, owned = [], candidateTest = false) {
  const own = new Set([...((settings && settings.own) || []), ...(Array.isArray(owned) ? owned : [])]);
  return candidateTest === true && ((settings && settings.flows) || []).includes('cut') && !own.has('cut');
}

// The two fixed files every repo holds: neither is the `ci` workflow, whatever it holds.
const FIXED_FILES = Object.freeze(['shipyard-pr.yml', 'shipyard-release.yml']);
// The workflow a repo's PR tests are in, found by its name alone: it need not hold a job named `ci`, nor be YAML Shipyard can read.
const TEST_PR_FILE = 'test-pr.yml';

/**
 * The workflow files the record runs on the release PR's head: `test-pr.yml`, by its name, and each file that holds the `ci`
 * job, a job whose id is `ci` or whose `name:` is `ci`, while a repo changes from one to the other. A file is listed once, and
 * `test-pr.yml` is listed whatever it holds. Any other file that is not YAML, or not a map of jobs, is passed over: it holds
 * no job GitHub would run either.
 * @param {{file: string, text: string}[]} files  each workflow file of `.github/workflows`, by its name in that folder
 * @returns {string[]} the file names, sorted, each once
 */
function ciWorkflowsOf(files) {
  const found = [];
  for (const { file, text } of files) {
    const name = String(file).split('/').pop();
    if (FIXED_FILES.includes(name)) continue;
    if (name === TEST_PR_FILE) {
      found.push(name);
      continue;
    }
    let jobs;
    try {
      jobs = parseYaml(String(text), name).get('jobs');
    } catch {
      continue;
    }
    if (!(jobs instanceof Map)) continue;
    for (const [id, job] of jobs) {
      if (id === 'ci' || (job instanceof Map && job.get('name') === 'ci')) {
        found.push(name);
        break;
      }
    }
  }
  return found.sort();
}

// The archive name the goreleaser file makes, or with `build.environments` the one every environment's file makes: each builds
// its own targets, so the darwin and linux archives can come from two files. Names that differ only in extension (zip for darwin,
// tar.gz for linux) are `{ext}`; names that differ otherwise are refused, naming homebrew.archive, before anything ships.
function archiveOfGoreleasers(goreleaser) {
  const made = Array.isArray(goreleaser) ? goreleaser.map((g) => archiveOfGoreleaser(g && g.text, g && g.file)) : [archiveOfGoreleaser(goreleaser)];
  const bad = made.find((m) => m.why);
  if (bad) throw new RouteError(`homebrew.archive is not set, and ${bad.why}`);
  const names = [...new Set(made.map((m) => m.archive).filter(Boolean))];
  if (names.length <= 1) return names[0] || '';
  const stems = [...new Set(names.map((n) => n.replace(/\.(tar\.gz|zip|\{ext\})$/, '')))];
  if (stems.length === 1) return `${stems[0]}.{ext}`;
  throw new RouteError(`homebrew.archive is not set, and the goreleaser files of build.environments name their archives differently (${names.map((n) => JSON.stringify(shown(n))).join(', ')}): give each environment's file the same archive name_template, or set homebrew.archive in .github/shipyard.yml to the archive's file name`);
}

// The Homebrew job's inputs, each checked here so a value the formula cannot hold stops the route job, before the ship and the
// tag, and names the key to set. The tap must be the repo's own org's: the release App's token for the tap is the org's, never a
// repo's file's to point elsewhere.
function homebrewInputs(h, { repo, goreleaser }) {
  const [owner, name] = String(repo).split('/');
  const fail = (key, problem, fix) => { throw new RouteError(`homebrew.${key} ${problem}: ${fix}`); };
  if (typeof h.tap !== 'string' || !TAP.test(h.tap)) fail('tap', `is ${JSON.stringify(shown(h.tap))}, not a repo`, 'set it to the tap, as <owner>/<name>, such as example-org/homebrew-tap');
  if (h.tap.split('/')[0].toLowerCase() !== String(owner).toLowerCase()) {
    fail('tap', `is ${JSON.stringify(shown(h.tap))}, which is not in ${owner}`, `the tap must be in the repo's own org: set it to ${owner}/homebrew-tap, or the tap's name in ${owner}`);
  }
  if (typeof h.formula !== 'string' || !FORMULA.test(h.formula)) {
    fail('formula', `is ${JSON.stringify(shown(h.formula))}, not a formula name (lower-case words joined by hyphens, starting with a letter)`, `set homebrew.formula in .github/shipyard.yml, such as ${JSON.stringify(String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '') || 'example')}`);
  }
  if (typeof h.desc !== 'string' || !h.desc.trim() || !PLAIN_TEXT.test(h.desc)) {
    const set = typeof h.desc === 'string' && h.desc.trim();
    fail('desc', set ? (h.desc.length > 200 ? `is ${h.desc.length} characters, over the 200 a formula's description may be` : 'holds a double quote, backslash, # or line break') : 'is not set, and the repo has no description on GitHub', 'set homebrew.desc in .github/shipyard.yml to one line of plain text of at most 200 characters');
  }
  if (typeof h.homepage !== 'string' || !/^https:\/\/[^\s"]+$/.test(h.homepage)) {
    fail('homepage', typeof h.homepage === 'string' && h.homepage ? `is ${JSON.stringify(shown(h.homepage))}, not an https address` : 'is not set, and the repo has no homepage on GitHub', 'set homebrew.homepage in .github/shipyard.yml to an https address');
  }
  if (h.license !== null && h.license !== undefined && (typeof h.license !== 'string' || !SPDX.test(h.license))) {
    fail('license', `is ${JSON.stringify(shown(h.license))}, not an SPDX name`, 'set homebrew.license in .github/shipyard.yml, such as AGPL-3.0');
  }
  let archive = typeof h.archive === 'string' ? h.archive : '';
  if (!archive) {
    archive = archiveOfGoreleasers(goreleaser);
  } else if (!archiveOk(archive)) {
    fail('archive', `is ${JSON.stringify(shown(archive))}, not an archive name`, 'set it to the archive\'s file name with {os} and {arch} where they go, such as "{name}_{os}_{arch}.tar.gz" ({name}, {version} and {ext} are the only other braces)');
  }
  return {
    'homebrew-tap': h.tap,
    'homebrew-formula': h.formula,
    'homebrew-binary': name || '',
    'homebrew-desc': h.desc.trim(),
    'homebrew-homepage': h.homepage,
    'homebrew-license': h.license || '',
    'homebrew-versioned': String(h.versioned === true),
    'homebrew-archive': archive,
  };
}

/**
 * @param {object} o
 * @param {{flows: string[], args?: object}} o.decision  what `route` decided
 * @param {object} o.settings     `resolveConfig`'s settings
 * @param {string} o.repo         `<owner>/<name>`
 * @param {number|string} [o.pr]  the PR of a pull_request or pull_request_review event
 * @param {string[]} [o.ciWorkflows]  `ciWorkflowsOf` of the repo's workflow files
 * @param {string|null|Array<{file: string, text: string|null}>} [o.goreleaser]  the text of the repo's `.goreleaser.yml`, for the Homebrew archive's
 *   name when the file sets none; with `build.environments`, each environment's goreleaser file and its text (null for one the commit does not hold)
 * @param {string[]} [o.owned]   flows a workflow of the repo's own runs (`ownedByWorkflows`), for `prepare-again-note`
 * @param {boolean} [o.tagFromShipped]  `callerSignal` of the repo's own tag workflows is `shipped` and they leave `merge-back` on: its tag and merge-back come from `/shipped` alone
 * @param {boolean} [o.candidateTest]  the default branch holds `.github/workflows/test-candidate.yml`
 * @returns {Record<string, string>} the outputs, each a string, empty where the flows that run take none
 * @throws {RouteError}
 */
function routerInputs({
  decision, settings, repo, pr, ciWorkflows = [], goreleaser = null, owned = [], tagFromShipped = false, candidateTest = false,
}) {
  const flows = decision.flows || [];
  const args = decision.args || {};
  const runs = (flow) => flows.includes(flow);
  const out = {
    pr: '',
    comment: '',
    'prepare-again-note': '',
    commit: '',
    prep: '',
    patch: '',
    trigger: '',
    approvers: settings.approversTeam,
    candidate: '',
    'test-no-record': '',
    binary: '',
    'make-target': '',
    'test-target': '',
    consumer: '',
    'ci-workflows': ciWorkflows.join(','),
    'check-wait-minutes': '',
    'check-wait-note': '',
    'gate-workflow': '',
    'read-team': '',
    'record-note': '',
    'tag-signal': '',
    'ship-kind': '',
    'tag-from-shipped': '',
    'build-image': '',
    runner: '',
    platform: '',
    siblings: '',
    'build-environments': '',
    'max-glibc': '',
    'max-glibcxx': '',
    'tag-note': '',
    'after-ship': '',
    'after-ship-wait': '',
    'after-ship-timeout': '',
    'announce-held': '',
    'after-ship-tag': '',
    'after-ship-results': '',
    'homebrew-tap': '',
    'homebrew-formula': '',
    'homebrew-binary': '',
    'homebrew-desc': '',
    'homebrew-homepage': '',
    'homebrew-license': '',
    'homebrew-versioned': '',
    'homebrew-archive': '',
    'page-targets': '',
    product: typeof settings.product === 'string' ? settings.product : '',
    'floating-major': String(Boolean(isObject(settings.tag) && settings.tag.floatingMajor === true)),
    assets: '',
    'shipped-assets-run-id': '',
    'announce-tag': '',
    reship: '',
    fixes: '',
    'pre-branch': '',
    'pre-version': '',
    'pre-kind': '',
    'pre-build': '',
    'pre-tag': '',
  };

  // A dispatch names its PR in args; an event's PR is the event's own. A dispatch's args win over nothing else: a dispatch has no
  // event PR.
  let number = null;
  if (Object.hasOwn(args, 'pr')) {
    if (!positive(args.pr)) throw new RouteError(`args.pr must be the release PR's number, a positive whole number such as {"pr": 12}, not ${JSON.stringify(args.pr)}`);
    number = args.pr;
  } else if (pr !== undefined && pr !== null && pr !== '') {
    const n = typeof pr === 'number' ? pr : (/^[1-9][0-9]{0,9}$/.test(String(pr)) ? Number(pr) : NaN);
    if (!positive(n)) throw new RouteError(`the event's PR must be a positive whole number, not ${JSON.stringify(String(pr))}`);
    number = n;
  }
  // A refused `recheck` (off main or main-<x.y>) runs nothing, and needs nothing.
  const needing = NEEDS_PR.filter((f) => runs(f) || (f === 'recheck' && decision.action === 'recheck' && flows.length > 0));
  if (needing.length && number === null) {
    throw new RouteError(`args.pr is required: ${needing.join(' and ')} ${needing.length === 1 ? 'reads' : 'read'} the release PR, so give its number, such as {"pr": 12}`);
  }
  if (number !== null) out.pr = String(number);

  if (runs('prep')) {
    if (typeof args.commit !== 'string' || !SHA.test(args.commit)) {
      throw new RouteError('args.commit is required for prep: the full 40-character commit the prep job read, such as {"commit": "<sha>", "prep": {...}}');
    }
    if (!isObject(args.prep)) throw new RouteError('args.prep is required for prep: the prep file the prep run wrote, as a JSON object, such as {"commit": "<sha>", "prep": {...}}');
    out.commit = args.commit;
    out.prep = JSON.stringify(args.prep);
    if (Object.hasOwn(args, 'trigger')) {
      if (typeof args.trigger !== 'string' || !TRIGGERS.includes(args.trigger)) throw new RouteError(`args.trigger must be how the prep job was started, one of ${TRIGGERS.join(', ')}, not ${JSON.stringify(shown(args.trigger))}`);
      out.trigger = args.trigger;
    }
    // A patch is a prep dispatch that says so: the cut ships the fixes, already merged into the work branch, from the tip of the base.
    // It names at least one, and a fix list on any other prep is refused, as cut.yml refuses it, so nothing is written for either.
    const patch = args.patch === undefined ? false : args.patch;
    if (typeof patch !== 'boolean') throw new RouteError(`args.patch must be true or false, not ${JSON.stringify(shown(args.patch))}`);
    if (patch) {
      const fixes = Object.hasOwn(args, 'fixes') ? fixesOf(args.fixes) : [];
      if (!fixes.length) throw new RouteError('args.fixes is required for a patch: the merge commits of the fixes already merged into the work branch, full 40-character commit ids separated by spaces, such as {"commit": "<sha>", "prep": {...}, "patch": true, "fixes": "<sha>"}');
      out.patch = 'true';
      out.fixes = fixes.join(' ');
    } else if (Object.hasOwn(args, 'fixes')) {
      throw new RouteError('args.fixes goes with a patch or a reship: a cut takes no cherry-picks, so leave it out or set "patch": true');
    }
  }

  // A `/prepare-again` names the release PR (above) and the comment, which the job reads again. The request is applied by this
  // router's cut and recorded by its record, so a repo where the router runs neither for it is refused, with the reason.
  if (runs('prepare-again')) {
    if (!positive(args.comment)) throw new RouteError(`args.comment is required for prepare-again: the /prepare-again comment's ID, a positive whole number such as {"pr": 12, "comment": 345}, not ${JSON.stringify(shown(args.comment))}`);
    out.comment = String(args.comment);
    const own = new Set([...(settings.own || []), ...(Array.isArray(owned) ? owned : [])]);
    const notRun = ['cut', 'record'].filter((f) => own.has(f) || !(settings.flows || []).includes(f));
    if (notRun.length) {
      out['prepare-again-note'] = `this repo runs its own ${notRun.join(' and ')} (its \`own\` list, or a workflow of its own), so the router cannot apply a new prep to the release PR and record it. Cut the release again from the repo's own workflow instead`;
    } else if (!Object.hasOwn(CANDIDATES, settings.kind) && !testedHere(settings, owned, candidateTest)) {
      out['prepare-again-note'] = `Shipyard has no candidate build for a ${settings.kind}, so the router runs no record for it, and a new prep would leave the page behind its head. Cut the release again instead, or add the repo's own candidate test (.github/workflows/test-candidate.yml on its default branch), which the router runs on the new head`;
    } else if (settings.kind === 'npm-package') {
      // The record's digest of an npm package covers every file in the tarball, and a new prep changes CHANGELOG.md, which npm packs.
      // A prepared-again record keeps the digest of the run the old page named, so the ship's check of the approved files would fail
      // after the merge and nothing would publish: refused here, before the release is stuck.
      out['prepare-again-note'] = 'an npm package\'s build digest covers every file in the package, CHANGELOG.md included, and a new prep changes the changelog, so the record would keep the old digest and the ship would stop at the merge. Close this release PR and cut the release again instead';
    }
  }

  // A reship names the commit (the tip of the work branch the version merged from), the version and, when it has them, the fixes.
  if (runs('reship')) {
    if (typeof args.commit !== 'string' || !SHA.test(args.commit)) throw new RouteError('args.commit is required for reship: the full 40-character commit the re-ship is cut from, such as {"commit": "<sha>", "reship": "1.2.3"}');
    if (typeof args.reship !== 'string' || !VERSION.test(args.reship)) throw new RouteError(`args.reship is required for reship: the version to ship again, X.Y.Z, such as {"commit": "<sha>", "reship": "1.2.3"}, not ${JSON.stringify(shown(args.reship))}`);
    const fixes = Object.hasOwn(args, 'fixes') ? fixesOf(args.fixes) : [];
    out.commit = args.commit;
    out.reship = args.reship;
    out.fixes = fixes.join(' ');
  }

  // A prerelease names the commit, the version and the kind; the branch is the work branch unless given. Its Release carries the
  // build's files, which a build by kind makes on the work branch (`pre-build`), started by the prerelease's `prerelease-build` job and
  // taken by its publish by the build run's id. A Go CLI, whose Release is its files, is built by go-cli-prerelease-build.yml, in the
  // build image, on the runner and platform and with the siblings its `build` settings name, as its ship is; one built with cgo and no
  // `build.image` is refused rather than given a build that does not link. Every other kind has no files. The build itself is the
  // `prerelease-files` dispatch, which names only the tag the start named: the commit is the one the run is at.
  if (runs('prerelease') || runs('prerelease-files')) {
    if (settings.kind === 'go-cli' && isObject(settings.build) && settings.build.cgo === true && !(typeof settings.build.image === 'string' && settings.build.image) && !environmentsOf(settings.build).length) {
      throw new RouteError('build.cgo is true but build.image names no build image: a prerelease of a Go CLI built with cgo is built in it, so set build.image in .github/shipyard.yml to the container image that cross-compiles the build (and build.runner, build.platform and build.siblings when it needs them)');
    }
    if (settings.kind === 'go-cli') {
      const make = isObject(settings.build) && typeof settings.build.make === 'string' ? settings.build.make : '';
      out['pre-build'] = 'go-cli';
      out['make-target'] = make;
      out.assets = SHIP_ARTIFACT;
    }
  }
  if (runs('prerelease')) {
    if (typeof args.commit !== 'string' || !SHA.test(args.commit)) throw new RouteError('args.commit is required for prerelease: the full 40-character commit, such as {"commit": "<sha>", "version": "1.5.0", "pre": "rc"}');
    if (typeof args.version !== 'string' || !VERSION.test(args.version)) throw new RouteError(`args.version is required for prerelease: the version still to come, X.Y.Z, not ${JSON.stringify(shown(args.version))}`);
    if (!PRE_KINDS.includes(args.pre)) throw new RouteError(`args.pre is required for prerelease: ${PRE_KINDS.join(', ')}, not ${JSON.stringify(shown(args.pre))}`);
    const branch = Object.hasOwn(args, 'branch') ? args.branch : settings.workBranch;
    if (typeof branch !== 'string' || !BRANCH.test(branch) || branch.includes('..')) throw new RouteError(`args.branch must be a branch name such as develop, not ${JSON.stringify(shown(branch))}`);
    out.commit = args.commit;
    out['pre-version'] = args.version;
    out['pre-kind'] = args.pre;
    out['pre-branch'] = branch;
  }
  if (runs('prerelease-files')) {
    if (typeof args.tag !== 'string' || !PRE_TAG.test(args.tag)) throw new RouteError(`args.tag is required for prerelease-files: the prerelease's tag, such as {"tag": "v1.5.0-rc.1"}, not ${JSON.stringify(shown(args.tag))}`);
    out['pre-tag'] = args.tag;
  }

  // A shipped dispatch: the `/shipped` comment's PR and ID, which `shipyard tag` reads again from the event and checks; asked here
  // so a dispatch without them fails the first job, and the files of a run the repo's own ship uploaded (both or neither).
  if (runs('shipped') && decision.action === 'shipped') {
    for (const name of ['pr', 'comment']) {
      if (!positive(args[name])) throw new RouteError(`args.${name} is required for shipped: ${name === 'pr' ? "the release PR's number" : "the /shipped comment's ID"}, a positive whole number such as {"pr": 12, "comment": 345}, not ${JSON.stringify(shown(args[name]))}`);
    }
    const hasRun = Object.hasOwn(args, 'assets-run-id');
    const hasAssets = Object.hasOwn(args, 'assets');
    if (hasRun !== hasAssets) throw new RouteError('args.assets and args.assets-run-id go together: the artifact\'s name and the number of the run of this repo that uploaded it');
    if (hasAssets) {
      if (typeof args.assets !== 'string' || !/^[^\u0000-\u001f\u007f]{1,100}$/.test(args.assets)) throw new RouteError('args.assets is the name of one artifact, on one line');
      if (!positive(args['assets-run-id'])) throw new RouteError(`args.assets-run-id must be a run id, a positive whole number, not ${JSON.stringify(shown(args['assets-run-id']))}`);
      out.assets = args.assets;
      out['shipped-assets-run-id'] = String(args['assets-run-id']);
    }
  }

  // An announce dispatch names the tag to announce; one that follows a push takes it from the tag job.
  if (runs('announce') && decision.action === 'announce') {
    if (typeof args.tag !== 'string' || !RELEASE_TAG.test(args.tag)) throw new RouteError(`args.tag is required for announce: the release tag, such as {"tag": "v1.5.0"}, not ${JSON.stringify(shown(args.tag))}`);
    out['announce-tag'] = args.tag;
  }

  // What a push that ships and tags takes from the config. With the ship hook the tag waits on the `ship-hook` job, which runs the
  // repo's own `ship.yml` and hands its files over at run time (task 4's router job), so no artifact is named here.
  if (runs('tag') && decision.event === 'push') {
    out['tag-signal'] = settings.kind === 'go-library' ? 'merge' : 'ship-job';
    if (SHIP_KINDS.includes(settings.kind)) out.assets = SHIP_ARTIFACT;
    const ownsShip = (decision.skipped || []).some((k) => k.flow === 'ship' && /^owned/.test(k.why));
    const OWN_SHIP = 'the tag is not made here: this repo owns its ship, so no result of it reaches this run, and a tag made without one could tag a release that failed to ship. Own tag (own: [tag]) and tag in the ship workflow, with tag.yml, once the ship passes.';
    if (runs('ship-hook')) {
      out['tag-signal'] = 'ship-job';
    } else if (HOOK_KINDS.includes(settings.kind)) {
      // A kind that deploys in its own files, with no ship hook here: nothing in this run reports its ship, so nothing is tagged.
      out['tag-signal'] = '';
      out['tag-note'] = ownsShip
        ? `${OWN_SHIP} Or add ${SHIP_HOOK_PATH} and drop ship from own: Shipyard then starts it after each release merge and tags once it passes.`
        : `the tag is not made here: nothing reports a ship of this repo, and a ${settings.kind} is never tagged at the merge alone, for a tag made without a ship could tag a release that never shipped. Add ${SHIP_HOOK_PATH}, which Shipyard starts after each release merge and tags once it passes, or own ship and tag (own: [ship, tag]) and tag in the repo's own workflow, with tag.yml, once its ship passes.`;
    } else if (out['tag-signal'] === 'ship-job' && ownsShip) {
      out['tag-signal'] = '';
      out['tag-note'] = OWN_SHIP;
    }
  }
  // A repo that owns its tag has the merge-back wait for it. When that tag comes only from the repo's `/shipped` flow, which merges
  // back itself, a push with no tag in the wait has nothing owed.
  if (runs('merge-back') && !runs('tag') && decision.event === 'push' && tagFromShipped === true) out['tag-from-shipped'] = 'true';
  // The formula is written after the tag this run makes, so it follows the same signal: none for a repo that owns its ship or its tag.
  if (out['tag-signal'] && settings.kind === 'go-cli' && isObject(settings.homebrew)) {
    Object.assign(out, homebrewInputs(settings.homebrew, { repo, goreleaser }));
  }
  if (runs('tag') && decision.event === 'push' && Array.isArray(settings.pageTargets)) {
    out['page-targets'] = settings.pageTargets.map((t) => `${t.repo}:${t.folder}`).join(',');
  }
  if (runs('after-ship')) {
    out['after-ship'] = TEST_SHIPPED;
    const wait = Object.hasOwn(settings, 'afterShipWaitMinutes') ? settings.afterShipWaitMinutes : DEFAULT_WAIT_MINUTES;
    if (!Number.isSafeInteger(wait) || wait < 1 || wait > MAX_WAIT_MINUTES) throw new RouteError(`afterShipWaitMinutes must be a whole number of minutes, 1 to ${MAX_WAIT_MINUTES}, not ${JSON.stringify(shown(wait))}`);
    out['after-ship-wait'] = String(wait);
    const held = decision.event === 'push' && settings.announceAfterShip === true;
    // A held release's job also waits up to 10 minutes for the report's run (lib/after-ship-command.js `--await-report`).
    out['after-ship-timeout'] = String(wait + AFTER_SHIP_SLACK_MINUTES + (held ? AWAIT_REPORT_MINUTES : 0));
    if (held) out['announce-held'] = 'true';
  }
  // The report of those workflows: a dispatch on the default branch, from the `after-ship` job, naming the tag and what each came to.
  if (runs('after-ship-report') && decision.action === 'after-ship-report') {
    if (typeof args.tag !== 'string' || !RELEASE_TAG.test(args.tag)) throw new RouteError(`args.tag is required for after-ship-report: the release tag, such as {"tag": "v1.5.0"}, not ${JSON.stringify(shown(args.tag))}`);
    let results;
    try {
      results = resultsOf(args.results);
    } catch (e) {
      throw new RouteError(`args.${e.message}`);
    }
    const wait = Object.hasOwn(args, 'wait') ? args.wait : DEFAULT_WAIT_MINUTES;
    if (!Number.isSafeInteger(wait) || wait < 1 || wait > MAX_WAIT_MINUTES) throw new RouteError(`args.wait must be the minutes the job waited, 1 to ${MAX_WAIT_MINUTES}, not ${JSON.stringify(shown(wait))}`);
    out['after-ship-tag'] = args.tag;
    out['after-ship-results'] = JSON.stringify(results);
    out['after-ship-wait'] = String(wait);
  }

  // A kind whose steps are central (a plugin) holds no key and no `release` environment: its record starts no gate in the repo, and
  // its release check reads no team. Every other kind's record starts the gate, and its check reads the team.
  const central = Array.isArray(settings.central);
  if ((runs('record') || runs('cut')) && !central) out['gate-workflow'] = GATE_WORKFLOW;
  if (runs('check') && !central) out['read-team'] = 'true';

  // The record's wait for the checks: the file's, which the record job and its prepared-again mode both take. None is empty, and
  // the record keeps its own default.
  if (Object.hasOwn(settings, 'checkWaitMinutes')) {
    const wait = settings.checkWaitMinutes;
    if (!Number.isSafeInteger(wait) || wait < 0) throw new RouteError(`checkWaitMinutes must be a whole number of minutes, not ${JSON.stringify(shown(wait))}`);
    out['check-wait-minutes'] = String(Math.min(wait, RECORD_MAX_WAIT_MINUTES));
    if (wait > RECORD_MAX_WAIT_MINUTES && (runs('record') || runs('cut'))) {
      out['check-wait-note'] = `checkWaitMinutes is ${wait}, and the record waits at most ${RECORD_MAX_WAIT_MINUTES} minutes for the checks, so it waits ${RECORD_MAX_WAIT_MINUTES}. Run the record again when a check finishes after that`;
    }
  }

  const build = isObject(settings.build) ? settings.build : {};
  const buildsGoCli = settings.kind === 'go-cli' && (runs('ship') || runs('prerelease') || runs('prerelease-files') || (runs('record') && Object.hasOwn(CANDIDATES, settings.kind)));
  if (buildsGoCli) {
    // A cgo build links in a cross-compiling image, and goreleaser on the bare runner would build it without one: say so before
    // any flow runs, naming the key, rather than ship something that did not link.
    const environments = environmentsOf(build);
    if (build.cgo === true && !(typeof build.image === 'string' && build.image) && !environments.length) {
      throw new RouteError('build.cgo is true but build.image names no build image: set build.image in .github/shipyard.yml to the container image that cross-compiles the build (and build.runner, build.platform and build.siblings when it needs them), or own ship and record (own: [ship, record]) and run them from the repo\'s own workflow');
    }
    out['build-image'] = typeof build.image === 'string' ? build.image : '';
    out.runner = typeof build.runner === 'string' && build.runner ? build.runner : DEFAULT_RUNNER;
    out.platform = typeof build.platform === 'string' ? build.platform : '';
    out.siblings = Array.isArray(build.siblings) ? build.siblings.join(',') : '';
    if (environments.length) {
      out['build-image'] = '';
      out.runner = DEFAULT_RUNNER;
      out.platform = '';
      out['build-environments'] = JSON.stringify(environments);
    }
    out['max-glibc'] = typeof build.glibc === 'string' ? build.glibc : '';
    out['max-glibcxx'] = typeof build.glibcxx === 'string' ? build.glibcxx : '';
  }
  if (runs('ship') && settings.kind === 'go-cli') {
    out['make-target'] = typeof build.make === 'string' ? build.make : '';
  }
  // Which ship job the push runs: each kind with a ship of Shipyard's own has a job of the router's, and only that one runs.
  if (runs('ship') && decision.event === 'push' && SHIP_KINDS.includes(settings.kind)) out['ship-kind'] = settings.kind;
  // The candidate test's end starts the record of the branch's release PR, unless the router records nothing for this repo: its own
  // record reads the test's status instead.
  if (runs('test-candidate')) {
    const own = new Set([...(settings.own || []), ...(Array.isArray(owned) ? owned : [])]);
    if (own.has('record') || !(settings.flows || []).includes('record')) out['test-no-record'] = 'true';
  }
  if (runs('record') && !Object.hasOwn(CANDIDATES, settings.kind) && testedHere(settings, owned, candidateTest)) {
    // The record reads the results of the repo's own candidate test's run (the route job's `test-run`), and judges it.
    out.candidate = TESTED;
  } else if (runs('record') && !Object.hasOwn(CANDIDATES, settings.kind)) {
    out['record-note'] = `the record is not run: Shipyard has no candidate build for a ${settings.kind}, so the record would have no results. Add the repo's own candidate test, .github/workflows/test-candidate.yml on its default branch, which the router runs and records from, or own record (own: [record]) and run it from the repo's own workflow.`;
  } else if (runs('record')) {
    out.candidate = CANDIDATES[settings.kind];
    if (settings.kind === 'go-cli') {
      out.binary = String(repo).split('/')[1] || '';
      out['make-target'] = typeof build.make === 'string' ? build.make : '';
      out['test-target'] = typeof build.test === 'string' ? build.test : '';
    } else if (settings.kind === 'npm-package' || settings.kind === 'terraform-provider') {
      // An npm package's candidate takes the head and the release's version, which the route step reads from the release PR's
      // branch (`candidate-version`): nothing of the config. A Terraform provider's takes the head alone: its snapshot carries no version.
    } else {
      // An empty consumer fails the candidate with a message that names `consumers` (go-library-candidate.yml).
      out.consumer = Array.isArray(settings.consumers) && typeof settings.consumers[0] === 'string' ? settings.consumers[0] : '';
    }
  }
  return out;
}

// `build.environments`, each with every field the workflows read and nothing else, or none. lib/config.js checks each value; a value
// that is not text here is left empty, so the workflow's own check names it rather than a field this never read.
function environmentsOf(build) {
  if (!isObject(build) || !Array.isArray(build.environments)) return [];
  const text = (v) => (typeof v === 'string' ? v : '');
  return build.environments.filter(isObject).map((e) => ({
    name: text(e.name),
    runner: text(e.runner) || DEFAULT_RUNNER,
    image: text(e.image),
    platform: text(e.platform),
    goreleaser: text(e.goreleaser),
  }));
}

module.exports = {
  routerInputs, ciWorkflowsOf, testedHere, NEEDS_PR, FIXED_FILES, CANDIDATES, TESTED, GATE_WORKFLOW,
};
