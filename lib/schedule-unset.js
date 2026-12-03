'use strict';

// The repos that are on `.github/shipyard.yml` and have no `release_area` property. Shipyard refuses to release such
// a repo (lib/reader-config.js), but nothing said so while the property was a list in turbot/shipyard. A property an
// org owner clears for a replay window (docs/release-gate.md) and forgets to set again would go unseen, so the hourly
// run looks for it: one code search for the file, set against the property rows the run already read. A repo found
// fails the run, and Shipyard's bot posts the names to the channel below.
//
// An archived repo is left out (the search does not say which are, so each repo found with no area is asked once). A
// repo whose file is on a branch that is not its default one is not found, as the start itself reads the file from
// the default branch only.

const { GitHubError } = require('./github');
const { SlackError } = require('./slack');

const FILE = '.github/shipyard.yml';
const CHANNEL = '#shipyard-dev';
// GitHub's own rule for a repo's name, and the one thing the message puts in a code span: nothing else of a repo's text is quoted.
const NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const MAX_NAMED = 50;

/**
 * @param {object} opts
 * @param {object} opts.github  the client (lib/github.js)
 * @param {string} opts.org
 * @param {Array<{repo: string}>} opts.areaRepos  the org's repos that have the property set (`releaseRepos`' rows)
 * @returns {Promise<string[]>} the names of the repos on `shipyard.yml` with no area, sorted
 */
async function reposWithNoArea({ github, org, areaRepos }) {
  const have = new Set(areaRepos.map((r) => r.repo.toLowerCase()));
  const holding = await github.reposHoldingFile(org, FILE);
  const out = [];
  for (const repo of holding) {
    if (!NAME.test(repo) || have.has(repo.toLowerCase())) continue;
    if (!await github.isArchived(repo)) out.push(repo);
  }
  return out;
}

// What the bot posts: the names in code spans (a name cannot hold a character Slack reads as markup, and the pattern above lets none through).
function messageFor(repos, org) {
  const named = repos.slice(0, MAX_NAMED).map((r) => `\`${r}\``).join(', ');
  const more = repos.length > MAX_NAMED ? ` and ${repos.length - MAX_NAMED} more` : '';
  const many = repos.length === 1;
  return `Shipyard cannot release ${many ? 'this repo' : 'these repos'} of ${org}: ${many ? 'it holds' : 'they hold'} \`${FILE}\` and ${many ? 'has' : 'have'} no \`release_area\` property: ${named}${more}. `
    + 'An org owner sets the property (docs/release-gate.md, "A repo\'s first release through the router"), or clears it on purpose for a replay window and sets it again after.';
}

/**
 * Look for the repos with no area, and tell the channel. Never throws for GitHub or Slack failing: it says what failed, so the run can fail
 * with the rest of its work done.
 *
 * @param {object} opts
 * @param {object} opts.github
 * @param {string} opts.org
 * @param {Array<{repo: string}>} opts.areaRepos
 * @param {{postMessage: Function}|null} opts.slack  null: no token, so nothing is posted
 * @param {boolean} opts.post   whether to post at all (a live run does; a shadow run only reports)
 * @returns {Promise<{repos: string[], posted: boolean, problems: string[]}>} `problems` is what failed, one line each (empty when all went through)
 */
async function checkNoArea({
  github, org, areaRepos, slack, post,
}) {
  let repos;
  try {
    repos = await reposWithNoArea({ github, org, areaRepos });
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    return { repos: [], posted: false, problems: [`the check for repos with no release_area failed: ${e.message}`] };
  }
  if (!repos.length) return { repos, posted: false, problems: [] };
  const problems = [`${repos.length === 1 ? 'a repo is' : `${repos.length} repos are`} on ${FILE} with no release_area property: ${repos.join(', ')}`];
  if (!post) return { repos, posted: false, problems };
  if (!slack) {
    problems.push(`not posted to ${CHANNEL}: SHIPYARD_SLACK_BOT_TOKEN is not set`);
    return { repos, posted: false, problems };
  }
  try {
    await slack.postMessage(CHANNEL, messageFor(repos, org));
  } catch (e) {
    if (!(e instanceof SlackError)) throw e;
    problems.push(`not posted to ${CHANNEL}: ${e.message}`);
    return { repos, posted: false, problems };
  }
  return { repos, posted: true, problems };
}

module.exports = { CHANNEL, FILE, checkNoArea, messageFor, reposWithNoArea };
