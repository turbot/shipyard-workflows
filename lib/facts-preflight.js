'use strict';

// `shipyard facts --area <area>`: the first prep's checks, made before the repo's `release_area` property is set.
//
// `lib/facts-command.js` runs the same reads and refusals the first prep would (GitHub is only read), treating the repo as in the
// area given, and collects every refusal instead of stopping at the first. This file holds the parts that are the preflight's
// own: what makes a flag a refusal, the CHANGELOG headings a cut would collide with, and the report. Nothing is written.

const { git } = require('./release-git');
const { headingFor } = require('./changelog');

// The flag the first prep's lint (`lint-prep`, rule `pr-no-changelog-line`) refuses: a PR that ships and has no single valid
// `Changelog:` line. Every other flag is for the prep run to answer, so it is told and refuses nothing. A light release has no prep
// file and so no lint, and its PRs need no line: the flag is told there and refuses nothing.
const REFUSING_FLAG = /^no-changelog-line-\d+$/;

/**
 * The CHANGELOG sections a cut would collide with. `cut` refuses a version whose heading the file already holds
 * (`insertSection`, "already has a section for"), and the facts name the version each level would make, so a heading for one
 * of them (a `## 1.15.0 (Unreleased)` section, say) is refused for that level. A light release writes no section, and a repo whose
 * file is missing has nothing to collide with.
 * @param {{dir: string, sha: string, facts: object, file: string}} opts
 * @returns {string[]} one message for each version, naming the levels that make it
 */
function changelogCollisions({ dir, sha, facts, file }) {
  if (facts.profile === 'light') return [];
  const text = git(dir, ['show', `${sha}:${file}`], { allowFail: true });
  if (text === null) return [];
  const made = new Map();
  const add = (version, level) => made.set(version, [...(made.get(version) || []), level]);
  if (facts.firstRelease) add(facts.firstRelease.version, 'first release');
  for (const [level, version] of Object.entries(facts.versions || {})) add(version, level);
  const out = [];
  for (const [version, levels] of made) {
    if (headingFor(version).test(text)) {
      out.push(`${file} at ${sha.slice(0, 7)} already has a section for ${version}, the version a ${levels.join(' or ')} release would make: the cut refuses a version already in the file, so a prep at that level would be refused. Rename or remove that heading on the work branch before the first prep.`);
    }
  }
  return out;
}

/**
 * What the first prep would be refused for, in the facts: each flag that `lint-prep` refuses outright.
 * @param {object} facts
 * @returns {string[]}
 */
function refusingFlags(facts) {
  if (facts.profile === 'light') return [];
  return facts.flags.filter((f) => REFUSING_FLAG.test(f.id)).map((f) => `${f.id}: ${f.why}`);
}

/**
 * Prints the preflight and returns its exit code: 0 when the first prep would pass, 1 when it would be refused, 2 when the facts
 * could not be made at all (their own error follows, as `facts` prints it).
 * @param {{out: {write: Function}, err: {write: Function}, repo: string, area: string, refusals: string[], facts: object|null, notMade: string|null}} opts
 */
function report({ out, err, repo, area, refusals, facts, notMade }) {
  const refused = [...refusals];
  if (facts) refused.push(...refusingFlags(facts));
  for (const r of refused) err.write(`shipyard facts: refused: ${r}\n`);
  if (facts) {
    out.write(`Preflight of ${repo} as in area ${area}: ${facts.prs.length} PRs from ${facts.range.from} to ${facts.range.to.slice(0, 7)}, ${facts.flags.length} flags.\n`);
    for (const f of facts.flags) out.write(`flag ${f.id}: ${f.why}\n`);
  }
  if (notMade !== null) err.write(`shipyard facts: ${notMade}\n`);
  const summary = `${refused.length} refusal${refused.length === 1 ? '' : 's'}${notMade !== null ? ', and the facts could not be made' : ''}`;
  if (!refused.length && notMade === null) {
    out.write(`Preflight passed: the first prep would not be refused. Nothing was written to GitHub or to the repo; set release_area to ${area} when ready.\n`);
    return 0;
  }
  out.write(`Preflight failed: ${summary}. Nothing was written to GitHub or to the repo.\n`);
  return notMade !== null ? 2 : 1;
}

module.exports = { changelogCollisions, refusingFlags, report };
