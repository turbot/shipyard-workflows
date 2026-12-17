'use strict';

// The facts of a release's range: for each PR from the newest release tag to a commit, its
// `Changelog:` line, its issue and its review, the read-first flags, the breaking signs of
// the repo's detector, which PRs only bump a dependency, and the CHANGELOG entries of each
// library of ours a PR bumps (lib/library-changelog.js). Written to facts.json, which
// the prep run reads and `lint-prep`, `changelog` and `cut` check against.
//
// The one place the facts are made. A fact is read from the PR as GitHub holds it now, never
// from the PR body's text alone: the body is data and is never run.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { changelogOf, visibleText } = require('./changelog-line');
const { prShipsNothing, internalTermsOf, notShippedOf } = require('./changelog-line-command');
const { GitHubError } = require('./github');
const {
  ReleaseError, parseTag, compareParts, resolveCommit, isAncestor, rangeCommits, prNumberOf, git, lineOf,
} = require('./release-git');
const { rangeStart } = require('./first-release');
const { hasContractAt, contractAtCommit, raisedNeeds, describeRaise, callerNeedFlagId } = require('./contract');
const { ensureNewestTag } = require('./newest-release-tag');
const { profileOf, couldItBreakOf } = require('./light');
const { YAML_FILE, RepoConfigError, LegacyConfigError } = require('./repo-config');
const { apiBlock } = require('./go-api');
const { evidence, levelVersions } = require('./next-number');
const { ownPrefixesOf } = require('./own-dependencies');
const { ownBumpsOf } = require('./library-changelog');
const { releaseApprovalOf, approvalRuleWords } = require('./drivers');
const { loadReaderConfigAt } = require('./reader-config');
const YAML = require('../vendor/yaml');
const { FLEET_APP_IDS } = require('./openers');
const { npmName } = require('./npm-package');
const { readNpm } = require('./npm-latest');

const FORMAT = 1;
const DETECTOR_TIMEOUT_MS = 120000;
const DETECTOR_MAX_BYTES = 1024 * 1024;
const SIGN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BOT_DEPENDENCY_AUTHORS = new Set(['dependabot[bot]', 'renovate[bot]']);
const BUMP_TITLE = /^(?:[a-z]+(?:\([^)]*\))?!?:\s*)?bump\s+\S.*\s+from\s+\S+\s+to\s+\S+/i;

// `Fixes #12`, `Closes #12`, `Resolves #12`, `Refs #12`: the same repo's issues the PR names.
function issuesOf(body) {
  const found = new Set();
  const text = visibleText(body);
  for (const m of text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\b:?\s+#(\d+)\b/gi)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

// Each reviewer's last say counts: a later approval clears an earlier request for changes,
// and a dismissed review counts for nothing. Comments and pending reviews decide nothing.
function reviewOf(reviews) {
  const last = new Map();
  for (const r of reviews) {
    const login = r && r.user && r.user.login;
    if (!login) continue;
    const state = String(r.state || '').toUpperCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') last.set(login, state);
    else if (state === 'DISMISSED') last.delete(login);
  }
  const approvedBy = [...last].filter(([, s]) => s === 'APPROVED').map(([l]) => l).sort();
  const changesRequestedBy = [...last].filter(([, s]) => s === 'CHANGES_REQUESTED').map(([l]) => l).sort();
  const state = changesRequestedBy.length ? 'changes-requested' : approvedBy.length ? 'approved' : 'none';
  return { state, approvedBy, changesRequestedBy };
}

function isDependencyOnly(pr) {
  const login = String((pr.user && pr.user.login) || '').toLowerCase();
  return BOT_DEPENDENCY_AUTHORS.has(login) || BUMP_TITLE.test(String(pr.title || '').trim());
}

// The marker the fleet writes in the body of its monthly dependencies chore issue (`<!-- fleet-issue:chore:dependencies:2026-12 -->`,
// once `agent-fleet-issue:` too).
const DEPENDENCY_CHORE_MARKER = /<!--\s*(?:agent-)?fleet-issue:chore:dependencies:[^\s>]*\s*-->/;

// The issues a PR body closes (`Closes #12`, `Fixes #12`, `Resolves #12`), not those it only refers to (`Refs #12`).
function closedIssuesOf(body) {
  const found = new Set();
  for (const m of visibleText(body).matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+#(\d+)\b/gi)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

/**
 * Whether `pr` is the fleet's dependencies chore PR: opened by one of the fleet's own Apps (by user ID, never by login or
 * title, which anyone can copy) and closing, by a closing keyword, an issue the fleet's App opened that carries the chore's
 * marker (a person's issue with the marker pasted in is not the chore, so the fleet's PR for it is a change; nor is a PR that
 * only refers to the chore's issue). Such a PR is a dependency bump like Dependabot's: its title is its own and matches no
 * bump title. The PR's body and the issue's are read as data and decide this one thing. An issue the token cannot read (403)
 * or that is gone (404, 410) is no chore's: the PR counts as a change, which starts a release rather than holds one back.
 * @param {object} github
 * @param {string} repo
 * @param {object} pr  as `getPull` answers
 * @returns {Promise<boolean>}
 */
async function isFleetDependencyChore(github, repo, pr) {
  const id = Number(pr && pr.user && pr.user.id);
  if (!FLEET_APP_IDS.includes(id)) return false;
  for (const n of closedIssuesOf(pr.body)) {
    let issue = null;
    try {
      issue = await github.getIssue(repo, n);
    } catch (e) {
      if (!(e instanceof GitHubError) || ![403, 404, 410].includes(e.status)) throw e;
    }
    const byFleet = FLEET_APP_IDS.includes(Number(issue && issue.user && issue.user.id));
    if (issue && !issue.pull_request && byFleet && DEPENDENCY_CHORE_MARKER.test(String(issue.body || ''))) return true;
  }
  return false;
}

// A merge-back brings a release branch into the work branch it was cut from: its head is a
// branch of this repo that releases (`main`, `main-<x.y>`) and its base is not one. It carries the
// release's own files back and no change of its own, so the facts name it and never count it.
// A fork's own `main` is no release branch of this repo: that PR is a change like any other.
function isMergeBack(pr, repo) {
  const head = pr.head || {};
  const headRepo = head.repo && String(head.repo.full_name).toLowerCase();
  return headRepo === repo.toLowerCase() && lineOf(head.ref) !== null && Boolean(pr.base && pr.base.ref) && lineOf(pr.base.ref) === null;
}

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

// A PR's `Changelog:` and `Update-Needs:` lines as the facts hold them: each the one line of its kind,
// trimmed, or null when it has none, more than one, or an empty one. The PR is read as `changelogOf` reads it:
// a Dependabot PR with no `Changelog:` line in its body has the line made from its title.
function changelogLinesOf(pr) {
  const lines = changelogOf(pr);
  const one = (list) => (list.length === 1 && list[0].trim() ? list[0].trim() : null);
  return { changelog: one(lines.changelog), updateNeeds: one(lines.updateNeeds) };
}

// The detector is a command the repo names in `.github/shipyard.yml`, as an argument list
// (no shell), run in the checkout of the commit being released. It prints a JSON list of
// `{ "id", "why" }`, one for each breaking sign. It gets no token and no secret in its environment, but it runs as the same user
// as the process that started it, so that is no boundary: cut.yml runs it in a job of its own whose token is read-only
// (`detectSigns` and the signs file, below), never in the job that holds the write token.
function detectorOf(config, path) {
  const d = config.breaking && config.breaking.detector;
  if (d === undefined) return null;
  if (!Array.isArray(d) || !d.length || d.some((a) => typeof a !== 'string' || !a)) {
    throw new ReleaseError(`${path}: breaking.detector must be a command as a list of strings, such as ["node", "scripts/breaking.js"]`);
  }
  return d;
}

// The detector's list, checked and trimmed: each `{ id, why }` with a kebab-case id named once. `who` names where the list came
// from in an error (the detector, or the signs file that carries its list from the job that ran it, below).
function signsOf(signs, who) {
  if (!Array.isArray(signs)) throw new ReleaseError(`${who} must print a JSON list`);
  const seen = new Set();
  const out = [];
  for (const [i, s] of signs.entries()) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !SIGN_ID.test(s.id) || typeof s.why !== 'string' || !s.why.trim()) {
      throw new ReleaseError(`${who}'s entry ${i + 1} must be { "id": "<kebab-case>", "why": "<text>" }`);
    }
    if (seen.has(s.id)) throw new ReleaseError(`${who} names "${s.id}" twice`);
    seen.add(s.id);
    out.push({ id: s.id, why: oneLine(s.why).slice(0, 500) });
  }
  return out;
}

function runDetector(argv, dir, { from, to, execFileImpl = execFile }) {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, SHIPYARD_FROM: from, SHIPYARD_TO: to };
    execFileImpl(argv[0], argv.slice(1), { cwd: dir, env, timeout: DETECTOR_TIMEOUT_MS, maxBuffer: DETECTOR_MAX_BYTES, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        const why = error.killed ? 'timed out' : error.code === 'ENOENT' ? 'was not found' : `exited with ${error.code}`;
        return reject(new ReleaseError(`the breaking-change detector ${why}`));
      }
      let signs;
      try {
        signs = JSON.parse(stdout);
      } catch {
        return reject(new ReleaseError('the breaking-change detector did not print valid JSON'));
      }
      try {
        resolve(signsOf(signs, 'the breaking-change detector'));
      } catch (e) {
        reject(e);
      }
    });
  });
}

// Runs the detector on what ships: the checkout itself, which must be at `toSha`, or for a patch (`shipSha` is the tip with the
// fixes picked on) a scratch worktree at `shipSha`, removed after.
async function detectAt({ detector, dir, fromTag, toSha, shipSha, execFileImpl }) {
  if (shipSha !== toSha) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-patch-'));
    try {
      git(dir, ['worktree', 'add', '--detach', '--quiet', tmp, shipSha]);
      return await runDetector(detector, tmp, { from: fromTag, to: shipSha, execFileImpl });
    } finally {
      git(dir, ['worktree', 'remove', '--force', tmp], { allowFail: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (git(dir, ['rev-parse', 'HEAD']).trim() !== toSha) {
    throw new ReleaseError(`the breaking-change detector runs in the checkout of the commit being released: check out ${toSha.slice(0, 7)} first`);
  }
  return runDetector(detector, dir, { from: fromTag, to: toSha, execFileImpl });
}

// The range's start and end: the newest release tag (checked against GitHub's newest, which the clone must hold) or `from`, or the
// repo's `firstRelease` while it has none, up to `to`. The facts and the detector's own job (`detectSigns`) read it the same way.
async function rangeOf({ dir, repo, to, from, tagPrefix, github, config, configPath, fetchTagImpl, note }) {
  let fromTag = from;
  let fromSha;
  let first = null;
  // The range starts at a release tag of the clone, so the clone must have GitHub's newest one, at
  // GitHub's commit, whichever way the start is named. Never a range that starts older than it.
  const checkClone = () => ensureNewestTag({ dir, repo, prefix: tagPrefix, github, ...(fetchTagImpl ? { fetchImpl: fetchTagImpl } : {}) });
  if (fromTag) {
    const named = parseTag(fromTag, tagPrefix);
    if (!named) throw new ReleaseError(`${fromTag} is not a release tag (${tagPrefix}X.Y.Z)`);
    const newest = await checkClone();
    if (newest && compareParts(named.parts, parseTag(newest, tagPrefix).parts) < 0) {
      throw new ReleaseError(`--from ${fromTag} starts the range before ${newest}, ${repo}'s newest release: start at ${newest}, or leave --from out`);
    }
    fromSha = resolveCommit(dir, `refs/tags/${fromTag}`);
  } else {
    await checkClone();
    const start = rangeStart(dir, tagPrefix, config, configPath);
    if (start.ignored) note(start.ignored);
    ({ from: fromTag, commit: fromSha, first } = start);
  }
  const toSha = resolveCommit(dir, to);
  if (!isAncestor(dir, fromSha, toSha)) {
    throw new ReleaseError(`${fromTag} is not in the history of ${toSha.slice(0, 7)}: the range has no start`);
  }
  return { fromTag, fromSha, first, toSha };
}

const treeOf = (dir, sha) => git(dir, ['rev-parse', `${sha}^{tree}`]).trim();

// The signs file: the detector's signs, made in a job of their own and read by the job that makes the facts (`--signs`), so the
// repo's detector never runs beside the cut's write token (cut.yml, the `detect` job). It names what the detector ran on: the
// range's start tag, the commit, a patch's fixes, and the tree that ships (a patch's picked tip is a new commit each time it is
// made, so its tree is what both jobs can name alike). The facts refuse a file for anything else.
const SIGNS_FORMAT = 1;

/**
 * Runs only the repo's detector, at the range the facts would read, and returns the signs file's content. No other fact is made,
 * and nothing but the repo's settings and its newest tag is read from GitHub.
 * @param {object} opts  as `buildFacts` takes them: `dir`, `repo`, `to`, `from`, `tagPrefix`, `github`, `config`, `configPath`,
 *                       `fixes`, and the stand-ins
 */
async function detectSigns({ dir, repo, to, from, tagPrefix = 'v', github, config, configPath = YAML_FILE, execFileImpl, fetchTagImpl, note = () => {}, fixes = [] }) {
  const detector = detectorOf(config, configPath);
  const { fromTag, toSha } = await rangeOf({ dir, repo, to, from, tagPrefix, github, config, configPath, fetchTagImpl, note });
  // lib/reship.js reads this file's reviewOf, so it is loaded here, not at the top.
  const { pickedTip } = require('./reship');
  const shipSha = fixes.length ? pickedTip(dir, toSha, fixes) : toSha;
  const signs = detector ? await detectAt({ detector, dir, fromTag, toSha, shipSha, execFileImpl }) : [];
  return {
    format: SIGNS_FORMAT, from: fromTag, to: toSha, fixes: [...fixes], tree: treeOf(dir, shipSha), detector: Boolean(detector), signs,
  };
}

// The signs a file carries, once it is shown to be for this range, this commit, these fixes and this tree, from a repo whose config
// has a detector exactly when the file says one ran. Anything else is refused: the file is the output of the repo's own code.
function signsFromFile(file, { detector, fromTag, toSha, fixes, tree }) {
  const who = 'the signs file';
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new ReleaseError(`${who} is not a JSON object`);
  if (file.format !== SIGNS_FORMAT) throw new ReleaseError(`${who} is format ${JSON.stringify(file.format)}, and this Shipyard reads format ${SIGNS_FORMAT}`);
  const mismatch = (what, theirs, ours) => new ReleaseError(`${who} is for ${what} ${JSON.stringify(theirs)}, and the facts read ${JSON.stringify(ours)}: make the signs again for this range`);
  if (file.from !== fromTag) throw mismatch('the range from', file.from, fromTag);
  if (file.to !== toSha) throw mismatch('the commit', file.to, toSha);
  if (!Array.isArray(file.fixes) || JSON.stringify(file.fixes) !== JSON.stringify(fixes)) throw mismatch('the fixes', file.fixes, fixes);
  if (file.tree !== tree) throw mismatch('the tree', file.tree, tree);
  if (file.detector !== Boolean(detector)) {
    throw new ReleaseError(`${who} says ${file.detector === true ? 'a detector ran' : 'no detector ran'}, and the repo's config at ${toSha.slice(0, 7)} ${detector ? 'names one' : 'names none'}`);
  }
  const signs = signsOf(file.signs, who);
  if (!detector && signs.length) throw new ReleaseError(`${who} names signs, and the repo has no detector`);
  return signs;
}

// The rule at the range's start. That file was written when `requesterMayApprove` was still a setting (#1141), which the loader now
// leaves out, so a file that sets only it is read here, from its own text, as it was then: `true` is `requester`, `false`
// `independent`. Without this a repo that moved to `releaseApproval: requester` inside the range would be flagged as changing from
// `independent`. Anything else goes through `releaseApprovalOf`.
function ruleAtStart(dir, fromSha, before) {
  if (before.file) {
    const text = git(dir, ['show', `${fromSha}:${before.file}`], { allowFail: true });
    let old;
    try {
      old = text ? YAML.parse(text, { version: '1.2' }) : null;
    } catch {
      old = null;
    }
    if (old && typeof old === 'object' && !Array.isArray(old) && Object.hasOwn(old, 'requesterMayApprove')) {
      // Where the file set both, `releaseApproval` was the one read then.
      const { requesterMayApprove, ...rest } = old;
      if (rest.releaseApproval !== undefined) return releaseApprovalOf(rest, before.file);
      if (typeof requesterMayApprove === 'boolean') return requesterMayApprove ? 'requester' : 'independent';
    }
  }
  return releaseApprovalOf(before.config, before.file || YAML_FILE);
}

// The rule that approves a repo's releases (`releaseApproval`, lib/drivers.js) at the range's start and at its end, or null when the
// range does not change it. The start is read from the previous release's commit, the end from the config the facts were made at; a
// config either side that cannot be read says nothing here (the release check refuses it on its own). A rule at the start that is
// refused (a value that is not one of the three) is read as `independent`, as the record reads one: the rule that approved that release.
// `now` is the rule later releases will use, but only once this release is on the base branch: it is the base's rule that judges them.
function approvalRuleChange({ dir, fromSha, config, configPath }) {
  // A config that is not valid says nothing here: the file's own error (RepoConfigError) or a setting that is not a rule (the
  // ReleaseError `releaseApprovalOf` throws). Any other failure (git could not read the commit, a bug) is never hidden. A rule at the
  // start that is refused reads as `independent`, and again only a ReleaseError is read so.
  let before;
  try {
    before = loadReaderConfigAt({ dir, rev: fromSha }, { warn: () => {} });
  } catch (e) {
    // A start that holds only the old settings file (the plugin SDK's v6.3.0 is one) reads as a repo with no settings: its
    // rule was the default, `independent`. The file itself is never read.
    if (e instanceof LegacyConfigError) before = { file: null, config: {}, warnings: [] };
    else if (e instanceof RepoConfigError) return null;
    else throw e;
  }
  let now;
  try {
    now = releaseApprovalOf(config, configPath);
  } catch (e) {
    if (e instanceof ReleaseError) return null;
    throw e;
  }
  let was;
  try {
    was = ruleAtStart(dir, fromSha, before);
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    was = 'independent';
  }
  return was === now ? null : { from: was, to: now };
}

// What an npm package's release page needs to name the version to go back to. Users install from npm, and the newest release
// tag may never have been published there (#1243). The package is the one package.json at the commit that ships names;
// `version` is the previous release's. `{ name, previousOnNpm, latest }` (`latest`, the registry's, is absent when it has none),
// or `{ unread }` with why the registry was not read (`name` too, when package.json gave one). A read that fails never stops the
// facts: the page then says so and keeps the tag.
async function npmFact({ dir, sha, version, fetchImpl }) {
  const text = git(dir, ['show', `${sha}:package.json`], { allowFail: true });
  if (text === null) return { unread: 'there is no package.json at the root' };
  let name;
  try {
    const pkg = JSON.parse(text.replace(/^\uFEFF/, ''));
    name = pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? pkg.name : undefined;
  } catch {
    return { unread: 'package.json does not parse as JSON' };
  }
  if (!npmName(name)) return { unread: 'package.json has no name npm takes for a package' };
  const read = await readNpm({ name, version, fetch: fetchImpl });
  if (read.unread !== undefined) return { name, unread: read.unread };
  return { name, previousOnNpm: read.previousOnNpm, ...(read.latest ? { latest: read.latest } : {}) };
}

/**
 * @param {object} opts
 * @param {string} opts.dir         the product repo's checkout
 * @param {string} opts.repo        `<owner>/<name>`
 * @param {string} opts.to          the commit to release (anything git names)
 * @param {string} [opts.from]      the release tag to start at; when left out, the newest release tag,
 *                                  or the repo's `firstRelease` while it has none (lib/first-release.js)
 * @param {string} [opts.tagPrefix] `v` unless the repo's tags start otherwise
 * @param {object} opts.github      lib/github.js client
 * @param {object} opts.config      the repo's `.github/shipyard.yml` at `to`, as
 *                                  lib/release-settings.js read it
 * @param {string} [opts.configPath]
 * @param {(line: string) => void} [opts.note] told one line when the repo's `firstRelease` is ignored
 * @param {(dir: string, tag: string) => void} [opts.fetchTagImpl] fetches a tag into the clone (a test's stand-in)
 * @param {Function} [opts.fetchImpl] `fetch`, which reads an npm package's short document (its dist-tags and versions) from the npm registry (a test's stand-in)
 * @param {string[]} [opts.fixes]   a patch: the merge commits, on `workBranch`, of the fix PRs the cut picks onto the
 *                                  production tag's branch. `to` is that branch's tip; the PRs are these fixes (and any
 *                                  PR the range holds), and the facts carry `patch`
 * @param {string} [opts.workBranch] with `fixes`: the work branch they merged into
 * @param {object} [opts.signs]     the signs file `detectSigns` made for this range: the breaking signs are read from it and the
 *                                  repo's detector is not run (cut.yml runs it in a job that holds no write token)
 */
async function buildFacts({ dir, repo, to, from, tagPrefix = 'v', github, config, configPath = YAML_FILE, execFileImpl, fetchTagImpl, fetchImpl, note = () => {}, fixes = [], workBranch = null, signs }) {
  const patch = fixes.length > 0;
  if (patch && !workBranch) throw new ReleaseError('a patch names the work branch its fixes merged into (--work-branch)');
  const internalTerms = internalTermsOf(config, configPath);
  const notShipped = notShippedOf(config, configPath);
  const detector = detectorOf(config, configPath);
  // The product's display name, which heads the release PR's page: `product` in the repo's `.github/shipyard.yml`.
  if (config && config.product !== undefined && (typeof config.product !== 'string' || !config.product.trim() || /[\r\n]/.test(config.product))) {
    throw new ReleaseError(`${configPath}: product must be the product's name, on one line`);
  }
  const product = config && typeof config.product === 'string' ? config.product.trim() : null;
  // Whom the release is for, which the page's What changes heading names, and whether the repo asks for a second
  // approver of each change: both beside `product`.
  if (config && config.audience !== undefined && !['visitors', 'customers', 'repos'].includes(config.audience)) {
    throw new ReleaseError(`${configPath}: audience must be visitors, customers or repos`);
  }
  if (config && config.askSecondApprover !== undefined && typeof config.askSecondApprover !== 'boolean') {
    throw new ReleaseError(`${configPath}: askSecondApprover must be true or false`);
  }
  const audience = config && config.audience !== undefined ? config.audience : null;
  const askSecondApprover = Boolean(config && config.askSecondApprover === true);
  // What the repo is (`kind` of `.github/shipyard.yml`), and whether its config names a changelog page (`announce.page`, as `parseAnnounce` reads it).
  const kind = configPath === YAML_FILE && config && typeof config.kind === 'string' ? config.kind : null;
  const changelogPage = Boolean(config && config.announce && typeof config.announce === 'object' && config.announce.page && typeof config.announce.page === 'object');
  // A light release (lib/light.js): the page lists the PRs and says one fixed line about what could break.
  const profile = profileOf(config, configPath);
  const couldItBreak = profile === 'light' ? couldItBreakOf(config, configPath) : null;

  const {
    fromTag, fromSha, first, toSha,
  } = await rangeOf({ dir, repo, to, from, tagPrefix, github, config, configPath, fetchTagImpl, note });

  const visibility = await github.repoVisibility(...repo.split('/'));
  if (visibility === 'not-found') throw new ReleaseError(`cannot see ${repo} with this token`);

  if (patch && first) throw new ReleaseError('a patch is cut from the production tag, and this repo has no release tag yet');
  const commits = rangeCommits(dir, fromSha, toSha);
  // A patch's change is its fixes: the range from the production tag to the tip of its branch often holds nothing.
  if (!commits.length && !patch) throw new ReleaseError(`nothing to release: ${fromTag} is already ${toSha.slice(0, 7)} or ahead of it`);

  // lib/reship.js reads this file's reviewOf, so it is loaded here, not at the top.
  const { pickedOrigins, pickedTip } = require('./reship');
  // A commit the newest release already shipped as a pick (a patch's or a re-ship's fix) is in the range again once the
  // release merges back: it shipped, so it is left out, and named in `shippedAsPicks`.
  const shippedPicks = pickedOrigins(dir, fromSha);
  const shippedAsPicks = [];
  const numbers = new Set();
  const unattributed = [];
  const asCommit = (c, why) => ({ sha: c.sha, subject: oneLine(c.subject).slice(0, 200), why });
  const candidates = [];
  for (const c of commits) {
    const n = prNumberOf(c.subject);
    if (shippedPicks.has(c.sha)) {
      shippedAsPicks.push({ commit: c.sha, pr: n, pick: shippedPicks.get(c.sha) });
      continue;
    }
    if (n === null) {
      // A merge commit that carries no PR (a back-merge of main) holds no change of its own.
      if (c.parents <= 1) unattributed.push(asCommit(c, 'no pull request number in its subject'));
    } else {
      candidates.push({ n, commit: c });
      numbers.add(n);
    }
  }

  // A patch's fixes: each the merge commit of a merged PR of this repo, not already in the tip it is picked onto. The
  // cut checks the rest (on the work branch, applies cleanly, no workflow file) before it writes anything.
  const fixList = [];
  for (const sha of fixes) {
    if (git(dir, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true }) === null) throw new ReleaseError(`the fix ${sha} is not a commit in this checkout: fixes are commits of ${workBranch}`);
    if (isAncestor(dir, sha, toSha)) throw new ReleaseError(`the fix ${sha} is already in ${toSha.slice(0, 7)}: there is nothing to pick`);
    if (shippedPicks.has(sha)) throw new ReleaseError(`the fix ${sha} already shipped in ${fromTag}, picked as ${shippedPicks.get(sha).slice(0, 7)}: there is nothing to pick`);
    const pulls = (await github.listPullsOfCommit(repo, sha)).filter((p) => p && p.merged_at && p.merge_commit_sha === sha);
    if (pulls.length !== 1) throw new ReleaseError(`the fix ${sha} is not the merge commit of a merged pull request of ${repo}: a fix is a commit that came by a reviewed PR`);
    const n = pulls[0].number;
    if (isMergeBack(pulls[0], repo)) throw new ReleaseError(`the fix ${sha} is #${n}, a merge-back of a release branch, which holds no fix`);
    if (numbers.has(n) || fixList.some((f) => f.pr === n)) throw new ReleaseError(`the fix ${sha} is #${n}, which the patch already holds`);
    fixList.push({ commit: sha, pr: n });
    candidates.push({ n, commit: { sha } });
    numbers.add(n);
  }

  const prs = [];
  const mergeBacks = [];
  // A bump of our own library (`ownDependencies` in the config, else the owner's prefixes): the PR carries the library's
  // CHANGELOG entries the bump brings in, so the prep judges whether it reaches this product's users.
  const ownPrefixes = ownPrefixesOf(repo, config);
  const libraryCache = new Map();
  for (const n of [...numbers].sort((a, b) => a - b)) {
    let pr;
    try {
      pr = await github.getPull(repo, n);
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      pr = null;
    }
    if (!pr || !pr.merged_at) {
      for (const c of candidates.filter((x) => x.n === n)) unattributed.push(asCommit(c.commit, `#${n} is not a merged pull request`));
      continue;
    }
    if (isMergeBack(pr, repo)) {
      mergeBacks.push({
        number: n,
        title: oneLine(pr.title),
        url: `https://github.com/${repo}/pull/${n}`,
        mergedAt: pr.merged_at,
        commit: candidates.find((x) => x.n === n).commit.sha,
        from: pr.head.ref,
        into: pr.base.ref,
      });
      continue;
    }
    const files = await prShipsNothing(github, repo, n, notShipped);
    const { changelog, updateNeeds } = changelogLinesOf(pr);
    const commit = candidates.find((x) => x.n === n).commit.sha;
    const ownBumps = await ownBumpsOf({
      dir, productPrivate: visibility === 'private', commit, prefixes: ownPrefixes, github, cache: libraryCache,
    });
    prs.push({
      number: n,
      title: oneLine(pr.title),
      url: `https://github.com/${repo}/pull/${n}`,
      author: (pr.user && pr.user.login) || null,
      mergedAt: pr.merged_at,
      commit,
      changelog,
      updateNeeds,
      issues: issuesOf(pr.body),
      review: reviewOf(await github.listPullReviews(repo, n)),
      shipsNothing: Boolean(files.shipsNothing),
      dependencyOnly: isDependencyOnly(pr) || await isFleetDependencyChore(github, repo, pr),
      ...(ownBumps.length ? { ownBumps } : {}),
    });
  }

  // What a patch ships is the tip with its fixes picked on, in order: the breaking signs and what callers must give are
  // read there, so a fix is judged by them as it would be in a release of the work branch. A fix that does not apply
  // stops the facts, naming it.
  const shipSha = fixList.length ? pickedTip(dir, toSha, fixList.map((f) => f.commit)) : toSha;
  // With `signs` (the signs file, made by `detectSigns` in a job of its own) the detector is not run here: its signs are read from
  // the file once it is shown to be for this range. Without it the detector runs in a checkout of what ships.
  let breaking = [];
  if (signs !== undefined) {
    breaking = signsFromFile(signs, {
      detector, fromTag, toSha, fixes: fixList.map((f) => f.commit), tree: treeOf(dir, shipSha),
    });
  } else if (detector) {
    breaking = await detectAt({ detector, dir, fromTag, toSha, shipSha, execFileImpl });
  }

  // A repo that publishes workflows with a contract (`workflows/contract.json`) lists what a caller must give now
  // and did not at the range's start. Never for a first release: its range starts at an old tag, not a published one.
  const callerNeeds = !first && hasContractAt(dir, shipSha) ? raisedNeeds(contractAtCommit(dir, fromSha), contractAtCommit(dir, shipSha)) : null;

  // A Go library's exported API, at the previous release and at what ships (lib/go-api.js): the level it sets is a
  // floor. Only for a repo whose `.github/shipyard.yml` says `kind: go-library`, and never for a first release.
  const api = !first && configPath === YAML_FILE && config && config.kind === 'go-library' ? await apiBlock({ dir, fromSha, shipSha, execFileImpl }) : null;

  // The number a cut makes at each level (lib/next-number.js): a prep is told it, so a release notes' title names the
  // version the cut will make, not one a closed or failed cut already used. Not for a first release (its number is set by
  // the repo) or a light release (it has no prep).
  const fromName = first ? null : parseTag(fromTag, tagPrefix);
  const versions = fromName && profile !== 'light'
    ? await levelVersions({ from: fromName.parts, tagPrefix, look: evidence({ dir, github, repo }) })
    : {};

  // An npm package's page names the version to go back to, which is what npm holds, not the newest tag. Never for a first release:
  // it has no earlier version (`fromName`, the previous release's version, is null then).
  const npm = fromName && kind === 'npm-package' && profile !== 'light' ? await npmFact({ dir, sha: shipSha, version: fromName.parts.join('.'), fetchImpl }) : null;

  // A release whose range changes the rule that approves releases: said on its page, since the release itself is approved under the old one.
  const approvalRule = approvalRuleChange({ dir, fromSha, config, configPath });

  const flags = [];
  const flag = (id, why) => flags.push({ id, why });
  if (approvalRule) {
    flag('approval-rule-changed', `The range changes who must approve releases of this repo, from ${approvalRule.from} to ${approvalRule.to} (releaseApproval in the config). The release is judged by the rule on its release branch, which the page says; it is the old rule unless the change already reached that branch. ${approvalRuleWords(approvalRule.to)}. Say so in the answer.`);
  }
  for (const s of breaking) flag(`breaking-${s.id}`, `The repo's detector reports a breaking sign: ${s.why}`);
  for (const p of prs) {
    if (p.dependencyOnly) flag(`dependency-bump-${p.number}`, `PR #${p.number} only bumps a dependency`);
    if (p.updateNeeds) flag(`update-needs-${p.number}`, `PR #${p.number} says people must act when they update`);
    if (!p.changelog && !p.shipsNothing) flag(`no-changelog-line-${p.number}`, `PR #${p.number} ships something and has no single valid Changelog line: it needs one on the PR and the facts made again, and answering this flag does not clear it`);
    if (p.review.state === 'changes-requested') flag(`changes-requested-${p.number}`, `PR #${p.number} merged with a review still asking for changes`);
  }
  // A raised caller need is answerable: below a major the prep must name every caller checked and say each grants it.
  for (const r of callerNeeds || []) {
    flag(callerNeedFlagId(r), `A published workflow now asks more of its callers (${describeRaise(r)}). Below a major, answer it with every caller checked (an org code search for the workflow at the floating tag) and that each grants it; a major needs no answer`);
  }
  for (const u of unattributed) flag(`commit-without-pr-${u.sha.slice(0, 7)}`, `Commit ${u.sha.slice(0, 7)} is in the range and ${u.why}`);

  return {
    format: FORMAT,
    repo: { name: repo, private: visibility === 'private' },
    ...(product ? { product } : {}),
    ...(audience ? { audience } : {}),
    ...(askSecondApprover ? { askSecondApprover } : {}),
    // The `infrastructure-refused` rule of lib/lint-prep.js reads these two: the repo's kind and that it has a changelog page.
    ...(kind ? { kind } : {}),
    ...(changelogPage ? { changelogPage } : {}),
    ...(profile ? { profile } : {}),
    ...(couldItBreak ? { couldItBreak } : {}),
    tagPrefix,
    range: { from: fromTag, fromCommit: fromSha, to: toSha },
    // A first release: the range starts at the repo's `firstRelease`, and the version is set by it.
    ...(first ? { firstRelease: { from: first.from, version: first.version } } : {}),
    // The version a cut would make at each level, by its own rule for a used number; a level a cut would refuse has none.
    ...(Object.keys(versions).length ? { versions } : {}),
    ...(patch ? { patch: { workBranch, fixes: fixList } } : {}),
    prs,
    mergeBacks,
    ...(shippedAsPicks.length ? { shippedAsPicks } : {}),
    unattributed,
    breaking,
    ...(callerNeeds ? { callerNeeds } : {}),
    ...(approvalRule ? { approvalRule } : {}),
    ...(api ? { api } : {}),
    ...(npm ? { npm } : {}),
    flags,
    internalTerms,
  };
}

module.exports = {
  FORMAT, SIGNS_FORMAT, buildFacts, approvalRuleChange, ruleAtStart, detectSigns, issuesOf, reviewOf, isDependencyOnly, isFleetDependencyChore, isMergeBack, changelogLinesOf,
};
