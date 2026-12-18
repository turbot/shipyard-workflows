'use strict';

// The release check: fourteen rules a release PR into `main` or `main-*` must meet before it can
// merge. `gather` reads the candidate from git and GitHub once; each rule is then a plain
// function of what was read, so a rule never calls the network and every answer comes from
// the same reading. `release-check-command.js` runs it on a PR event and writes the status.
//
// Nothing here runs code from the candidate: git is asked for commits, trees and blobs, and
// the PR's own text is data.

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const YAML = require('../vendor/yaml');
const { GitHubError } = require('./github');
const { extractLines, visibleText } = require('./changelog-line');
const { issuesOf } = require('./facts');
const { cherryPickOrigin } = require('./reship');
const {
  isFleet, lastReviews, releaseCheckWaits, releaseCheckAnswer, RELEASE_CHECK_STATUS,
} = require('./record');
const { approverCheck } = require('./approver-team');
const {
  driversOf, barredOf, writersOfPull, releaseApprovalOf, NOBODY,
} = require('./drivers');
const {
  commitWriters, writtenBy, joinedAt, beforeJoining,
} = require('./commit-writers');
const { evidencePathOf } = require('./record-command');
const {
  ReleaseError, Refusal, git, parseTag, formatVersion, compareParts, isAncestor, rangeCommits, prNumberOf, lineOf,
} = require('./release-git');
const { firstReleaseOf, firstReleaseCommit } = require('./first-release');
const { lightProblem } = require('./light');
const { readReleaseInputs, commitsFromGit } = require('./release-data');
const { hasNoteItems } = require('./changelog');
const { gatedCount } = require('./release-gated');
const { reviewRequiredOn, whoCanChange } = require('./branch-review');
const { apiLevel, apiProblems } = require('./go-api');
const { evidence, checkNumber, describeSkipped } = require('./next-number');
const { RepoConfigError, YAML_FILE } = require('./repo-config');
const { loadReaderConfigAt, settingsOf, trustValue } = require('./reader-config');
const { isOpener, openerNames, openersFor } = require('./openers');
const { ownPrefixesOf, isOwnDependency } = require('./own-dependencies');
const {
  shipHookApplies, ownedByWorkflows, SHIP_HOOK_PATH,
} = require('./route');
const { workflowFiles, everyWorkflowFile } = require('./workflow-texts');
const { repositoryOf, npmName } = require('./npm-package');
const { parseYaml } = require('./contract');

const stderr = (line) => process.stderr.write(`${line}\n`);
const LEVELS = new Set(['major', 'minor', 'patch']);
// A reviewer has standing in the repo with write access or more. GitHub's `permission` field reads `maintain` as `write`.
// (tag.js has the same set, but it requires this file, so it is not required here.)
const WRITE_ACCESS = new Set(['admin', 'write']);
const CONCURRENCY = 8;

// The fourteen rules, in the handbook's order. The id is what a log line and the summary show.
const CHECKS = [
  ['automation-branch', 'The head is a release/ branch that automation cut'],
  ['version', 'The version is the newest tag plus the approved level, past any used number (a first release\'s is set), the same everywhere'],
  ['tested-build', 'The tested build is the candidate, apart from the notes and evidence'],
  ['after-the-cut', 'After the cut, commits with no PR touch only the notes and this version\'s CHANGELOG section'],
  ['contains-base', 'The candidate contains the newest commit of its release branch'],
  ['older-lines', 'The candidate contains the newest release of every older supported line of its major'],
  ['own-dependencies', 'Every direct dependency on our own products is a released version'],
  ['siblings', 'The state of the other PRs in its pair, train or wave'],
  ['independent-approval', 'Every change has an approval from a person who did not drive it'],
  ['notes-when-needed', 'A breaking, major or Update-Needs candidate has release notes'],
  ['api-level', 'A Go library\'s level is at least what its exported API says, and a major has its new module path'],
  ['ship-hook-trigger', 'A repo whose ship.yml Shipyard starts has a ship.yml that does not also run on a push to its base, can be started by hand and uses every action by a full commit SHA'],
  ['npm-package', 'An npm package\'s package.json has a name, is not private, and names this repo as its repository'],
  ['tag-push-workflows', 'A Terraform provider has no workflow of its own that runs on a new tag or names its release environment'],
];

// ---------------------------------------------------------------------------
// Small helpers

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Each approver's standing in the repo: a map of lower-case login to `{ write }` (whether their permission is write or
// more) or `{ error }` (the lookup failed, so their standing is not known and their approval never counts). One lookup
// for each login, however many reviews it made.
async function standingOf({ github, repo, fleet, reviewLists }) {
  const logins = new Map();
  for (const reviews of reviewLists) {
    for (const x of lastReviews(reviews).values()) {
      if (x.state === 'APPROVED' && !isFleet(x.user, fleet)) logins.set(x.login.toLowerCase(), x.login);
    }
  }
  const standing = new Map();
  await mapLimit([...logins], CONCURRENCY, async ([key, login]) => {
    try {
      standing.set(key, { write: WRITE_ACCESS.has(await github.collaboratorPermission(repo, login)) });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      standing.set(key, { error: oneLine(e.message, 120) });
    }
  });
  return standing;
}

const show = (dir, commit, file) => git(dir, ['show', `${commit}:${file}`], { allowFail: true });
const commitOf = (dir, ref) => {
  const out = git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return out && /^[0-9a-f]{40}$/.test(out.trim()) ? out.trim() : null;
};
const changedFiles = (dir, from, to) => git(dir, ['diff', '--name-only', '--no-renames', '-z', from, to]).split('\0').filter(Boolean);
const under = (file, folder) => file === folder || file.startsWith(`${folder.replace(/\/+$/, '')}/`);
// A merge with no PR that takes in the release branch: the files it changes that do not read as the
// base's side has them, where the base's side changed them since the merge-base. Null when a merged-in
// parent is not in the base, so it is not such a merge at all. A merge of an old base commit brings
// nothing (its side changed nothing), so a file it deletes or rolls back is the merge's own change.
function filesNotFromBase(dir, sha, base) {
  const [, first, ...extra] = git(dir, ['rev-list', '--parents', '-n', '1', sha]).trim().split(' ');
  if (!first || !extra.length || !extra.every((p2) => isAncestor(dir, p2, base))) return null;
  const sides = extra.map((p2) => ({ p2, mb: (git(dir, ['merge-base', first, p2], { allowFail: true }) || '').trim() }));
  return changedFiles(dir, first, sha).filter((f) => {
    const now = show(dir, sha, f);
    return !sides.some(({ p2, mb }) => mb && now === show(dir, p2, f) && show(dir, p2, f) !== show(dir, mb, f));
  });
}

const oneLine = (s, max = 200) => String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const inLine = (parts, line) => (line.major === null || parts[0] === line.major) && (line.minor === null || parts[1] === line.minor);

function releaseTags(dir, prefix) {
  return git(dir, ['tag', '--list']).split('\n').map((t) => t.trim()).filter(Boolean)
    .map((t) => parseTag(t, prefix)).filter(Boolean)
    .sort((a, b) => compareParts(a.parts, b.parts));
}

// A CHANGELOG with one version's section (its heading up to the next `## ` heading) taken out,
// so two copies can be compared everywhere but that section.
function withoutSection(text, version) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const heading = new RegExp(`^## \\[?v?${version.replace(/\./g, '\\.')}\\]?(?:\\s|$)`);
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (heading.test(line)) inside = true;
    else if (/^## /.test(line)) inside = false;
    if (!inside) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const hasSection = (text, version) => new RegExp(`^## \\[?v?${version.replace(/\./g, '\\.')}\\]?(?:\\s|$)`, 'm').test(String(text || ''));

// `/level <major|minor|patch> [product]` on the first line that holds anything.
function parseLevelComment(body) {
  const first = String(body || '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const m = /^\/level\s+(\S+)(?:\s+(\S+))?$/i.exec(first);
  if (!m) return null;
  const level = m[1].toLowerCase();
  return LEVELS.has(level) ? { level, product: m[2] || null } : { level: null, product: m[2] || null };
}

// The cut commit's trailers: `Release-Level: minor`, `Release-Breaking: id, id`.
function trailersOf(message) {
  const out = {};
  for (const line of String(message || '').split('\n')) {
    const m = /^(Release-Level|Release-Breaking):\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// ---------------------------------------------------------------------------
// The version files a repo names in its config (`.github/shipyard.yml`):
// `{ "path": "package.json", "json": "version" }` reads a field, `{ "path": "VERSION", "regex": "^(.+)$" }` the first
// group of a match. `file` is the config file's name, for the message.

function versionFilesOf(config, file = YAML_FILE) {
  const list = config.versionFiles;
  if (list === undefined) return [];
  const bad = () => new ReleaseError(`${file}: versionFiles must be a list of { "path", "json" } or { "path", "regex" }`);
  if (!Array.isArray(list)) throw bad();
  return list.map((v) => {
    if (!v || typeof v !== 'object' || typeof v.path !== 'string' || !v.path.trim() || v.path.split('/').includes('..') || v.path.startsWith('/')) throw bad();
    if ((typeof v.json === 'string') === (typeof v.regex === 'string')) throw bad();
    if (typeof v.regex === 'string') {
      try {
        new RegExp(v.regex, 'm'); // eslint-disable-line no-new
      } catch {
        throw bad();
      }
    }
    return v;
  });
}

function readVersionFile(text, spec) {
  if (text === null) return { found: false, why: 'is not in the candidate' };
  if (spec.json) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return { found: false, why: 'is not valid JSON' };
    }
    for (const key of spec.json.split('.')) value = value && typeof value === 'object' ? value[key] : undefined;
    return typeof value === 'string' ? { found: true, value: value.trim() } : { found: false, why: `has no string at ${spec.json}` };
  }
  const m = new RegExp(spec.regex, 'm').exec(text);
  return m && m[1] !== undefined ? { found: true, value: m[1].trim() } : { found: false, why: 'does not match its pattern' };
}

// ---------------------------------------------------------------------------
// Dependencies on our own products (rule 7)

const RELEASED_GO = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(\+incompatible)?$/;
const RELEASED_NPM = /^[\^~=]?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function goModDeps(text) {
  const deps = [];
  let block = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    // `// indirect` marks a requirement the module does not import itself: a released dependency pins it.
    const indirect = /\/\/\s*indirect\b/.test(raw);
    if (block) {
      if (line === ')') {
        block = null;
        continue;
      }
      deps.push({ kind: block, text: line, indirect });
      continue;
    }
    const open = /^(require|replace)\s*\($/.exec(line);
    if (open) {
      block = open[1];
      continue;
    }
    const one = /^(require|replace)\s+(.+)$/.exec(line);
    if (one) deps.push({ kind: one[1], text: one[2], indirect });
  }
  const out = [];
  for (const d of deps) {
    if (d.kind === 'require') {
      const [name, version] = d.text.split(/\s+/);
      out.push({ name, version: version || '', released: RELEASED_GO.test(version || ''), indirect: d.indirect });
    } else {
      // `old [v] => new [v]`: a local path, or a module at a version that is not a release, is not released.
      const [, right = ''] = d.text.split('=>').map((s) => s.trim());
      const [left] = d.text.split('=>').map((s) => s.trim().split(/\s+/)[0]);
      const [target, version] = right.split(/\s+/);
      out.push({ name: left, version: `=> ${right}`, released: Boolean(version) && RELEASED_GO.test(version), replaceTarget: target, indirect: false });
    }
  }
  return out;
}

function packageJsonDeps(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const out = [];
  // devDependencies never ship, so only what a user's install pulls in counts.
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = json && typeof json[field] === 'object' && json[field] ? json[field] : {};
    for (const [name, spec] of Object.entries(deps)) {
      const s = String(spec).trim();
      const alias = /^npm:(@?[^@]+)@(.+)$/.exec(s);
      out.push({ name: alias ? alias[1] : name, alsoNamed: name, version: s, released: RELEASED_NPM.test(alias ? alias[2] : s) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the candidate

// What rule 12 reads: the head's config (resolved) and the head's workflows, which the merge puts on the branch and which the router
// reads after it (decision 10 of #961). Never the base's, which the rest of the check reads for its trust values. A head config that
// does not resolve is kept as `error`, never thrown: the rule fails naming it.
async function readShipHook({
  dir, repo, rev, baseSettings, area, defaultBranch, github,
}) {
  const out = {
    settings: null, owned: [], ship: null, error: null,
  };
  try {
    const files = workflowFiles(dir, rev);
    out.owned = ownedByWorkflows(files.map((f) => f.text));
    const ship = files.find((f) => f.file === SHIP_HOOK_PATH);
    out.ship = ship ? ship.text : null;
    // Nothing to decide for a head with no ship.yml: its config is not read.
    if (out.ship === null) return out;
    const loaded = loadReaderConfigAt({ dir, rev }, { warn: () => {} });
    // The base's settings were resolved with this area and default branch, so GitHub is asked nothing more when the base was on shipyard.yml.
    out.settings = await settingsOf(loaded, {
      repo,
      area: baseSettings ? baseSettings.area : area,
      defaultBranch: baseSettings ? baseSettings.workBranch : defaultBranch,
      github,
      warn: () => {},
    });
  } catch (e) {
    if (!(e instanceof ReleaseError) && !(e instanceof RepoConfigError)) throw e;
    out.error = e.message;
  }
  return out;
}

// The kind whose release, and whose signing key, rule 14 guards.
const PROVIDER_KIND = 'terraform-provider';
// The newest tag of the checkout (by its date) whose commit's `.github/shipyard.yml` says `kind: terraform-provider`, as
// `{ tag }`, or `{ tag: null }` for none, or `{ error }` when git could not answer. A provider's signing key is put in its
// `release` environment and nothing takes it out when the kind changes, and the release check cannot read the environment's
// secret names (the release App's token has no Environments permission), so a tag the repo released as a provider is what says
// the key may still be there (#1249). Every tag counts, whatever its prefix: the environment is the repo's, not a product's. One
// `git grep` over the tags finds the configs that name the kind at all (with no colour, whatever the machine's git config says, so
// each line is the bare `<ref>:<path>`), and each is then parsed, so a word in a comment is not a kind.
function providerTagOf(dir) {
  const listed = spawnSync('git', ['for-each-ref', '--sort=-creatordate', '--format=%(refname)%09%(objecttype)%09%(*objecttype)', 'refs/tags'], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (listed.status !== 0) return { error: `git for-each-ref failed: ${oneLine(listed.stderr || (listed.error && listed.error.message) || '', 200)}` };
  // A tag of a tree or a blob holds no config; an annotated tag is read through to its commit.
  const refs = listed.stdout.split('\n').map((l) => l.split('\t')).filter(([ref, type, peeled]) => ref && (peeled || type) === 'commit').map(([ref]) => ref);
  const named = new Set();
  for (let i = 0; i < refs.length; i += 500) {
    const grep = spawnSync('git', ['-c', 'core.quotepath=off', 'grep', '--no-color', '-l', '-F', '-e', PROVIDER_KIND, ...refs.slice(i, i + 500), '--', YAML_FILE], {
      cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // git grep answers 1 when nothing matched.
    if (grep.status !== 0 && grep.status !== 1) return { error: `git grep failed: ${oneLine(grep.stderr || (grep.error && grep.error.message) || '', 200)}` };
    for (const line of grep.stdout.split('\n')) if (line) named.add(line.slice(0, line.indexOf(':')));
  }
  for (const ref of refs.filter((r) => named.has(r))) {
    const text = show(dir, ref, YAML_FILE);
    if (text === null) continue;
    let kind;
    try {
      kind = parseYaml(text, YAML_FILE).get('kind');
    } catch {
      // A config that does not parse: its top-level `kind:` line, as a person reads it.
      kind = /^kind:[ \t]*(["']?)terraform-provider\1[ \t]*(?:#.*)?$/m.test(text) ? PROVIDER_KIND : null;
    }
    if (kind === PROVIDER_KIND) return { tag: ref.replace(/^refs\/tags\//, '') };
  }
  return { tag: null };
}

// What rules 13 and 14 read: the head's config (resolved), as the router reads it after the merge; for an `npm-package`, the head's
// root package.json; and for a `terraform-provider` head or release branch (`baseSettings`, kept as `baseKind`), every workflow file
// of the head, each it cannot read named with its error, so a head that changes the kind away from a provider is still read (#1241).
// When neither is a provider, the newest tag the repo released as one (`providerTag`, or `providerTagError` when git could not
// say), and with one, every workflow file too: a release that changed the kind away, then a later one, is still read (#1249).
// Rule 12 reads the head's config only for a head with a ship.yml, so this reads it on its own. A head config that does
// not resolve is kept as `error`, never thrown.
async function readHead({
  dir, repo, rev, baseSettings, area, defaultBranch, github,
}) {
  const out = {
    kind: null, baseKind: baseSettings ? baseSettings.kind : null, error: null, pkg: null, workflows: null, providerTag: null, providerTagError: null,
  };
  try {
    const loaded = loadReaderConfigAt({ dir, rev }, { warn: () => {} });
    const settings = await settingsOf(loaded, {
      repo,
      area: baseSettings ? baseSettings.area : area,
      defaultBranch: baseSettings ? baseSettings.workBranch : defaultBranch,
      github,
      warn: () => {},
    });
    out.kind = settings ? settings.kind : null;
  } catch (e) {
    if (!(e instanceof ReleaseError) && !(e instanceof RepoConfigError)) throw e;
    out.error = e.message;
  }
  if (out.kind === 'npm-package') out.pkg = show(dir, rev, 'package.json');
  if (out.kind !== PROVIDER_KIND && out.baseKind !== PROVIDER_KIND) {
    const found = providerTagOf(dir);
    if (found.error !== undefined) out.providerTagError = found.error;
    else out.providerTag = found.tag;
  }
  if (out.kind === PROVIDER_KIND || out.baseKind === PROVIDER_KIND || out.providerTag) out.workflows = everyWorkflowFile(dir, rev);
  return out;
}

/**
 * Reads everything the rules need, once.
 *
 * @param {object} o
 * @param {string} o.dir        a checkout of the product repo with its branches and tags
 * @param {string} o.repo       `<owner>/<name>`
 * @param {object} o.pr         the PR as the API returns it now
 * @param {object} o.github     lib/github.js client
 * @param {object|null} [o.orgGithub] a client whose token can read the approver team, or null when the run has none: a `/level` is
 *                      then not counted (lib/approver-team.js). Never the job's own token, which cannot see a team.
 * @param {object} o.options    { tagPrefix, changelog, armedLabel, fleetLogins[], automationLogins[], automationIds[], approvers, product, area, defaultBranch, warn }
 * @param {string|null} [o.current] the Shipyard that runs: a release cut two or more minor versions before it is a problem
 */
async function gather({
  dir, repo, pr, github, orgGithub = null, options, current = null,
}) {
  let o = options;
  const r = {
    repo, pr, options: o, notes: [], fork: false, headPresent: false, fatal: null,
  };
  r.fork = !pr.head || !pr.head.repo || String(pr.head.repo.full_name).toLowerCase() !== repo.toLowerCase();
  r.head = String(pr.head && pr.head.sha);
  r.headPresent = commitOf(dir, r.head) === r.head;
  r.line = lineOf(pr.base && pr.base.ref);
  if (r.fork) return r;
  if (!r.headPresent) throw new ReleaseError(`the candidate's head ${r.head.slice(0, 7)} is not in the checkout: fetch every branch (fetch-depth: 0)`);

  // The base branch's tip as the checkout has it, else as the PR names it.
  r.base = commitOf(dir, `refs/remotes/origin/${pr.base.ref}`) || commitOf(dir, `refs/heads/${pr.base.ref}`) || commitOf(dir, pr.base.sha);
  if (!r.base) throw new ReleaseError(`the base branch ${pr.base.ref} is not in the checkout`);

  // The config (`.github/shipyard.yml`) from the release branch; on the first release under
  // this model the base has none, and the candidate's own is read.
  const warn = o.warn || stderr;
  const readAt = (rev, from) => {
    try {
      return loadReaderConfigAt({ dir, rev }, { warn });
    } catch (e) {
      if (e instanceof RepoConfigError) throw new ReleaseError(`${e.message} (read from the ${from === 'base' ? 'release branch' : 'candidate'})`);
      throw e;
    }
  };
  let loaded = readAt(r.base, 'base');
  r.configFrom = 'base';
  if (loaded.file === null) {
    loaded = readAt(r.head, 'candidate');
    r.configFrom = loaded.file === null ? 'none' : 'candidate';
  }
  r.loaded = loaded;
  r.configFile = loaded.file || YAML_FILE;
  r.config = loaded.config && typeof loaded.config === 'object' && !Array.isArray(loaded.config) ? loaded.config : {};
  // Who may approve the release (rule 9, `releaseApproval`): from the release branch's config alone. A candidate read for a first
  // release, with none on the base, is never asked, so the release that brings the setting in is judged by the default, independent.
  r.releaseApproval = r.configFrom === 'base' ? releaseApprovalOf(r.config, r.configFile) : 'independent';
  // Whether a person who only asked for a change may approve it.
  r.requesterMayApprove = r.releaseApproval === 'requester';
  // How many PRs the release PR's page lists as merged past a reviewer's call for a person: with `none`, they still need one person's approval.
  r.gated = gatedCount(pr.body);
  // Under `none` GitHub's own rules on the release branch may still require a review (lib/branch-review.js): a read that fails counts as one.
  // The check reads nothing of the release PR's page: the record decides whether a person must approve (lib/record.js counts this check's
  // own wait as a need), and the ask follows the page, so a read that fails here alone parks nothing with nobody told.
  r.githubReview = r.releaseApproval === 'none' ? await reviewRequiredOn({ github, repo, branch: pr.base.ref, warn: o.warn || stderr }) : null;

  // The trust values: on shipyard.yml the area's approver team and Shipyard's own openers (by user ID, lib/openers.js), from
  // the same file as the rules; with no file, the flags, as before, with the openers exactly the accounts the
  // flags name, or Shipyard's own when they name none. A flag that disagrees with shipyard.yml is ignored with a word.
  const settings = await settingsOf(loaded, {
    repo, area: o.area, defaultBranch: o.defaultBranch, github, warn,
  });
  r.options = {
    ...o,
    approvers: trustValue({
      settings, resolved: settings && settings.approversTeam, given: o.approvers, flag: '--approvers', warn,
    }),
    openers: openersFor({
      settings, logins: o.automationLogins || [], ids: o.automationIds || [], warn,
    }),
  };
  o = r.options;
  r.shipHook = await readShipHook({
    dir, repo, rev: r.head, baseSettings: settings, area: o.area, defaultBranch: o.defaultBranch, github,
  });
  r.atHead = await readHead({
    dir, repo, rev: r.head, baseSettings: settings, area: o.area, defaultBranch: o.defaultBranch, github,
  });
  r.versionFiles = versionFilesOf(r.config, r.configFile);
  // A light release (lib/light.js): the repo's own config says so. It is read from the release branch, never the
  // candidate, except where the release branch has none (the repo's first release under the model, as for `firstRelease`):
  // a candidate cannot make itself light in a repo whose release branch already has a config.
  r.light = r.config.profile === 'light';

  // The title names the tag; the body's marker must name the same one.
  const title = /^Release (\S+)$/.exec(String(pr.title || '').trim());
  r.tag = title ? title[1] : null;
  r.parsed = r.tag ? parseTag(r.tag, o.tagPrefix) : null;
  r.version = r.parsed ? formatVersion(r.parsed.parts) : null;
  const marker = /^<!-- shipyard:release-pr (\S+) -->/m.exec(String(pr.body || ''));
  r.markerTag = marker ? marker[1] : null;

  // The cut: the commit `chore(release): <tag>` on the candidate's own line, after the base.
  const own = rangeCommits(dir, r.base, r.head);
  const cut = r.tag ? [...own].reverse().find((c) => c.subject === `chore(release): ${r.tag}`) : null;
  r.cut = cut ? cut.sha : null;
  if (r.cut) {
    r.cutFrom = commitOf(dir, `${r.cut}^1`);
    r.trailers = trailersOf(git(dir, ['log', '-1', '--format=%B', r.cut]));
  } else {
    r.trailers = {};
  }

  // The release notes rules 2 and 10 read: from the release PR's body, checked against the cut commit's
  // Release-Data trailer, or for a release cut before the block, from releases/<tag>/ at the head. A body that
  // does not match its cut commit is a problem the rules say, never a crash of the check.
  r.releaseNotes = { text: null, source: null, problem: null };
  // The facts' `api` block (lib/go-api.js), for rule 11: null when the facts have none or the data could not be read.
  r.api = null;
  if (r.tag && !r.light) {
    try {
      const inputs = await readReleaseInputs({
        body: pr.body,
        tag: r.tag,
        headSha: r.head,
        getCommit: commitsFromGit(dir),
        prNumber: pr.number,
        readFolderFile: async (name) => (name === 'release-notes.md' ? show(dir, r.head, `releases/${r.tag}/release-notes.md`) : null),
        current,
      });
      r.releaseNotes = { text: inputs.notes, source: inputs.source, problem: null };
      r.api = inputs.facts && typeof inputs.facts === 'object' && inputs.facts.api ? inputs.facts.api : null;
    } catch (e) {
      if (!(e instanceof Refusal || e instanceof ReleaseError)) throw e;
      r.releaseNotes = { text: null, source: null, problem: e.message };
    }
  }

  // The newest release tag of the base's line, not counting the candidate's own tag.
  const tags = r.line ? releaseTags(dir, o.tagPrefix).filter((t) => inLine(t.parts, r.line) && t.tag !== r.tag) : [];
  r.from = tags.length ? tags[tags.length - 1] : null;
  if (r.from) r.fromCommit = commitOf(dir, `refs/tags/${r.from.tag}`);
  // A first release (lib/first-release.js): the repo has no release tag but the candidate's own, and
  // the same config as the rest of the rules names where the range starts and sets the version.
  r.first = null;
  r.firstProblem = null;
  r.noTags = !releaseTags(dir, o.tagPrefix).some((t) => t.tag !== r.tag);
  if (!r.from && r.noTags) {
    try {
      r.first = firstReleaseOf(r.config, r.configFile);
      if (r.first) r.fromCommit = firstReleaseCommit(dir, r.first.from, r.configFile);
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      r.firstProblem = e.message;
    }
  }

  // `/level` comments, and which of them come from the area's approver team.
  r.levels = [];
  const comments = await github.listIssueComments(repo, pr.number);
  r.comments = comments;
  const asked = comments.map((c) => ({ c, parsed: parseLevelComment(c.body) })).filter((x) => x.parsed);
  const membership = new Map();
  for (const { c, parsed } of asked) {
    const login = c.user && c.user.login;
    let accepted = false;
    let why;
    if (!parsed.level) why = 'names no level (major, minor or patch)';
    else if (parsed.product && parsed.product !== o.product) why = `is for ${oneLine(parsed.product, 40)}, not this product`;
    else {
      ({ accepted, why } = await approverCheck({
        orgGithub, team: o.approvers, user: c.user, fleetLogins: o.fleetLogins, membership,
      }));
    }
    r.levels.push({ login, level: parsed.level, accepted, why, at: c.created_at });
  }

  // Rule 2's number (lib/next-number.js): the newest tag plus the approved level, then the next patch while that one is used,
  // as the cut makes it. The evidence is this checkout's tags, GitHub's answer for each release branch (and the checkout's own
  // branches) and the PRs the job's token reads (pull-requests: read), the same the cut read. The candidate's own PR and branch are not evidence.
  r.number = null;
  const level = approvedLevel(r).level;
  if (r.parsed && r.from && !r.light && level) {
    r.number = await checkNumber({
      from: r.from.parts, fromName: r.from.tag, level, parts: r.parsed.parts, tagPrefix: o.tagPrefix, look: evidence({ dir, github, repo }), except: pr.number,
    });
  }

  // Each change: every PR on the first-parent line from the last release to the cut, and every
  // PR merged into the release branch since. A commit with neither is unattributed.
  r.changes = [];
  r.unattributed = [];
  r.afterCut = [];
  if (r.cut) {
    // Every first-parent commit from the last release tag to the cut, whether or not the tag is in
    // the cut's history (a hotfix tagged on main after develop moved on), then every one after it.
    const before = r.fromCommit ? rangeCommits(dir, r.fromCommit, r.cutFrom).reverse() : [];
    const after = rangeCommits(dir, r.cut, r.head).reverse();
    // A re-ship's fix may be a commit of the work branch picked onto the candidate (`shipyard cut --reship
    // --fixes`): its message names the commit it came from and its tree is exactly that commit's change replayed on its parent. Its PR is the
    // one that merged as the original, never one its subject names.
    const picked = new Map();
    for (const c of after) {
      const origin = cherryPickOrigin(dir, c.sha);
      if (!origin) continue;
      const found = (await github.listPullsOfCommit(repo, origin)).filter((p) => p && p.merged_at && p.merge_commit_sha === origin);
      if (found.length === 1) picked.set(c.sha, { origin, n: found[0].number });
    }
    const commits = [
      ...before.map((c) => ({ ...c, n: prNumberOf(c.subject), afterCut: false })),
      ...after.map((c) => ({
        ...c, n: picked.has(c.sha) ? picked.get(c.sha).n : prNumberOf(c.subject), afterCut: true, pickOf: picked.has(c.sha) ? picked.get(c.sha).origin : null,
      })),
    ];
    const numbers = [...new Set(commits.map((c) => c.n).filter((n) => n !== null))].sort((a, b) => a - b);
    const fleet = new Set(o.fleetLogins.map((l) => l.toLowerCase()));
    // Each commit writer's write access, for `writersOfPull`: read once however many changes name them.
    const access = new Map();
    const fetched = new Map(await mapLimit(numbers, CONCURRENCY, async (n) => {
      try {
        return [n, await github.getPull(repo, n)];
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 404) throw e;
        return [n, null];
      }
    }));
    // A subject is only a claim: a commit is PR #N's when GitHub says #N merged as that very commit.
    // A direct push whose subject ends `(#N)` borrows nothing from #N.
    const attributed = new Map();
    for (const c of commits) {
      const p = c.n === null ? null : fetched.get(c.n);
      const mine = Boolean(p && p.merged_at && p.merge_commit_sha === (c.pickOf || c.sha));
      if (c.afterCut) r.afterCut.push({ sha: c.sha, subject: c.subject, parents: c.parents, pr: mine ? c.n : null, pick: Boolean(mine && c.pickOf) });
      if (mine) {
        if (!attributed.has(c.n)) attributed.set(c.n, { number: c.n, commit: c.sha, afterCut: c.afterCut });
        continue;
      }
      if (c.afterCut) continue; // rule 4 judges what a commit with no PR after the cut may touch
      if (c.n === null) {
        // A merge with no PR holds no change of its own only when what it brings in is already in
        // the release branch (a back-merge of main); any other branch merged by a push is a change.
        const own = c.parents > 1 ? filesNotFromBase(dir, c.sha, r.base) : null;
        if (c.parents > 1 && own === null) r.unattributed.push({ sha: c.sha, subject: oneLine(c.subject), parents: c.parents, why: 'merges a branch that is not in the release branch, with no pull request' });
        else if (c.parents > 1 && own.length) r.unattributed.push({ sha: c.sha, subject: oneLine(c.subject), parents: c.parents, why: `merges the release branch with no pull request but changes ${own.slice(0, 3).map((f) => oneLine(f, 80)).join(', ')} itself` });
        else if (c.parents <= 1) r.unattributed.push({ sha: c.sha, subject: oneLine(c.subject), parents: c.parents, why: 'no pull request number in its subject' });
      } else {
        const why = !p || !p.merged_at ? `#${c.n} is not a merged pull request` : `its subject names #${c.n}, but #${c.n} merged as another commit`;
        r.unattributed.push({ sha: c.sha, subject: oneLine(c.subject), parents: c.parents, why });
      }
    }
    // A commit with no PR from before the repo joined Shipyard (an ancestor of the commit on the work branch that first added its
    // config) is a change nobody reviewed (rule 9): an approval of the release PR covers it from a person who is not its author or
    // committer, so who they are is read from GitHub. One made after went around the branch's rules, and a merge with no PR brings
    // in commits other people wrote, which its own author and committer do not say: neither is read, and neither has an approval.
    r.joined = r.unattributed.some((u) => u.parents <= 1) ? joinedAt(dir, r.cutFrom) : null;
    r.unattributed = await mapLimit(r.unattributed, CONCURRENCY, async (u) => {
      if (u.parents > 1) return u;
      if (!beforeJoining(dir, r.joined, u.sha)) return { ...u, afterJoin: true };
      return { ...u, writers: await commitWriters({ github, repo, sha: u.sha }) };
    });
    r.changes = await mapLimit([...attributed.values()].sort((a, b) => a.number - b.number), CONCURRENCY, async (entry) => {
      const p = fetched.get(entry.number);
      const n = entry.number;
      // Its issues are the ones GitHub links to it, which an edit of the body after the merge cannot
      // drop. The issues the body names still count too: a keyword in a PR into a branch other than
      // the default, and every `Refs #N`, makes no link, and an issue only adds people who drove it.
      const issues = [...await github.listClosingIssues(repo, n), ...issuesOf(p.body)];
      const author = p.user && p.user.login && !isFleet(p.user, fleet) ? p.user.login : null;
      // With `releaseApproval: requester`, who wrote it is read too (its author and its commits' writers, live): they are the ones
      // whose approval still does not cover it. With it off, nothing more is read.
      const [reviews, drivers, writers] = await Promise.all([
        github.listPullReviews(repo, n),
        driversOf({ github, repo, pr: { number: n, author }, issues, armedLabel: o.armedLabel }),
        r.requesterMayApprove ? writersOfPull({
          github, repo, number: n, pull: p, fleetLogins: fleet, access,
        }) : null,
      ]);
      return {
        ...entry,
        merged: true,
        // The PR's last head before it merged: an approval counts only when it saw that code.
        head: p.head && /^[0-9a-f]{40}$/.test(String(p.head.sha)) ? p.head.sha : null,
        baseRef: p.base && p.base.ref,
        title: oneLine(p.title),
        updateNeeds: extractLines(p.body || '').updateNeeds.some((l) => l.trim()),
        breakingTitle: /^[a-z]+(?:\([^)]*\))?!:/i.test(String(p.title || '').trim()),
        reviews,
        drivers,
        writers,
      };
    });
  }

  // The candidate's own reviews and who drove it (whoever armed it), for rule 9.
  r.releaseReviews = await github.listPullReviews(repo, pr.number);
  r.releaseDrivers = await driversOf({ github, repo, pr: { number: pr.number, author: null }, issues: [], armedLabel: o.armedLabel });

  // Who may approve, read from each approver's permission on the repo: the review's `author_association` is no help,
  // because the job's token cannot see a private org membership and GitHub answers NONE or CONTRIBUTOR for such a person.
  r.standing = await standingOf({
    github, repo, fleet: new Set(o.fleetLogins.map((l) => l.toLowerCase())), reviewLists: [r.releaseReviews, ...r.changes.map((c) => c.reviews)],
  });

  // The other PRs of a pair, train or wave: `Release-With: <owner>/<repo>#<n>` lines in the body.
  r.siblings = [];
  const seen = new Set();
  for (const m of visibleText(pr.body).matchAll(/^ {0,3}Release-With:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\s*$/gmi)) {
    const key = `${m[1].toLowerCase()}#${m[2]}`;
    if (seen.has(key) || seen.size >= 50) continue;
    seen.add(key);
    r.siblings.push({ repo: m[1], number: Number(m[2]) });
  }
  r.siblings = await mapLimit(r.siblings, CONCURRENCY, async (s) => {
    let p;
    try {
      p = await github.getPull(s.repo, s.number);
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return { ...s, state: 'cannot see' };
      throw e;
    }
    const state = p.merged_at ? 'merged' : p.state;
    let check = 'none';
    if (state === 'open' && p.head && p.head.sha) {
      const statuses = await github.listCommitStatuses(s.repo, p.head.sha);
      const mine = releaseCheckAnswer(statuses);
      // A sibling whose check waits for its own approval is `success` in words that say so (#782): shown as waiting, never as passed.
      check = !mine ? 'none' : releaseCheckWaits(mine) ? 'waits for an approval' : mine.state;
    }
    return { ...s, state, check, title: oneLine(p.title, 80) };
  });

  // The evidence folder from the same config as the rest of the rules: the release branch's,
  // so a candidate cannot widen what rules 3 and 4 let change.
  r.evidencePath = r.tag ? evidencePathOf(dir, r.configFrom === 'base' ? r.base : r.head, r.tag, r.loaded) : null;
  r.dir = dir;
  return r;
}

// ---------------------------------------------------------------------------
// The rules: each takes what `gather` read and returns { ok, detail[] }

const pass = (...detail) => ({ ok: true, detail });
const fail = (...detail) => ({ ok: false, detail });
// A rule that waits for something a person will give, not one that is broken: when every open rule is one of these the command
// posts `success` in words that say it waits (`Waits for an approval (9)`, lib/release-check-command.js), so the release PR can be marked ready and be approved (docs/release-check.md).
const waiting = (...detail) => ({ ok: false, pending: true, detail });

function automationBranch(r) {
  const o = r.options;
  if (r.fork) return fail('the head comes from a fork, not a branch of this repo');
  const ref = String(r.pr.head.ref);
  const problems = [];
  if (!/^release\/\S+$/.test(ref)) problems.push(`the head is ${oneLine(ref, 80)}, not a release/ branch`);
  else if (r.version && ref !== `release/${r.version}`) problems.push(`the head is ${oneLine(ref, 80)}, but the title's version makes release/${r.version}`);
  const user = r.pr.user || {};
  // The author is trusted by its user ID (lib/openers.js): a login can be taken by another account once an App is renamed.
  if (!isOpener(user, o.openers)) problems.push(`the PR was opened by ${oneLine(user.login || 'nobody', 60)}, not by the release automation (${openerNames(o.openers)})`);
  if (!r.cut) problems.push(`the candidate has no cut commit \`chore(release): ${r.tag || '<tag>'}\` after ${r.pr.base.ref}`);
  return problems.length ? fail(...problems) : pass(`${ref}, opened by ${user.login}, cut at ${r.cut.slice(0, 7)}`);
}

function approvedLevel(r) {
  const accepted = r.levels.filter((l) => l.accepted);
  if (accepted.length) {
    const last = accepted[accepted.length - 1];
    return { level: last.level, from: `/level ${last.level} from ${last.login}` };
  }
  const t = r.trailers['Release-Level'];
  if (t && LEVELS.has(t)) return { level: t, from: `the prep run's level (${t})` };
  return { level: null, from: null };
}

function version(r) {
  if (!r.tag || !r.parsed) return fail(`the title must be "Release ${r.options.tagPrefix}X.Y.Z", not "${oneLine(r.pr.title, 80)}"`);
  const problems = [];
  const info = [];
  if (r.markerTag !== r.tag) problems.push(`the body's release-pr marker names ${r.markerTag ? oneLine(r.markerTag, 40) : 'no tag'}, not ${r.tag}`);
  if (!r.line) problems.push(`the base ${oneLine(r.pr.base.ref, 60)} is not main or main-<version>`);
  else if (!inLine(r.parsed.parts, r.line)) problems.push(`${r.version} is not a version of the ${r.line.name} line`);
  const level = approvedLevel(r);
  for (const l of r.levels.filter((x) => !x.accepted)) info.push(`ignored a /level comment: it ${l.why}`);
  if (r.light) {
    // The number is the day's, never a level's: it must be a light version newer than the newest release before it (a count may
    // skip one that merged and was never tagged).
    const problem = lightProblem({ parts: r.parsed.parts, previous: r.from ? r.from.parts : null });
    if (problem) problems.push(`a light release (${r.configFile} says "profile": "light") must have a light version newer than the release before it: ${problem}`);
    else info.push(`a light release: ${r.version} follows ${r.from ? r.from.tag : 'no earlier release'} by the day and the day's count`);
    return problems.length ? fail(...problems, ...info) : pass(...info, `the title and the marker say ${r.version}; a light release has no notes, CHANGELOG section or level`);
  }
  if (r.first) {
    // The number is set, so no level is asked for it.
    if (r.first.version !== r.version) problems.push(`this is the repo's first release, and firstRelease in ${r.configFile} sets ${r.first.version}, not ${r.version}`);
    else info.push(`the first release: the repo has no release tag yet, and firstRelease in ${r.configFile} sets ${r.version}`);
  } else if (r.firstProblem && !r.fromCommit) problems.push(r.firstProblem);
  else if (!r.from) {
    problems.push(`there is no release tag on the ${r.line ? r.line.name : 'base'} line to count from${r.noTags ? `: for the repo's first release, add "firstRelease": { "from": "<an old tag or a commit>", "version": "X.Y.Z" } to ${r.configFile}` : ''}`);
  } else if (!level.level) problems.push('there is no approved level: no /level from an approver, and the cut commit has no Release-Level');
  else if (!r.number) problems.push(`the number of ${r.version} was not read`);
  else if (r.number.problem) problems.push(`${r.number.problem} (${level.from})`);
  else if (!r.number.skipped.length) info.push(`${r.from.tag} plus ${level.level} (${level.from}) is ${r.version}`);
  else info.push(`${r.from.tag} plus ${level.level} (${level.from}) is ${r.number.expected}; a cut uses up its number, and ${describeSkipped(r.number.skipped)} ${r.number.skipped.length === 1 ? 'is' : 'are'} used, so the next free one is ${r.version}`);
  // The notes and the CHANGELOG name this version.
  const { text: notes, source: notesSource, problem: notesProblem } = r.releaseNotes;
  if (notesProblem) problems.push(`the release notes cannot be read: ${notesProblem}`);
  else if (notes === null) problems.push(notesSource === 'body' ? 'the release PR\'s body carries no release notes' : `there are no release notes at releases/${r.tag}/release-notes.md`);
  else {
    const wrong = notesTitleProblem(notes, r.version);
    if (wrong) problems.push(wrong);
  }
  const changelog = show(r.dir, r.head, r.options.changelog);
  if (!hasSection(changelog, r.version)) problems.push(`${r.options.changelog} has no section for ${r.version}`);
  for (const spec of r.versionFiles) {
    const got = readVersionFile(show(r.dir, r.head, spec.path), spec);
    if (!got.found) problems.push(`the version file ${spec.path} ${got.why}`);
    else if (got.value.replace(/^v/, '') !== r.version) problems.push(`the version file ${spec.path} says ${oneLine(got.value, 40)}, not ${r.version}`);
  }
  return problems.length ? fail(...problems, ...info) : pass(...info, `the title, the notes, ${r.options.changelog}${r.versionFiles.length ? ` and ${r.versionFiles.length} version file${r.versionFiles.length === 1 ? '' : 's'}` : ''} all say ${r.version}`);
}

// What is wrong with the `# ` line of the release notes, or null: it may name no version but `version` (a format-4 release's line is
// `<Product> v<version> - <headline>`, so a headline that holds another version number is caught here as a format-3 title's main point is).
function notesTitleProblem(notes, version) {
  const titleLine = (/^# (.*)$/m.exec(notes) || [])[1] || '';
  const named = [...titleLine.matchAll(/\bv?(\d+\.\d+\.\d+)\b/g)].map((m) => m[1]);
  return named.some((v) => v !== version) ? `the release notes' title names ${named.find((v) => v !== version)}, not ${version}` : null;
}

function testedBuild(r) {
  if (!r.tag) return fail('no release tag in the title, so no evidence folder to read');
  const summaryFile = `${r.evidencePath}/test-summary.json`;
  const text = show(r.dir, r.head, summaryFile);
  // A release recorded since the record stopped committing evidence has none in the candidate. The record's Same build row
  // checks the tested build from the release run's results; this rule cannot read the record, which waits for this check.
  if (text === null) return pass(`no evidence is committed in the candidate (${summaryFile}): the record's Same build row checks the tested build from the release run's results, and turns shipyard/release red on a mismatch`);
  let source;
  try {
    source = JSON.parse(text).build.source;
  } catch {
    return fail(`${summaryFile} is not a test summary with build.source`);
  }
  if (!/^[0-9a-f]{40}$/.test(String(source)) || commitOf(r.dir, source) !== source) return fail(`the tested build's source ${oneLine(source, 40)} is not a commit of this repo`);
  if (!isAncestor(r.dir, source, r.head)) return fail(`the tested build's source ${source.slice(0, 7)} is not in the candidate's history`);
  const allowed = [`releases/${r.tag}`, r.evidencePath];
  // This version's own CHANGELOG section may be reworded after the build; the rest of the file may not.
  const sectionOnly = (f) => f === r.options.changelog
    && withoutSection(show(r.dir, source, f), r.version) === withoutSection(show(r.dir, r.head, f), r.version);
  const outside = changedFiles(r.dir, source, r.head).filter((f) => !allowed.some((a) => under(f, a)) && !sectionOnly(f));
  if (outside.length) {
    return fail(`${outside.length} file${outside.length === 1 ? '' : 's'} changed since the tested build's source ${source.slice(0, 7)}, outside the notes and evidence paths: ${outside.slice(0, 5).map((f) => oneLine(f, 100)).join(', ')}${outside.length > 5 ? ', ...' : ''}`);
  }
  return pass(`the build tested was made from ${source.slice(0, 7)}; since then only ${allowed.join(', ')} and the ${r.version} section of ${r.options.changelog} changed`);
}

function afterTheCut(r) {
  if (!r.cut) return fail('there is no cut commit to start from');
  const allowedFolder = `releases/${r.tag}`;
  const merged = new Map(r.changes.filter((c) => c.merged).map((c) => [c.number, c]));
  const problems = [];
  const commits = [{ sha: r.cut, subject: `chore(release): ${r.tag}`, pr: null, isCut: true }, ...r.afterCut];
  for (const c of commits) {
    // A PR merged into the candidate's branch, or a re-ship's fix picked from the merge commit of a merged PR.
    const viaPr = c.pr !== null && c.pr !== undefined && merged.has(c.pr) && (c.pick === true || merged.get(c.pr).baseRef === r.pr.head.ref);
    if (viaPr) continue;
    const parent = commitOf(r.dir, `${c.sha}^1`);
    const files = parent ? changedFiles(r.dir, parent, c.sha) : [];
    const name = `${c.sha.slice(0, 7)}${c.isCut ? ' (the cut)' : ''}`;
    // A merge with no PR may bring in the release branch's own commits (taking in a moved base, as
    // rule 5 asks): a file it changes counts as the base's when it now reads as one merged-in side has it.
    const own = filesNotFromBase(r.dir, c.sha, r.base);
    const fromBase = own === null ? () => false : (f) => !own.includes(f);
    for (const f of files) {
      if (under(f, allowedFolder) || (r.evidencePath && under(f, r.evidencePath))) continue;
      if (fromBase(f)) continue;
      if (f === r.options.changelog) {
        const before = withoutSection(show(r.dir, parent, f), r.version);
        const after = withoutSection(show(r.dir, c.sha, f), r.version);
        if (before !== after) problems.push(`${name} came by no PR and changes ${f} outside the ${r.version} section`);
        continue;
      }
      problems.push(`${name} came by no PR into ${oneLine(r.pr.head.ref, 60)} and changes ${oneLine(f, 100)}`);
    }
  }
  return problems.length ? fail(...problems.slice(0, 10), ...(problems.length > 10 ? [`and ${problems.length - 10} more`] : []))
    : pass(`${commits.length} commit${commits.length === 1 ? '' : 's'} from the cut on; each came by a PR or touches only ${allowedFolder}/ and the ${r.version} section`);
}

function containsBase(r) {
  if (isAncestor(r.dir, r.base, r.head)) return pass(`contains ${r.pr.base.ref} at ${r.base.slice(0, 7)}`);
  return fail(`does not contain ${oneLine(r.pr.base.ref, 60)} at ${r.base.slice(0, 7)}: bring the release branch into the candidate`);
}

function olderLines(r) {
  if (!r.parsed) return fail('no version in the title to compare lines with');
  const [major, minor] = r.parsed.parts;
  const refs = git(r.dir, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/', 'refs/heads/']).split('\n').filter(Boolean);
  const lines = new Map();
  for (const ref of refs) {
    const m = /\/main-(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(ref);
    if (m && Number(m[1]) === major && Number(m[2]) < minor) lines.set(`${m[1]}.${m[2]}`, [Number(m[1]), Number(m[2])]);
  }
  const tags = releaseTags(r.dir, r.options.tagPrefix);
  const problems = [];
  const checked = [];
  for (const [name, [ma, mi]] of [...lines].sort()) {
    const inThis = tags.filter((t) => t.parts[0] === ma && t.parts[1] === mi);
    if (!inThis.length) continue;
    const newest = inThis[inThis.length - 1];
    checked.push(newest.tag);
    if (!isAncestor(r.dir, commitOf(r.dir, `refs/tags/${newest.tag}`), r.head)) problems.push(`does not contain ${newest.tag}, the newest release of main-${name}`);
  }
  if (problems.length) return fail(...problems);
  return pass(checked.length ? `contains ${checked.join(', ')}` : `no older supported line of ${major}.x has a release`);
}

// A Go `replace` onto a folder of this repo whose go.mod is the replaced module, itself the repo's own path or under it:
// the folder is built from the release commit and ships with it, so there is no other version to release. Returns the
// folder (from the repo root), or null when the replace is anything else.
function localOwnModule(r, gomodFile, d) {
  const target = d.replaceTarget || '';
  if (!/^\.\.?\//.test(target)) return null;
  const folder = path.posix.normalize(path.posix.join(path.posix.dirname(gomodFile), target)).replace(/\/+$/, '') || '.';
  if (folder === '..' || folder.startsWith('../') || path.posix.isAbsolute(folder)) return null;
  // Rule 7 never reads a go.mod under these, so a module kept there would ship with its own requirements unjudged.
  if (/(^|\/)(node_modules|vendor|testdata)(\/|$)/.test(folder)) return null;
  const own = r.repo.toLowerCase();
  const name = String(d.name).toLowerCase();
  if (name !== `github.com/${own}` && !name.startsWith(`github.com/${own}/`)) return null;
  const text = show(r.dir, r.head, folder === '.' ? 'go.mod' : `${folder}/go.mod`);
  if (text === null) return null;
  for (const raw of String(text).split('\n')) {
    const m = /^module\s+("?)(\S+?)\1\s*(?:\/\/.*)?$/.exec(raw.trim());
    if (m) return m[2] === d.name ? folder : null;
  }
  return null;
}

function ownDependencies(r) {
  if (r.config.ownDependencies !== undefined
    && (!Array.isArray(r.config.ownDependencies) || r.config.ownDependencies.some((p) => typeof p !== 'string' || !p.trim()))) {
    return fail(`${r.configFile}: ownDependencies must be a list of module or package prefixes`);
  }
  const prefixes = ownPrefixesOf(r.repo, r.config);
  const isOwn = (name) => isOwnDependency(name, prefixes);
  const files = git(r.dir, ['ls-tree', '-r', '--name-only', '-z', r.head]).split('\0').filter(Boolean)
    .filter((f) => /(^|\/)(go\.mod|package\.json)$/.test(f) && !/(^|\/)(node_modules|vendor|testdata)\//.test(f));
  const problems = [];
  const leftOut = [];
  const local = [];
  let count = 0;
  for (const f of files) {
    const text = show(r.dir, r.head, f);
    const deps = f.endsWith('go.mod') ? goModDeps(text) : packageJsonDeps(text);
    if (deps === null) {
      problems.push(`${oneLine(f, 100)} is not valid JSON`);
      continue;
    }
    for (const d of deps) {
      if (!isOwn(d.name) && !(d.alsoNamed && isOwn(d.alsoNamed)) && !(d.replaceTarget && isOwn(d.replaceTarget))) continue;
      // An `// indirect` line is what a released direct dependency pins: the release that pins it answers for it.
      if (d.indirect) {
        leftOut.push(`${oneLine(f, 100)}: ${oneLine(d.name, 100)} ${oneLine(d.version, 80)}`);
        continue;
      }
      const folder = f.endsWith('go.mod') && d.replaceTarget ? localOwnModule(r, f, d) : null;
      if (folder !== null) {
        local.push(`${oneLine(f, 100)}: ${oneLine(d.name, 100)} ${oneLine(d.version, 80)} is part of this release (${oneLine(folder, 100)}/ at this commit)`);
        continue;
      }
      count++;
      if (!d.released) problems.push(`${oneLine(f, 100)}: ${oneLine(d.name, 100)} ${oneLine(d.version, 80)} is not a released version`);
    }
  }
  const indirectNote = leftOut.length
    ? [`left out ${leftOut.length} indirect line${leftOut.length === 1 ? '' : 's'} (only direct requirements are judged): ${leftOut.slice(0, 10).join('; ')}${leftOut.length > 10 ? `; and ${leftOut.length - 10} more` : ''}`]
    : [];
  const localNote = local.slice(0, 10);
  if (local.length > 10) localNote.push(`and ${local.length - 10} more`);
  if (problems.length) return fail(...problems.slice(0, 10), ...(problems.length > 10 ? [`and ${problems.length - 10} more`] : []), ...indirectNote);
  return pass(count ? `${count} dependenc${count === 1 ? 'y' : 'ies'} on our own products, each a released version` : `no ${leftOut.length ? 'direct ' : ''}dependency on our own products${local.length ? ' outside this repo' : ''}`, ...localNote, ...indirectNote);
}

function siblings(r) {
  if (!r.siblings.length) return pass('not part of a pair, train or wave');
  const lines = r.siblings.map((s) => `${s.repo}#${s.number}: ${s.state}${s.state === 'open' ? `, ${RELEASE_CHECK_STATUS} ${s.check}` : ''}`);
  // The rule is to show each sibling's state; one it cannot read is a state it cannot show.
  const unseen = r.siblings.filter((s) => s.state === 'cannot see');
  if (unseen.length) return fail(...lines, `cannot show the state of ${unseen.map((s) => `${s.repo}#${s.number}`).join(', ')}: the job's token cannot see it, which reads only this repo and public ones`);
  return pass(...lines);
}

function independentApproval(r) {
  const o = r.options;
  const fleet = new Set(o.fleetLogins.map((l) => l.toLowerCase()));
  // With `releaseApproval: requester` (the release branch's config), only the people who wrote a change (its author, its commits'
  // authors and committers) are barred from covering it, and the words say "write" where a requester no longer counts out an
  // approver. A commit with no PR is barred to its writers either way.
  const may = r.requesterMayApprove === true;
  const drive = may ? 'write' : 'drive';
  const barred = (c) => barredOf({ drivers: c.drivers, writers: c.writers }, may);
  // A change whose writers GitHub cannot vouch for in full bars its drivers too (lib/drivers.js): its words are the setting's off,
  // so a person who only asked for it is never said to have written it.
  const driveOf = (c) => (may && c.writers && c.writers.complete === true ? 'write' : 'drive');
  let unsure = false;
  const problems = [];
  // Reviewers whose permission could not be read, and whose approval at the right commit would otherwise count. Only
  // those of a lookup that found no counted approval are kept: one extra approver on an approved change is no matter.
  const unread = new Map();
  // An approval counts only at `at`, the commit it must have seen: with none known, nothing counts.
  const independentOf = (reviews, drivers, at) => {
    const lost = new Map();
    const counted = [...lastReviews(reviews).values()]
      .filter((x) => x.state === 'APPROVED' && !isFleet(x.user, fleet) && !drivers.has(x.login.toLowerCase()))
      .filter((x) => Boolean(at) && x.commit === at)
      // A review from someone with no standing in the repo (anyone may review a public repo's PR) is not an approval:
      // standing is write access, read from their permission and never from the review's author_association.
      .filter((x) => {
        const s = r.standing.get(x.login.toLowerCase());
        if (s && s.error) lost.set(x.login.toLowerCase(), `${x.login} (${s.error})`);
        return Boolean(s) && s.write === true;
      });
    return Object.assign(counted, { lost });
  };
  const keepLost = (...lookups) => { for (const l of lookups) for (const [k, v] of l.lost) unread.set(k, v); };
  // With `releaseApproval: none` (the release branch's config) no approval is required, and none is weighed. A commit with no PR
  // that no approval could ever have covered (a merge with no PR, one made after the repo joined Shipyard) still fails: it went
  // around the branch's rules, which is not a question of approval.
  if (r.releaseApproval === 'none') {
    if (!r.cut) return fail('there is no cut commit, so the changes cannot be read');
    if (!r.fromCommit) return fail(r.firstProblem || 'there is no release tag to count the changes from');
    const around = r.unattributed.filter((x) => !x.writers)
      .map((u) => `commit ${u.sha.slice(0, 7)} ${u.why}, ${!u.afterJoin ? 'so it went around the branch\'s rules'
        : r.joined ? `and it was made after the repo joined Shipyard at ${r.joined.slice(0, 7)} (the first commit to add its config)`
          : 'and no commit up to the cut added .github/shipyard.yml, so it is not known to be from before the repo joined Shipyard'}`);
    if (around.length) return fail(...around.slice(0, 10), ...(around.length > 10 ? [`and ${around.length - 10} more`] : []));
    const n = r.changes.filter((x) => x.merged).length + r.unattributed.length;
    // What none does not drop: the release PR's own approval when the release holds a PR the fleet merged past a reviewer's call for a
    // person (lib/release-gated.js, read from the PR's page), whose approval by a person was the backstop for it, and when GitHub's own
    // rules on the release branch require a review, or cannot be read (lib/branch-review.js): Shipyard then needs no approval, GitHub does.
    const held = r.gated > 0 ? `${r.gated === 1 ? '1 PR' : `${r.gated} PRs`} that merged past a reviewer's call for a person` : null;
    const gh = r.githubReview;
    if (held || gh) {
      const github = gh && (gh.unread
        ? 'the rules GitHub applies to the release branch could not be read, so a review is taken as required'
        : `GitHub requires ${gh.count === 1 ? 'a review' : `${gh.count} approving reviews`} on the release branch (a branch rule ${whoCanChange(gh)})`);
      const needs = [held && `this release holds ${held}`, github].filter(Boolean).join(', and ');
      if (!independentOf(r.releaseReviews, new Set(), r.head).length) {
        return waiting(`releaseApproval is none in ${r.configFile} on the release branch, ${gh ? 'so Shipyard needs no approval, ' : ''}but ${needs}, so the release PR needs one person's approval at ${r.head.slice(0, 7)}`);
      }
      return pass(held && !gh
        ? `the ${n} change${n === 1 ? '' : 's'} need no approval (releaseApproval is none in ${r.configFile} on the release branch), and the release PR has the one person's approval it needs, as it holds ${held}`
        : `the ${n} change${n === 1 ? '' : 's'} need no approval from Shipyard (releaseApproval is none in ${r.configFile} on the release branch), and the release PR has the one person's approval it needs, as ${needs}`);
    }
    return pass(`no approval is required: releaseApproval is none in ${r.configFile} on the release branch, so the release PR and its ${n} change${n === 1 ? '' : 's'} need none`);
  }
  if (!r.cut) return fail('there is no cut commit, so the changes cannot be read');
  if (!r.fromCommit) return fail(r.firstProblem || 'there is no release tag to count the changes from');
  // A merge with no PR, and a commit with no PR made after the repo joined Shipyard, have no approval and no route to one.
  const joinedWhy = r.joined
    ? `and it was made after the repo joined Shipyard at ${r.joined.slice(0, 7)} (the first commit to add its config), so no approval covers it`
    : `and no commit up to the cut added .github/shipyard.yml, so it is not known to be from before the repo joined Shipyard and no approval covers it`;
  for (const u of r.unattributed.filter((x) => !x.writers)) problems.push(u.afterJoin ? `commit ${u.sha.slice(0, 7)} ${u.why}, ${joinedWhy}` : `commit ${u.sha.slice(0, 7)} ${u.why}, so it has no approval`);
  // A change is approved at its own PR, of the code that merged, or on the release PR at its head by
  // a person who did not drive that change: the fix for a red rule 9 is a second approval of the
  // release, never a new review of an old PR.
  let ownCount = 0;
  let viaRelease = 0;
  // Changes with no approval of their own that no approval of the release PR covers yet. An approval of the release PR is the
  // one route left for each of them, so they wait for one: with the release PR's first, and after it too while the approvals it
  // has do not cover them (its approver drove them), since another approval, from someone who did not, would.
  const uncovered = [];
  for (const c of r.changes.filter((x) => x.merged)) {
    const own = independentOf(c.reviews, barred(c), c.head);
    const via = own.length ? own : independentOf(r.releaseReviews, barred(c), r.head);
    if (own.length) ownCount++;
    else if (via.length) viaRelease++;
    else {
      keepLost(own, via);
      if (driveOf(c) !== drive) unsure = true;
      uncovered.push(`#${c.number} has no approval of its final commit${c.head ? ` ${c.head.slice(0, 7)}` : ''} from a person who did not ${driveOf(c)} it, and the release PR has none at ${r.head.slice(0, 7)} from such a person either`);
    }
  }
  // A commit with no PR, as a PR nobody reviewed: only an approval of the release PR at its head covers it, from a person who is
  // not its author or committer.
  for (const u of r.unattributed.filter((x) => x.writers)) {
    const via = independentOf(r.releaseReviews, u.writers.drivers, r.head);
    if (via.length) viaRelease++;
    else {
      keepLost(via);
      uncovered.push(`commit ${u.sha.slice(0, 7)} came by no pull request (${u.why}; written by ${oneLine(writtenBy(u.writers), 120)}), and the release PR has no approval at ${r.head.slice(0, 7)} from a person who did not write it`);
    }
  }
  const release = independentOf(r.releaseReviews, barred({ drivers: r.releaseDrivers, writers: NOBODY }), r.head);
  if (!release.length) keepLost(release);
  // With the setting on nobody is barred from the release PR, which nobody writes: any person's approval at its head is the one it needs.
  const releaseOpen = may
    ? `the release PR has no person's approval at ${r.head.slice(0, 7)}`
    : `the release PR has no approval at ${r.head.slice(0, 7)} from a person who did not drive it`;
  const coverOpen = `the release PR's approval at ${r.head.slice(0, 7)} by ${release.map((x) => x.login).join(', ')} does not cover ${uncovered.length === 1 ? 'this change' : 'these changes'}: another approval, from a person who did not ${unsure ? 'drive' : drive} ${uncovered.length === 1 ? 'it' : 'them'}, would`;
  // An approval whose giver's permission GitHub would not tell is not counted. When that leaves a rule open, the run says
  // so and fails, rather than wait for an approval that may already be there.
  if (unread.size) problems.push(`could not read the repo permission of ${[...unread.values()].join(', ')}, so ${unread.size === 1 ? 'their approval does' : 'their approvals do'} not count`);
  // What waits: the release PR's own approval, when it has none, and the changes only an approval of it can cover (a commit with
  // no PR among them); the PR must be ready for review before one can come. A merge with no PR is a failure, as is every problem next to it.
  const open = !release.length ? [releaseOpen, ...uncovered] : uncovered.length ? [coverOpen, ...uncovered] : [];
  if (open.length && !problems.length) {
    // `more`: the release PR has an approval that counts and another is what it waits for (the status says so, for the record).
    return { ...waiting(...open.slice(0, 10), ...(open.length > 10 ? [`and ${open.length - 10} more`] : [])), more: release.length > 0 };
  }
  problems.push(...open);
  if (problems.length) return fail(...problems.slice(0, 10), ...(problems.length > 10 ? [`and ${problems.length - 10} more`] : []));
  const n = ownCount + viaRelease;
  const setting = may ? [`releaseApproval: requester in ${r.configFile} on the release branch lets whoever asked for a change approve it; a person who wrote it still cannot, within the limits in docs/how-we-release.md ("What the key cannot see")`] : [];
  return pass(`${n} change${n === 1 ? '' : 's'} and the release PR each have an approval from a person who did not ${drive} them (${ownCount} at their own PR, ${viaRelease} on the release PR; ${release.map((x) => x.login).join(', ')} approved the release)`, ...setting);
}

function notesWhenNeeded(r) {
  if (r.light) return pass('a light release has no release notes: none is required');
  const why = [];
  const level = approvedLevel(r).level;
  if (level === 'major') why.push('its level is major');
  if (r.trailers['Release-Breaking']) why.push(`the facts raised breaking signs (${oneLine(r.trailers['Release-Breaking'], 100)})`);
  for (const c of r.changes.filter((x) => x.merged)) {
    if (c.breakingTitle) why.push(`#${c.number} is marked breaking`);
    if (c.updateNeeds) why.push(`#${c.number} has an Update-Needs line`);
  }
  if (!why.length) return pass('no breaking flag, major level or Update-Needs line: notes are not required');
  if (!r.tag) return fail(...why.map((w) => `needs release notes: ${w}`), 'there is no release tag in the title to find them by');
  const { text: notes, source: notesSource, problem: notesProblem } = r.releaseNotes;
  if (notesProblem) return fail(...why.map((w) => `needs release notes: ${w}`), `the release notes cannot be read: ${notesProblem}`);
  const hasItems = notes !== null && hasNoteItems(notes);
  if (!hasItems) return fail(...why.map((w) => `needs release notes: ${w}`), notesSource === 'body' ? 'the release notes in the release PR\'s body have no item' : `releases/${r.tag}/release-notes.md has no item`);
  return pass(`release notes are there, as needed: ${why.slice(0, 3).join('; ')}${why.length > 3 ? '; ...' : ''}`);
}

function apiLevelRule(r) {
  if (r.light) return pass('a light release has no level: its exported API is not read');
  if (r.first) return pass('a first release has no previous release to compare the API with');
  if (!r.from) return pass('there is no previous release tag to compare the API with');
  // Unreadable release data fails here only for a Go library, whose API it would hold (the kind is read from the release
  // branch's config, as `light` is); for any other kind rule 2 already fails it, and this rule has nothing to read.
  const goLibrary = r.configFile === YAML_FILE && r.config.kind === 'go-library';
  if (r.releaseNotes.problem) {
    return goLibrary ? fail(`the release data cannot be read, so its exported API is not known: ${r.releaseNotes.problem}`)
      : pass('the repo is not a Go library, so its exported API is not read (rule 2 says why the release data cannot be read)');
  }
  if (!r.api) return pass('the facts carry no exported API: not a Go library, or cut before the facts held it');
  const { level, from } = approvedLevel(r);
  const found = apiProblems({ api: r.api, bump: level, fromParts: r.from.parts });
  if (found.length) return fail(...found.map((p) => p.message), `the level is ${level}, from ${from}`);
  const apiSays = apiLevel(r.api, r.from.parts);
  return pass(level ? `the API needs at least a ${apiSays} and the approved level is ${level}` : `the API needs at least a ${apiSays}; there is no approved level yet`);
}

// GitHub's filter pattern for a branch name: `*` matches any run of characters but `/`, `**` any run at all, `?` zero or one of the
// character before it, `+` one or more of it, `[...]` one character of a class; any other character itself.
function branchPattern(pattern) {
  let re = '';
  let atom = null;
  const put = (text, quantifiable = true) => {
    re += text;
    atom = quantifiable ? text : null;
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        put('.*', false);
      } else put('[^/]*', false);
    } else if (c === '?' || c === '+') {
      if (atom === null) put(`\\${c}`);
      else {
        re = re.slice(0, re.length - atom.length) + `(?:${atom})${c}`;
        atom = null;
      }
    } else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end < 0) put('\\[');
      else {
        put(`[${pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`);
        i = end;
      }
    } else put(c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
  }
  return new RegExp(`^${re}$`);
}

const patternList = (v) => (v === undefined || v === null ? [] : (Array.isArray(v) ? v : [v]).map(String));
const matchesAny = (patterns, name) => patterns.some((p) => branchPattern(p).test(name));

// Whether a `push` trigger's branch filter lets a push to `branch` start the workflow. `push` is the trigger's value: null (no
// filter), or a map that may hold `branches`, `branches-ignore`, `tags` and `tags-ignore`.
function pushReaches(push, branch) {
  if (!(push instanceof Map)) return true;
  const only = patternList(push.get('branches'));
  const ignore = patternList(push.get('branches-ignore'));
  const hasBranchFilter = push.has('branches') || push.has('branches-ignore');
  // A push trigger with a tag filter and no branch filter runs for tags alone.
  if (!hasBranchFilter && (push.has('tags') || push.has('tags-ignore'))) return false;
  if (push.has('branches')) {
    // In order; a later `!pattern` takes back what an earlier one matched.
    let matched = false;
    for (const p of only) {
      if (p.startsWith('!')) {
        if (branchPattern(p.slice(1)).test(branch)) matched = false;
      } else if (branchPattern(p).test(branch)) matched = true;
    }
    if (!matched) return false;
  }
  return !(push.has('branches-ignore') && matchesAny(ignore, branch));
}

// The events a workflow's `on:` names, as a Map of event to its value (null for a bare one), in each form GitHub takes: a string, a
// list, a map. Null when `on` is none of them.
function eventsOf(on) {
  if (typeof on === 'string') return new Map([[on, null]]);
  if (Array.isArray(on)) return new Map(on.map((e) => [String(e), null]));
  if (on instanceof Map) return new Map([...on].map(([k, v]) => [String(k), v]));
  return null;
}

// An action a step uses is allowed by a full commit SHA, a local path (`./…`) or a container image (`docker://…`). A job's own `uses:` (a
// called workflow) is not an action and is not read: an org that requires actions pinned to a SHA does not cover it.
const PINNED_ACTION = /^[^\s/@]+\/[^\s/@]+(?:\/[^\s@]*)?@[0-9a-fA-F]{40}$/;
const RETIRED_VERSION_ACTION = /^turbot\/shipyard-workflows\/actions\/ship-version(?:@|$)/;

/**
 * The steps of a workflow's text that use an action not pinned to a full commit SHA, as `{ line, uses, why }`, in document order. `line` is the 1-based
 * line of the `uses:` that holds it , and `why` is the message after `<file>:<line>: `. A job's own `uses:`
 * is never read. Throws what `parseYaml` throws for text that does not parse.
 */
function unpinnedActions(text) {
  parseYaml(text, SHIP_HOOK_PATH); // throws for text that does not parse
  const lineCounter = new YAML.LineCounter();
  const doc = YAML.parseDocument(text, { version: '1.2', uniqueKeys: true, lineCounter });
  // Every `uses` of the document in order, a job's own and a step's: `step` is false for a job's. `line` is the line of the value's node,
  // so line endings, flow style and the same text inside a `run:` block never move it.
  const parsed = [];
  const lineOf = (node) => (node && node.range ? lineCounter.linePos(node.range[0]).line : 1);
  const usesOf = (map, step) => {
    const node = map.get('uses', true);
    if (node && typeof node.value === 'string') parsed.push({ uses: node.value, step, line: lineOf(node) });
  };
  const jobs = doc.get('jobs', true);
  if (YAML.isMap(jobs)) {
    for (const pair of jobs.items) {
      const job = pair.value;
      if (!YAML.isMap(job)) continue;
      usesOf(job, false);
      const steps = job.get('steps', true);
      if (YAML.isSeq(steps)) for (const step of steps.items) if (YAML.isMap(step)) usesOf(step, true);
    }
  }
  const out = [];
  for (const { uses, step, line } of parsed) {
    if (!step || /^(?:\.\/|docker:\/\/)/.test(uses) || PINNED_ACTION.test(uses)) continue;
    const ref = oneLine(uses, 120);
    const ofRef = uses.lastIndexOf('@');
    const why = RETIRED_VERSION_ACTION.test(uses)
      ? `\`${ref}\` is not pinned to a full commit SHA; call the version check as a job instead, \`uses: turbot/shipyard-workflows/.github/workflows/ship-version.yml@v0\`, and have the deploy job read \`needs.version.outputs.*\` (README, "\`ship\`: a service's deploy")`
      : `\`${ref}\` ${ofRef < 0 ? 'names no ref' : `is pinned to \`${oneLine(uses.slice(ofRef + 1), 60)}\`, not a full commit SHA`}, and an org that requires actions pinned to a full commit SHA refuses the run; pin it to the commit the tag points at and keep the tag as a comment (\`<name>@<40-character commit> # <ref>\`)`;
    out.push({ line, uses, why });
  }
  return out;
}

function shipHookTrigger(r) {
  const hook = r.shipHook;
  if (!hook || hook.ship === null) return pass(`the head holds no ${SHIP_HOOK_PATH}: Shipyard starts no ship hook`);
  if (hook.error) return fail(`the head's config does not resolve, so it is not known whether Shipyard starts ${SHIP_HOOK_PATH}: ${oneLine(hook.error, 300)}`);
  if (!shipHookApplies(hook.settings, hook.owned)) {
    return pass(`Shipyard starts no ship hook for this repo (its kind, or a ship or tag it owns, at the head), so its ${SHIP_HOOK_PATH} is its own`);
  }
  const base = String(r.pr.base.ref);
  let on;
  try {
    const doc = parseYaml(hook.ship, SHIP_HOOK_PATH);
    on = doc.get('on');
  } catch (e) {
    return fail(`${SHIP_HOOK_PATH} cannot be read: ${oneLine(e.message, 300)}`);
  }
  const events = eventsOf(on);
  const problems = [];
  if (!events) problems.push(`${SHIP_HOOK_PATH} has no \`on:\` Shipyard can read, so it cannot be started by hand: add \`workflow_dispatch:\``);
  else {
    if (events.has('push') && pushReaches(events.get('push'), base)) {
      problems.push(`${SHIP_HOOK_PATH} also runs on \`push\` to \`${oneLine(base, 60)}\`; Shipyard starts it after the release PR merges, so take the \`push\` trigger out`);
    }
    if (!events.has('workflow_dispatch')) {
      problems.push(`${SHIP_HOOK_PATH} has no \`workflow_dispatch\` trigger, so Shipyard could not start it after the release PR merges: add \`workflow_dispatch:\``);
    }
  }
  for (const u of unpinnedActions(hook.ship)) problems.push(`${SHIP_HOOK_PATH}:${u.line}: ${u.why}`);
  return problems.length ? fail(...problems.slice(0, 10))
    : pass(`${SHIP_HOOK_PATH} starts on \`workflow_dispatch\`, no \`push\` reaches ${oneLine(base, 60)} and every action is pinned to a full commit SHA`);
}

// Rule 13: an npm package's package.json, as npm's trusted publishing with provenance needs it. Judged for a head whose config says
// `kind: npm-package`; every other kind passes.
function npmPackage(r) {
  const head = r.atHead;
  if (!head || head.error) {
    // Rule 12 fails a head config that does not resolve when the head holds a ship.yml; with none it passes, so this rule fails it.
    if (r.shipHook && r.shipHook.ship !== null && r.shipHook.error) return pass('the head\'s config does not resolve, which rule 12 fails');
    return fail(`the head's config does not resolve, so it is not known whether this is an npm package: ${oneLine(head ? head.error : 'not read', 300)}`);
  }
  if (head.kind !== 'npm-package') return pass('the head\'s kind is not an npm package: it has no package.json to publish');
  if (head.pkg === null) {
    return fail('the head has no package.json at its root: an npm package publishes the one it has, so add it with a `name` and a `repository`');
  }
  let pkg;
  try {
    // npm reads a package.json that starts with a byte order mark, so this does too.
    pkg = JSON.parse(head.pkg.replace(/^\uFEFF/, ''));
  } catch (e) {
    return fail(`package.json does not parse as JSON: ${oneLine(e.message, 200)}`);
  }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) return fail('package.json is not a JSON object: it must hold `name` and `repository`');
  const problems = [];
  if (pkg.name === undefined) problems.push('package.json has no `name`: give the package its npm name');
  else if (!npmName(pkg.name)) problems.push(`package.json \`name\` is ${oneLine(JSON.stringify(pkg.name), 80)}, which npm does not take for a package: use a lowercase, URL-safe name with an optional \`@scope/\``);
  if (pkg.private === true) problems.push('package.json has `"private": true`, which npm will not publish: take it out');
  const named = repositoryOf(pkg);
  const fix = `set \`"repository": {"type": "git", "url": "git+https://github.com/${r.repo}.git"}\`: npm's provenance needs it to match the repo that publishes`;
  if (pkg.repository === undefined) problems.push(`package.json has no \`repository\`: ${fix}`);
  else if (named === null) problems.push(`package.json \`repository\` is ${oneLine(JSON.stringify(pkg.repository), 120)}, which names no GitHub repo: ${fix}`);
  else if (named.toLowerCase() !== String(r.repo).toLowerCase()) problems.push(`package.json \`repository\` names ${oneLine(named, 80)}, not ${r.repo}: ${fix}`);
  return problems.length ? fail(...problems)
    : pass(`package.json is \`${oneLine(pkg.name, 80)}\`, public, and names ${r.repo} as its repository`);
}

// Whether a `push` trigger runs for a tag. `push` is the trigger's value: null (no filter: every branch and tag), or a map. A `tags`
// filter runs for a tag when a pattern after its last `!**` (which takes back every tag before it) names one; a `tags-ignore` runs for
// every tag it does not ignore, so for none when it holds `**`, the one pattern that matches every tag (`*` stops at a `/`). With no
// tag filter, one on branches runs for no tag, and one on neither (paths alone) runs for every tag.
function pushReachesTags(push) {
  if (!(push instanceof Map)) return true;
  if (push.has('tags')) {
    const tags = patternList(push.get('tags'));
    return tags.slice(tags.lastIndexOf('!**') + 1).some((p) => !p.startsWith('!'));
  }
  if (push.has('tags-ignore')) return !patternList(push.get('tags-ignore')).includes('**');
  return !(push.has('branches') || push.has('branches-ignore'));
}

// The fixed files every repo holds, each with the sha256 of its canonical text, docs/canonical/<name> in turbot/shipyard, as
// `current`, and of the text before its last edit as `previous`, or null for none. That folder is not published, so the digests are
// kept here, and test/terraform-provider-kind.test.js holds `current` to it byte for byte, `previous` to the copy it keeps of the
// older text in docs/canonical/previous/, and both to git: `previous` is the digest of docs/canonical/<name> before its last
// change, as `develop` held the texts (#1249). A null `previous` is for an edit that closes a hole, so the older text must stop passing: it
// carries `noPrevious`, the digest of the text it refuses (the one before the last change, so the next edit makes it stale) and
// why. `shipyard-release.yml`'s previous text is the one of 16 Dec (#1215), which passes the signing key under the old Terraform
// names; the router still declares them and the sign job falls back to them (#1262). The text before that passes no signing key, so
// a provider on it would pass this rule and then fail its sign job after the release PR merged: it is neither, and is read.
// `shipyard-release.yml`'s `push` on tags is Shipyard's own router, which runs nothing of a provider's on a tag, and it passes the
// provider's key to the router's sign job; `shipyard-pr.yml` calls Shipyard's PR check. Rule 14 passes over a fixed file only when
// its bytes are one of the two texts: an edited one is read as any other workflow (#1233). The previous text passes too, so an edit
// to a canonical file does not stop every provider's release until each repo copies the new text in (#1241). An edit moves
// `current` to `previous` and puts the new text's digest in `current`, in the same PR, or sets `previous` to null with a
// `noPrevious` for the text it refuses. An optional `before` says what a repo on the previous text does before it copies the
// current one in, and the pass names it; the test pins it to the previous digest it was written for, so the next edit rewrites or drops it.
const FIXED_CANONICAL = new Map([
  ['.github/workflows/shipyard-release.yml', {
    current: 'baa5a189e3902424c4a93025dd29ee6524f1b7be52c6067122b55d5c06df1097',
    previous: '6d20e58df0eaed172f407c407c8a6fe8123d89e3a5a3bdf7bcffdb295485bc4a',
    before: `first set RELEASE_SIGNING_KEY and RELEASE_SIGNING_PASSPHRASE in the \`release\` environment, from the same key and passphrase as TERRAFORM_PROVIDER_GPG_PRIVATE_KEY and TERRAFORM_PROVIDER_GPG_PASSPHRASE: the current text passes the key only as RELEASE_SIGNING_KEY and RELEASE_SIGNING_PASSPHRASE`,
  }],
  ['.github/workflows/shipyard-pr.yml', {
    current: '8e127c4a4dee291c9a7ee4667896ecca72c65712a35f9c89123ddf127c134c3a',
    previous: '0f66c463eee7ebd843e30400d33965dbafd405dbd913e265be4176620168a744',
  }],
]);
// Which canonical text of `file` `text` is, `current` or `previous`, by `table`; null when it is neither, or `file` is no fixed file.
function canonicalAge(table, file, text) {
  const known = table.get(file);
  if (!known) return null;
  const digest = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  if (digest === known.current) return 'current';
  return known.previous && digest === known.previous ? 'previous' : null;
}
// The environment that holds a provider's signing key and passphrase (THREAT-MODEL.md item 25). GitHub takes an environment's
// name without regard to case.
const KEY_ENVIRONMENT = 'release';
// The secret in that environment that holds the key: its name by job, or the Terraform name a provider set up before #1262 still
// holds until the owner's sweep moves it.
const KEY_SECRET = 'RELEASE_SIGNING_KEY (or the older TERRAFORM_PROVIDER_GPG_PRIVATE_KEY)';
// The events besides `push` that reach a provider's release, each with what starts it: `create` on any new tag or branch (it takes
// no filter), `release` on a release of one, and `workflow_run` on a run of another workflow, the release's own included, which
// runs with the repo's secrets once the tag exists (#1233).
const TAG_EVENTS = new Map([
  ['create', 'which every new tag starts'],
  ['release', 'which a release of a new tag starts'],
  ['workflow_run', 'which a run of another workflow starts, the release\'s own included, with the repo\'s secrets once the tag exists'],
]);
// The one outside workflow a provider's own job may call, at the one ref: Shipyard's published router at `v0`, the tag each Shipyard
// release moves. The router runs a provider's flows, its sign job among them, so a provider needs no other of Shipyard's workflows;
// one called directly (`terraform-provider-ship.yml`, whose sign job reads the `release` environment) fails (#1241).
const SHIPYARD_WORKFLOWS = 'turbot/shipyard-workflows';
const SHIPYARD_ROUTER = '.github/workflows/router.yml';
const SHIPYARD_REF = 'v0';
const SHIPYARD_CALL = `${SHIPYARD_WORKFLOWS}/${SHIPYARD_ROUTER}@${SHIPYARD_REF}`;

// The 1-based line of the node at `jobs.<keys>` in a workflow's text, or 1 when it cannot be found.
function jobLines(text) {
  const lineCounter = new YAML.LineCounter();
  const doc = YAML.parseDocument(text, { version: '1.2', uniqueKeys: true, lineCounter });
  return (...keys) => {
    const node = doc.getIn(['jobs', ...keys], true);
    return node && node.range ? lineCounter.linePos(node.range[0]).line : 1;
  };
}

/**
 * Each job of a workflow's text that names the provider's key environment, as `{ line, why }`, in document order: a job-level
 * `environment: release` or `environment: {name: release}`, in any case, or one named by an expression (`${{ … }}`), which could be
 * `release`. `line` is the 1-based line of the `environment` value. Throws what `parseYaml` throws for text that does not parse.
 * @param {string} text the workflow's text
 * @param {string} file its path, for a parse error
 */
function keyEnvironmentJobs(text, file) {
  const jobs = parseYaml(text, file).get('jobs');
  if (!(jobs instanceof Map)) return [];
  const lineAt = jobLines(text);
  const out = [];
  for (const [id, job] of jobs) {
    if (!(job instanceof Map) || !job.has('environment')) continue;
    const env = job.get('environment');
    const named = env instanceof Map ? env.get('name') : env;
    if (typeof named !== 'string') continue;
    const at = env instanceof Map ? lineAt(id, 'environment', 'name') : lineAt(id, 'environment');
    const jobName = oneLine(String(id), 60);
    if (named.trim().toLowerCase() === KEY_ENVIRONMENT) {
      out.push({ line: at, why: `job \`${jobName}\` names the \`${KEY_ENVIRONMENT}\` environment, which holds the provider's signing key: only Shipyard's sign job may read it, so take the environment out of that job or remove the workflow` });
    } else if (named.includes('${{')) {
      out.push({ line: at, why: `job \`${jobName}\` names its environment by an expression, \`${oneLine(named, 80)}\`, which could be \`${KEY_ENVIRONMENT}\`, the environment that holds the provider's signing key: name the environment in plain text, never \`${KEY_ENVIRONMENT}\`` });
    }
  }
  return out;
}

/**
 * Each job of a workflow's text that calls a reusable workflow the rule does not read, as `{ line, why }`, in document order. A
 * called workflow's jobs run in the caller's repo, with its environments, so one of them that names `release` reads the provider's
 * key (#1233). A job may call a workflow file of the head's own (`./.github/workflows/<file>`), which the rule reads as well, or
 * Shipyard's published router at `v0`; any other `uses:` fails, the repo's own workflows at another ref and Shipyard's other
 * workflows included (#1241). Throws what `parseYaml` throws for text that does not parse.
 * @param {string} text the workflow's text
 * @param {string} file its path, for a parse error
 * @param {Set<string>} own the paths of the head's workflow files the rule reads
 */
function calledWorkflowJobs(text, file, own) {
  const jobs = parseYaml(text, file).get('jobs');
  if (!(jobs instanceof Map)) return [];
  const lineAt = jobLines(text);
  const out = [];
  for (const [id, job] of jobs) {
    if (!(job instanceof Map) || !job.has('uses')) continue;
    const uses = job.get('uses');
    const called = typeof uses === 'string' ? uses.trim() : '';
    if (called.startsWith('./') && own.has(called.slice(2))) continue;
    const outside = /^([^/\s]+\/[^/\s]+)\/(\.github\/workflows\/[^/@\s]+)@(\S+)$/.exec(called);
    const shipyards = outside !== null && outside[1].toLowerCase() === SHIPYARD_WORKFLOWS;
    if (shipyards && outside[2] === SHIPYARD_ROUTER && outside[3] === SHIPYARD_REF) continue;
    const jobName = oneLine(String(id), 60);
    const shown = oneLine(typeof uses === 'string' ? uses : JSON.stringify(uses), 120);
    let why;
    if (called.startsWith('./')) {
      why = `job \`${jobName}\` calls \`${shown}\`, which is not a workflow file of the head's \`.github/workflows/\`, so what its jobs do is not known: call a workflow file of the repo's own folder, or none`;
    } else if (shipyards) {
      why = `job \`${jobName}\` calls \`${shown}\`, a Shipyard workflow other than its router at \`${SHIPYARD_REF}\`, whose jobs run here and could name the \`${KEY_ENVIRONMENT}\` environment that holds the provider's signing key: a provider calls Shipyard only through the fixed \`shipyard-release.yml\`, which calls \`${SHIPYARD_CALL}\`, so remove the job`;
    } else {
      why = `job \`${jobName}\` calls \`${shown}\`, a workflow from outside the repo or at another ref, whose jobs run here and could name the \`${KEY_ENVIRONMENT}\` environment that holds the provider's signing key: call only the repo's own workflow files, or Shipyard's router at \`${SHIPYARD_REF}\` (\`${SHIPYARD_CALL}\`)`;
    }
    out.push({ line: lineAt(id, 'uses'), why });
  }
  return out;
}

// The line of event `name` in a workflow's `on:`, in each form GitHub takes, or 1 when it cannot be found.
function eventLine(text, name) {
  const lineCounter = new YAML.LineCounter();
  const doc = YAML.parseDocument(text, { version: '1.2', uniqueKeys: true, lineCounter });
  const on = doc.get('on', true);
  let node = null;
  if (YAML.isMap(on)) node = (on.items.find((p) => p.key && String(p.key.value) === name) || {}).key;
  else if (YAML.isSeq(on)) node = on.items.find((n) => n && String(n.value) === name);
  else node = on;
  return node && node.range ? lineCounter.linePos(node.range[0]).line : 1;
}

// Rule 14: a Terraform provider's release, and its signing key, are Shipyard's alone. The key lives only in the `release` environment,
// and a workflow of the repo's that also ran on a new tag (an old goreleaser release workflow, on a tag push, a `create` or a
// `release`), or after another workflow's run (`workflow_run`), would build and publish a second release beside it, or reach for the
// key; a workflow that names the `release` environment, or calls one from outside the repo that could, can read the key on any
// branch the environment allows. Every workflow file of the head is read, and one that cannot be read fails, as does a
// `.github/workflows` that is not a plain folder; the two fixed files are passed over only when they are Shipyard's current or
// previous canonical text by `table`, and the pass says which each is. Judged when the release branch's config or the head's says
// `kind: terraform-provider`, so a head that changes the kind away is still read (#1241), and for a repo with a tag it released
// as a provider whatever its kind now, since its `release` environment may still hold the key: one release that changes the kind
// away and a later one that adds a workflow naming `release` are still read, and its problems name the key (#1249). A repo whose
// tags git cannot read fails, as it is not known whether it holds the key. Every other repo passes.
const tagPushWorkflowsFor = (table) => (r) => {
  const head = r.atHead;
  if (!head || head.error) return pass('the head\'s config does not resolve, which rule 13 fails');
  const provider = head.kind === PROVIDER_KIND || head.baseKind === PROVIDER_KIND;
  if (!provider && head.providerTagError) {
    return fail(`the repo's tags cannot be read, so it is not known whether it released as a Terraform provider, whose \`${KEY_ENVIRONMENT}\` environment may still hold ${KEY_SECRET}: ${oneLine(head.providerTagError, 200)}`);
  }
  if (!provider && !head.providerTag) {
    return pass('neither the head\'s kind nor the release branch\'s is a Terraform provider, and no tag of the repo was released as one');
  }
  // Read for its history alone: the line every result of it starts with.
  const dropped = provider ? null
    : `${oneLine(head.providerTag, 120)} released this repo as a Terraform provider and its kind is now ${head.kind ? `\`${oneLine(head.kind, 40)}\`` : 'unset'}, so its \`${KEY_ENVIRONMENT}\` environment may still hold ${KEY_SECRET}, the provider's signing key, which the release check cannot see: its workflows are held to this rule as a provider's are`;
  const files = head.workflows || [];
  const own = new Set(files.map((f) => f.file));
  const problems = [];
  const carried = dropped ? [dropped] : [];
  for (const { file, text, error } of files) {
    const name = oneLine(file, 120);
    const unread = (why) => `${name} cannot be read, so it is not known whether it runs on a new tag or reaches the \`${KEY_ENVIRONMENT}\` environment: ${oneLine(why, 200)}`;
    if (error !== undefined) {
      problems.push(unread(error));
      continue;
    }
    const canonical = `docs/canonical/${path.posix.basename(file)} in turbot/shipyard`;
    const age = canonicalAge(table, file, text);
    if (age === 'current') {
      carried.push(`${name} is Shipyard's current canonical text`);
      continue;
    }
    if (age === 'previous') {
      const { before } = table.get(file);
      carried.push(`${name} is Shipyard's previous canonical text, which passes until the next edit to the canonical file: ${before ? `${before}; then ` : ''}copy in the current text (${canonical}) byte for byte`);
      continue;
    }
    const found = [];
    try {
      const events = eventsOf(parseYaml(text, file).get('on'));
      if (events && events.has('push') && pushReachesTags(events.get('push'))) {
        found.push(`${name} runs on a tag push: Shipyard builds, signs and publishes a provider's release, so remove that workflow or take tags out of its \`push\` trigger`);
      }
      for (const [event, starts] of TAG_EVENTS) {
        if (!events || !events.has(event)) continue;
        found.push(`${name}:${eventLine(text, event)}: runs on \`${event}\`, ${starts}: Shipyard builds, signs and publishes a provider's release, so remove that workflow or take the \`${event}\` trigger out`);
      }
      for (const { line, why } of [...keyEnvironmentJobs(text, file), ...calledWorkflowJobs(text, file, own)].sort((a, b) => a.line - b.line)) {
        found.push(`${name}:${line}: ${why}`);
      }
    } catch (e) {
      found.splice(0, found.length, unread(e.message));
    }
    if (found.length && table.has(file)) {
      problems.push(`${name} is not Shipyard's canonical text (${canonical}), so it is read as any other workflow: copy in the canonical text byte for byte`);
    }
    problems.push(...found);
  }
  if (problems.length && dropped) problems.unshift(dropped);
  return problems.length ? fail(...problems.slice(0, 10))
    : pass(`every workflow file was read, and none but a fixed file that is Shipyard's canonical text runs on a new tag or after another workflow's run, names the \`${KEY_ENVIRONMENT}\` environment, or calls a workflow from outside the repo but Shipyard's router at \`${SHIPYARD_REF}\``, ...carried);
};
const tagPushWorkflows = tagPushWorkflowsFor(FIXED_CANONICAL);

const RULES = {
  'automation-branch': automationBranch,
  version,
  'tested-build': testedBuild,
  'after-the-cut': afterTheCut,
  'contains-base': containsBase,
  'older-lines': olderLines,
  'own-dependencies': ownDependencies,
  siblings,
  'independent-approval': independentApproval,
  'notes-when-needed': notesWhenNeeded,
  'api-level': apiLevelRule,
  'ship-hook-trigger': shipHookTrigger,
  'npm-package': npmPackage,
  'tag-push-workflows': tagPushWorkflows,
};

// Every rule, in order. A fork's PR is only rule 1: nothing else of it is read.
function evaluate(r) {
  return CHECKS.map(([id, title], i) => {
    if (r.fork && id !== 'automation-branch') return { n: i + 1, id, title, ok: false, detail: ['not run: the head is not a branch of this repo'] };
    return { n: i + 1, id, title, ...RULES[id](r) };
  });
}

module.exports = {
  CHECKS, RULES, FIXED_CANONICAL, tagPushWorkflowsFor, gather, readHead, evaluate, unpinnedActions, lineOf, parseLevelComment, trailersOf, notesTitleProblem, withoutSection, goModDeps, packageJsonDeps, readVersionFile,
};
