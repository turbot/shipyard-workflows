'use strict';

// Whether GitHub's own rules on a branch require a review of a PR into it. `releaseApproval: none` (lib/drivers.js) lifts what Shipyard
// asks of an approval, never what GitHub does: every org release ruleset (`org/rulesets/release-*.json`) requires an approval from
// the area's team on `main`, and a repo cannot change an org ruleset. So the record and the ask read the effective rules of the base
// branch (`rules/branches/<branch>`: the repo's own rulesets and the org's together) and say so, instead of calling the release ready to
// merge or asking nobody.

const { GitHubError, isTransient } = require('./github');

// The most approving reviews one `pull_request` rule asks for: its `required_approving_review_count`, the `minimum_approvals` of any of its
// `required_reviewers`, and one for `require_code_owner_review` (a code owner's approval is a review, even where the count says 0). A
// count or minimum that is not a whole number counts as one review, which is never looser.
function reviewCountOfRule(rule) {
  const p = rule.parameters && typeof rule.parameters === 'object' ? rule.parameters : {};
  const n = p.required_approving_review_count;
  let most = Number.isInteger(n) && n >= 0 ? n : 1;
  for (const who of Array.isArray(p.required_reviewers) ? p.required_reviewers : []) {
    const m = who ? who.minimum_approvals : undefined;
    if (m === undefined || m === null) continue;
    most = Math.max(most, Number.isInteger(m) && m >= 0 ? m : 1);
  }
  if (p.require_code_owner_review === true) most = Math.max(most, 1);
  return most;
}

// The most approving reviews any `pull_request` rule asks for, as GitHub lists the branch's effective rules; 0 for none, or for a list
// that holds no such rule.
function reviewCountOf(rules) {
  let most = 0;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || rule.type !== 'pull_request') continue;
    most = Math.max(most, reviewCountOfRule(rule));
  }
  return most;
}

// Where the rules that ask for a review come from: `Organization` and/or `Repository`, as GitHub names a ruleset's source.
function reviewSourcesOf(rules) {
  const found = new Set();
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || rule.type !== 'pull_request' || reviewCountOfRule(rule) < 1) continue;
    found.add(rule.ruleset_source_type === 'Organization' || rule.ruleset_source_type === 'Repository' ? rule.ruleset_source_type : 'unknown');
  }
  return [...found].sort();
}

// Who can change the rule that asks for the review, in words: an org ruleset only an org admin can change, a repo's own one that repo's
// admins. Fixed text, never GitHub's own words.
function whoCanChange(review) {
  const sources = review && Array.isArray(review.sources) ? review.sources : [];
  const org = sources.includes('Organization');
  const repo = sources.includes('Repository');
  if (org && repo) return 'an org admin can change for an org ruleset, and the repo\'s admins for its own';
  if (org) return 'only an org admin can change';
  if (repo) return 'the repo\'s admins can change';
  return 'an admin of the ruleset\'s owner can change';
}

// Why a read failed, on one short line and never longer than a warning needs: GitHub's own error carries its message; a timeout or an
// answer that is not JSON is named in words, so the warning never holds a body.
function reasonOf(e) {
  if (e instanceof GitHubError) return e.message;
  if (e instanceof SyntaxError) return 'GitHub answered something that is not JSON';
  return 'the read timed out';
}

/**
 * The review GitHub requires of a PR into `branch`, as `{ count, branch, sources }` (`sources`: where the rules that ask for it come
 * from, see `reviewSourcesOf`), or null when none is required. Rules that cannot be read are never "none required": the result is
 * `{ count: 1, branch, sources: [], unread: true }`, a review taken as required, and `warn` is told why. A failed read is a GitHub
 * answer that is an error (403, 404, 500), a read that fails in a way a later try could clear (a timeout, a dropped connection), or an
 * answer that is not JSON (a `SyntaxError`): every reader treats them alike, so none crashes where another waits. Only rulesets are read, never
 * classic branch protection (`GET /branches/<branch>/protection` needs the repo's administration permission, which a release token does
 * not have): a repo that requires its review by classic protection alone reads as none required.
 * @param {{ github: object, repo: string, branch: string, warn?: (line: string) => void }} i
 */
async function reviewRequiredOn({ github, repo, branch, warn = () => {} }) {
  let rules;
  try {
    rules = await github.getBranchRules(repo, branch);
  } catch (e) {
    if (!(e instanceof GitHubError || isTransient(e) || e instanceof SyntaxError)) throw e;
    warn(`the rules GitHub applies to ${branch} could not be read (${reasonOf(e)}), so a review is taken as required`);
    return { count: 1, branch, sources: [], unread: true };
  }
  const count = reviewCountOf(rules);
  return count > 0 ? { count, branch, sources: reviewSourcesOf(rules) } : null;
}

module.exports = { reviewCountOf, reviewSourcesOf, whoCanChange, reviewRequiredOn };
