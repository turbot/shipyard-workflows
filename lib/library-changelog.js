'use strict';

// What a bumped library of ours changed: for each own-module bump a PR of the range makes (lib/own-dependencies.js),
// the library's CHANGELOG.md entries after the old version, up to and including the new one, read from the library's
// repo at the new version's tag. The facts carry them as the PR's `ownBumps`, so the prep judges the bump from what the
// library says it changed (docs/prep-file.md#a-bump-of-our-own-library). The entries are data the prep reads, never run.

const { GitHubError } = require('./github');
const { ownDependencyChanges } = require('./own-dependencies');
// Semver order (a prerelease comes before its release), as publish orders its versions.
const { compareVersions } = require('./publish');

const MAX_ENTRIES = 30;
const MAX_ENTRY_CHARS = 4000;
const VERSION = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/;
// A CHANGELOG heading that names a version: `## v1.6.0 [2024-10-02]`, `## [0.41.1] - 2026-12-02`, `### 1.2.0`.
const HEADING = /^(#{1,6})\s+\[?(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?(?=[\s\]]|$)/;

// A version as `compareVersions` takes it, `X.Y.Z` or `X.Y.Z-<pre>` with no `v` or build part, or null for one that is not.
function parseVersion(s) {
  const m = VERSION.exec(String(s));
  return m ? m[1] : null;
}

/**
 * Where a module's CHANGELOG is: `{ repo, tags, file }`, or null for a name that is not a GitHub module path or an
 * `@<owner>/<name>` package. A Go module in a folder of its repo is tagged `<folder>/<version>` and keeps its files
 * there; a `/vN` at the end is its major version, not a folder. A package is tagged `v<version>`, else `<version>`.
 */
function sourceOf(name, version) {
  let m = /^github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)((?:\/[A-Za-z0-9_.~-]+)*)$/i.exec(name);
  if (m) {
    const folder = m[3].replace(/^\//, '').replace(/(^|\/)v\d+$/, '');
    return { repo: `${m[1]}/${m[2]}`, tags: [folder ? `${folder}/${version}` : version], file: folder ? `${folder}/CHANGELOG.md` : 'CHANGELOG.md' };
  }
  m = /^@([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(name);
  if (m) return { repo: `${m[1]}/${m[2]}`, tags: [`v${version.replace(/^v/, '')}`, version.replace(/^v/, '')], file: 'CHANGELOG.md' };
  return null;
}

/**
 * The entries of a CHANGELOG after `from`, up to and including `to`, newest first as the file lists them: each
 * `{ version, text }`, the text the lines under the version's heading up to the next heading of its level or higher.
 */
function entriesBetween(text, from, to) {
  const lo = parseVersion(from);
  const hi = parseVersion(to);
  const sections = [];
  let open = null;
  for (const line of String(text).split(/\r?\n/)) {
    const heading = /^(#{1,6})\s/.exec(line);
    if (heading && open && heading[1].length <= open.level) open = null;
    const v = HEADING.exec(line);
    if (v) {
      open = { level: v[1].length, version: v[2], lines: [] };
      sections.push(open);
      continue;
    }
    if (open) open.lines.push(line);
  }
  return sections
    .filter((s) => {
      const p = parseVersion(s.version);
      return p && compareVersions(p, lo) > 0 && compareVersions(p, hi) <= 0;
    })
    .map((s) => ({ version: s.version, text: s.lines.join('\n').trim() }));
}

/**
 * The `ownBumps` of one PR: for each own product its commit bumps, `{ module, from, to, repo, tag, entries, why }`.
 * `entries` is null when they were not read, and `why` then says why; `why` also says when the CHANGELOG holds no
 * entry in the range. A library that is private while the product repo is public is not read: the facts of a public
 * repo are public. A file GitHub does not have (404) or will not give this token (403) is a `why`; any other failure
 * to reach GitHub stops the facts.
 *
 * @param {object} opts
 * @param {string} opts.dir the product checkout
 * @param {boolean} opts.productPrivate whether the product repo is private
 * @param {string} opts.commit the commit the PR came in
 * @param {string[]} opts.prefixes the repo's own prefixes (lib/own-dependencies.js)
 * @param {object} opts.github lib/github.js client
 * @param {Map} [opts.cache] shared across the range's PRs, so each library and tag is read once
 */
async function ownBumpsOf({ dir, productPrivate, commit, prefixes, github, cache = new Map() }) {
  const out = [];
  for (const c of ownDependencyChanges(dir, commit, prefixes)) {
    const bump = { module: c.name, from: c.from, to: c.to, repo: null, tag: null, entries: null, why: null };
    out.push(bump);
    if (!c.from || !c.to) {
      bump.why = !c.from && !c.to ? 'the changed lines name no version' : !c.from ? 'a new requirement, with no old version to read from' : 'the requirement is dropped';
      continue;
    }
    const [lo, hi] = [parseVersion(c.from), parseVersion(c.to)];
    if (!lo || !hi) {
      bump.why = 'a version is not X.Y.Z';
      continue;
    }
    if (compareVersions(hi, lo) <= 0) {
      bump.why = compareVersions(hi, lo) === 0 ? 'the version did not change' : 'a move back to an older version';
      continue;
    }
    const source = sourceOf(c.name, c.to);
    if (!source) {
      bump.why = 'not a github.com module or an @<owner>/ package, so its repo is not known';
      continue;
    }
    bump.repo = source.repo;
    const [owner, name] = source.repo.split('/');
    const visKey = `visibility\0${source.repo}`;
    if (!cache.has(visKey)) cache.set(visKey, await github.repoVisibility(owner, name));
    const visibility = cache.get(visKey);
    if (visibility === 'not-found') {
      bump.why = `${source.repo} cannot be seen with this token`;
      continue;
    }
    if (visibility !== 'public' && !productPrivate) {
      bump.why = `${source.repo} is private and this repo is public, so its entries are left out of the facts`;
      continue;
    }
    let found = null;
    for (const tag of source.tags) {
      const key = `file\0${source.repo}\0${tag}\0${source.file}`;
      if (!cache.has(key)) {
        let text;
        try {
          text = await github.getFileText(source.repo, source.file, tag);
        } catch (e) {
          if (!(e instanceof GitHubError) || e.status !== 403) throw e;
          text = null;
        }
        cache.set(key, text);
      }
      if (cache.get(key) !== null) {
        found = { tag, text: cache.get(key) };
        break;
      }
    }
    if (!found) {
      bump.tag = source.tags[0];
      bump.why = `no ${source.file} in ${source.repo} at ${source.tags.join(' or ')}`;
      continue;
    }
    bump.tag = found.tag;
    const all = entriesBetween(found.text, c.from, c.to);
    bump.entries = all.slice(0, MAX_ENTRIES).map((e) => (e.text.length > MAX_ENTRY_CHARS ? { version: e.version, text: `${e.text.slice(0, MAX_ENTRY_CHARS)}…`, cut: true } : e));
    if (all.length > MAX_ENTRIES) bump.why = `the newest ${MAX_ENTRIES} of ${all.length} entries`;
    else if (!all.length) bump.why = `${source.file} at ${found.tag} has no entry after ${c.from} up to ${c.to}`;
  }
  return out;
}

module.exports = {
  ownBumpsOf, entriesBetween, sourceOf, parseVersion, compareVersions,
};
