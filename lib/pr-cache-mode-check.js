'use strict';

// The check of a PR that changes a repo's candidate test, `.github/workflows/test-candidate.yml`: the file must set
// `cache-mode: none` at its top, and no job may set another mode, so the test's run uses no Actions cache.
//
// It fails `shipyard/changelog-line` only for a PR that changes the file, so a repo that has not added the setting yet keeps
// every other PR green, and is told the day it next edits its test. The PR's copy is read through the API as data, at the head
// commit; it is never checked out and never run. A PR that removes the test is not checked: with no test, nothing runs.

const YAML = require('../vendor/yaml');
const { CheckError } = require('./changelog-line');
const { whatChanged, headRepoOf } = require('./pr-config-check');

const FILE = '.github/workflows/test-candidate.yml';
const RULE = 'cache-mode';
const NAME = 'test-candidate.yml';
const problem = (message) => ({ rule: RULE, message });

const OPEN = `${NAME} must set \`cache-mode: none\` at the top of the file, beside \`permissions:\`, so the run uses no Actions cache.`;

/**
 * What is wrong with a candidate test's text, as messages: an empty list when it sets `cache-mode: none` at its top and no
 * job sets another mode. The value must be the literal `none`: an expression could open the cache.
 * @param {string} text  the workflow file
 * @returns {string[]}
 */
function cacheModeProblems(text) {
  let doc;
  try {
    doc = YAML.parse(text, { version: '1.2', uniqueKeys: true, maxAliasCount: 20 });
  } catch (e) {
    return [`${NAME} cannot be read as YAML (${String(e.message).split('\n')[0]}), so it cannot be shown to set \`cache-mode: none\`.`];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [`${NAME} is not a workflow, so it cannot be shown to set \`cache-mode: none\`.`];
  const out = [];
  if (doc['cache-mode'] !== 'none') out.push(OPEN);
  const jobs = doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs) ? doc.jobs : {};
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object' || !Object.prototype.hasOwnProperty.call(job, 'cache-mode')) continue;
    const mode = job['cache-mode'];
    if (mode !== 'none') out.push(`${NAME}: job ${id} sets \`cache-mode: ${typeof mode === 'string' ? mode : JSON.stringify(mode)}\`: remove it, so the run uses no Actions cache.`);
  }
  return out;
}

/**
 * The problems of a PR's change to `.github/workflows/test-candidate.yml`, or an empty list when it does not change it.
 * @param {{github: object, repo: string, pr: object, listing: {files: object[], truncated: boolean}}} args
 *   as lib/pr-config-check.js takes them
 * @returns {Promise<{rule: string, message: string}[]>}  each problem as the check reports it (`rule: 'cache-mode'`)
 */
async function prCacheModeProblems({ github, repo, pr, listing }) {
  const headSha = pr.head && pr.head.sha;
  const { change, text: known } = await whatChanged({ github, repo, pr, listing, file: FILE });
  if (change !== 'changed') return [];
  if (!headSha) throw new CheckError(`Cannot read ${FILE} on the PR: it has no head sha`);
  const text = known !== undefined ? known : await github.getFileText(headRepoOf(pr, repo), FILE, headSha);
  // The list says the PR changed the file, so a head that has none is GitHub disagreeing with itself: not a pass.
  if (text === null) throw new CheckError(`${FILE} is changed by this PR but cannot be read at its head ${headSha.slice(0, 7)}`);
  return cacheModeProblems(text).map(problem);
}

module.exports = { prCacheModeProblems, cacheModeProblems, FILE, OPEN };
