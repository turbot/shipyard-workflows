'use strict';

// The module and package prefixes of a repo's own products: `ownDependencies` in its config, else
// `github.com/<owner>/` and `@<owner>/`. The release check (rule 7) reads the list to judge each own
// dependency is a released version; the start reads it to count a bump of one as a change that ships,
// and the facts read it to give the prep each bumped library's CHANGELOG entries.

const { git } = require('./release-git');

/**
 * @param {string} repo `<owner>/<name>`
 * @param {object} [config] the repo's parsed config
 * @returns {string[]} the prefixes; a malformed `ownDependencies` (the config check reports it) falls back to the default
 */
function ownPrefixesOf(repo, config = {}) {
  const owner = String(repo).split('/')[0];
  const set = config && config.ownDependencies;
  if (Array.isArray(set) && set.every((p) => typeof p === 'string' && p.trim())) return set;
  return [`github.com/${owner}/`, `@${owner}/`];
}

const isOwnDependency = (name, prefixes) => prefixes.some((p) => String(name).toLowerCase().startsWith(p.toLowerCase()));

// The module or package a changed line of a `go.mod` or `package.json` names, and the version it requires, or null: a
// `require` line of a go.mod or a line of its require block (`<module> <version>`), a `replace` line (`<module> => ...`,
// no version: what it points at is not a release of the module), a `"<name>": "<range>"` entry of a package.json (the
// version is the first X.Y.Z of the range, null for a range with none, such as `workspace:*`).
function dependencyOfLine(file, text) {
  const line = text.replace(/\/\/.*$/, '').trim();
  if (file.endsWith('go.mod')) {
    const m = /^(?:(?:require|replace)\s+)?([^\s()=]+)(?:\s+(=>)?\s*(\S+)?)?/.exec(line);
    if (!m) return null;
    const replaced = /^replace\s/.test(line) || /=>/.test(line);
    const version = !replaced && m[3] && /^v\d+\.\d+\.\d+\S*$/.test(m[3]) ? m[3] : null;
    return { name: m[1], version };
  }
  const m = /^"([^"]+)"\s*:\s*("([^"]*)")?/.exec(line);
  if (!m) return null;
  const v = m[3] !== undefined ? /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(m[3]) : null;
  return { name: m[1], version: v ? v[0] : null };
}

/**
 * The own products a commit's go.mod and package.json lines add, drop or change a requirement on, against its first
 * parent: each `{ name, from, to }`, `from` the version a removed line required and `to` the one an added line requires
 * (null when no such line names one), one entry for each name and pair of versions, sorted by name. `vendor/`,
 * `node_modules/` and `testdata/` are not read, as the release check does not, nor is a file the commit deletes. A
 * root commit changes none.
 *
 * Any other failure (a file the partial clone cannot fetch) throws: reading nothing would count an own-library bump as
 * a third-party one, and the start would skip the release with a false reason.
 */
function ownDependencyChanges(dir, sha, prefixes) {
  if (git(dir, ['rev-parse', '--verify', '--quiet', `${sha}^1`], { allowFail: true }) === null) return [];
  const diff = git(dir, ['diff', '--no-renames', '-U0', '--no-color', `${sha}^1`, sha, '--', ':(glob)**/go.mod', ':(glob)**/package.json']);
  // Per file and name: the version the old lines required and the one the new lines require.
  const seen = new Map();
  let file = null;
  for (const raw of diff.split('\n')) {
    const header = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(raw);
    if (header) {
      file = header[1] && !/(^|\/)(node_modules|vendor|testdata)\//.test(header[1]) ? header[1] : null;
      continue;
    }
    if (/^--- /.test(raw)) continue;
    if (!file || !/^[+-]/.test(raw)) continue;
    const dep = dependencyOfLine(file, raw.slice(1));
    if (!dep || !isOwnDependency(dep.name, prefixes)) continue;
    const key = `${file}\0${dep.name}`;
    const entry = seen.get(key) || { name: dep.name, from: null, to: null };
    if (dep.version) entry[raw[0] === '-' ? 'from' : 'to'] = dep.version;
    seen.set(key, entry);
  }
  const out = new Map();
  for (const e of seen.values()) out.set(`${e.name}\0${e.from}\0${e.to}`, e);
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.to).localeCompare(String(b.to)));
}

// The names of the own products a commit bumps: what the start counts.
const ownDependenciesBumped = (dir, sha, prefixes) => [...new Set(ownDependencyChanges(dir, sha, prefixes).map((c) => c.name))].sort();

module.exports = {
  ownPrefixesOf, isOwnDependency, dependencyOfLine, ownDependencyChanges, ownDependenciesBumped,
};
