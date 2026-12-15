'use strict';

// Who drove a change: its human author, its issues' authors, and whoever armed it (put the
// arming label on the PR or on an issue). Read from GitHub by `record`, `shipyard release-check` and `ask`.
// Who drove it is what the record names; whose approval does not cover it (rule 9) is `barredOf`, which is every driver
// unless the release branch's config sets `releaseApproval: requester`, and then everyone who wrote the change (`writersOfPull`).
// `releaseApproval: none` asks for no approval at all, and nobody's is read (`releaseApprovalOf`).

const { GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { armedLabelOf } = require('./fleet-labels');
// The rules a repo may pick for approving its releases, as `releaseApproval` names them.
const { RELEASE_APPROVALS, REQUESTER_MAY_APPROVE_WORDS } = require('./config');

const BOT = (user) => !user || user.type === 'Bot' || /\[bot\]$/i.test(user.login || '');

// Lowercase logins of the people who drove a change. `armedLabel` is the caller's own arming label, or nothing for the fleet's
// ready label (lib/fleet-labels.js). An issue is a number in `repo`, or
// `{ repo, number }` for one GitHub links from another repo.
async function driversOf({ github, repo, pr, issues, armedLabel }) {
  const drivers = new Set();
  const armed = armedLabelOf(armedLabel);
  const add = (user) => {
    if (user && user.login && !BOT(user)) drivers.add(user.login.toLowerCase());
  };
  if (pr.author) drivers.add(String(pr.author).toLowerCase());
  const refs = new Map();
  for (const i of issues) {
    const ref = typeof i === 'object' && i ? { repo: i.repo, number: i.number } : { repo, number: i };
    refs.set(`${ref.repo.toLowerCase()}#${ref.number}`, ref);
  }
  const owned = [{ repo, number: pr.number }, ...refs.values()];
  // `Refs #N` may name a discussion, a deleted issue or a typo: GitHub answers 404 or 410, and
  // there is nobody to count. Any other failure stops the record, since the list may be short.
  const unlessGone = async (read, none) => {
    try {
      return await read();
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 410)) return none;
      throw e;
    }
  };
  for (const i of refs.values()) {
    const issue = await unlessGone(() => github.getIssue(i.repo, i.number), null);
    if (issue && issue.user) add(issue.user);
  }
  for (const i of owned) {
    for (const e of await unlessGone(() => github.listIssueEvents(i.repo, i.number), [])) {
      if (e && e.event === 'labeled' && e.label && e.label.name === armed) add(e.actor);
    }
  }
  return drivers;
}

// The most commits GitHub lists for one PR (`GET /pulls/{n}/commits`): a longer PR's list is cut there.
const PULL_COMMITS_MAX = 250;
// The account GitHub itself commits a web edit, a merge or a rebase as: it never reviews, and vouches for no author.
const WEB_FLOW = 'web-flow';

// The permissions that are write access to a repo, as the approvals read them (lib/release-check.js `standingOf`).
const WRITE_ACCESS = new Set(['admin', 'write']);

// The people who wrote PR `number`, for rule 9 where the repo lets a requester approve: its human author and the human author and
// committer of each of its commits, as GitHub links accounts to them, read live (`pull` is the PR as `getPull` answers it, never the
// cut's facts, which the candidate made). Bots, `web-flow` and the fleet (`fleetLogins`, a Set of lowercase logins) are never
// named, as they never approve; every other login a commit names is, whatever else is true of the commit.
//
// Whoever makes a commit sets the author and committer it claims, so the list trusts only what GitHub vouches for. It is
// `complete` only when every commit
//   1. is verified (`commit.verification.verified`: GitHub checked its signature against its committer's account);
//   2. is not committed by `web-flow` (a web edit or an API commit, which can carry anyone's name as its author); and
//   3. names an author and a committer that are each the fleet itself (`fleetLogins`) or an account with write access to `repo`
//      (`collaboratorPermission`, the read the approvals use; a bot, or a login GitHub cannot answer for, has none).
//   4. if the fleet committed it, names the fleet as its author too (the fleet re-signs a person's commit when it restacks, keeping
//      the author that commit claimed, so its signature vouches for nothing about the author).
// It is not complete either when GitHub's list may be cut (it lists at most 250 commits of a PR). Where it is not, `barredOf`
// bars every driver too, as if the setting were off, so a person's unsigned push, a web edit, an outside writer or a Dependabot
// PR (a bot author on a commit GitHub signed) is judged by the rule with the setting off, which is never looser. What this cannot
// see is a second account with write access that one person controls besides their own, or a commit signed with the fleet's key by
// whoever holds it (docs/how-we-release.md, "What the key cannot see").
// `access` maps a lowercase login to its write access (a promise of true or false): pass one Map per run so each login is read
// once, however many PRs name it. A login's access is read only while the list could still be complete.
async function writersOfPull({
  github, repo, number, pull, fleetLogins = new Set(), access = new Map(),
}) {
  const logins = new Set();
  const loginOf = (user) => (user && typeof user.login === 'string' ? user.login.toLowerCase() : '');
  const notPerson = (user, login) => BOT(user) || login === WEB_FLOW || fleetLogins.has(login);
  // The PR's author is the account GitHub signed in, never a claim.
  const author = loginOf(pull && pull.user);
  if (author && !notPerson(pull.user, author)) logins.add(author);
  let complete = true;
  // The accounts a commit names that must have write access for the list to be complete: neither the fleet nor a bot.
  const toCheck = new Set();
  const commits = await github.listPullCommits(repo, number);
  for (const c of commits) {
    const verified = Boolean(c && c.commit && c.commit.verification && c.commit.verification.verified === true);
    if (!verified || loginOf(c && c.committer) === WEB_FLOW) complete = false;
    // The fleet's signature vouches for its committer, never its author: a restack (`gh stack rebase`) re-signs a person's pushed
    // commit as the fleet and keeps whatever author that commit claimed. Only the fleet's own work, authored by the fleet too, counts.
    if (fleetLogins.has(loginOf(c && c.committer)) && !fleetLogins.has(loginOf(c && c.author))) complete = false;
    for (const user of [c && c.author, c && c.committer]) {
      const login = loginOf(user);
      if (!login) {
        // An email no account claims: there is no login to bar, so who wrote it is not known.
        complete = false;
        continue;
      }
      if (!notPerson(user, login)) logins.add(login);
      if (fleetLogins.has(login)) continue;
      // A bot or `web-flow` is not the fleet and holds no write access of its own: not vouched for.
      if (BOT(user) || login === WEB_FLOW) complete = false;
      else toCheck.add(login);
    }
  }
  const count = pull && Number.isInteger(pull.commits) ? pull.commits : null;
  if (count === null ? commits.length >= PULL_COMMITS_MAX : commits.length < count) complete = false;
  for (const login of toCheck) {
    if (!complete) break;
    if (!access.has(login)) {
      // A lookup GitHub fails leaves the account's standing unknown: not vouched for, as an approval's is (`standingOf`).
      access.set(login, github.collaboratorPermission(repo, login).then((p) => WRITE_ACCESS.has(p), (e) => {
        if (e instanceof GitHubError) return false;
        throw e;
      }));
    }
    if (!(await access.get(login))) complete = false;
  }
  return { logins, complete };
}

// The lowercase logins whose approval does not cover a change, for rule 9: everyone who drove it (`drivers`), or, where
// the repo lets a requester approve (`releaseApproval: requester`, read from the release branch alone), everyone who wrote it
// (`writers`, from `writersOfPull`: its human author and its commits' human authors and committers). Writers not read, or a
// list that may miss one (`complete` false), bar every driver as well, so the setting never lets through more than it is sure of. A release PR,
// which nobody writes, is given an empty `writers`. The people who only asked for a change (its issues' authors, whoever armed
// it) still drove it, and the record still names them.
function barredOf({ drivers, writers }, requesterMayApprove) {
  if (requesterMayApprove !== true) return drivers;
  if (!writers || !(writers.logins instanceof Set)) return drivers;
  if (writers.complete !== true) return new Set([...drivers, ...writers.logins]);
  return writers.logins;
}

// What `barredOf` is given for the release PR, which `shipyard cut` opens and nobody writes.
const NOBODY = Object.freeze({ logins: new Set(), complete: true });

// `releaseApproval` of a repo's config (`config`, the loaded file's settings; `file`, its name for the message): `independent` when
// unset. The caller passes only a config it read from the release branch: a candidate's own is never asked, so a release cannot
// relax its own check. A value that is not one of the three is refused, as the strict check refuses it. `requesterMayApprove`, the
// key it replaced (#1140), is no longer read: a `shipyard.yml` that still sets it has it left out by the loader (lib/config.js `REFUSED`). The release check and the ask stop (exit 2) on the
// refusal; the record and the gate read `independent`, which is never looser.
function releaseApprovalOf(config, file) {
  const settings = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  if (Object.hasOwn(settings, 'requesterMayApprove')) throw new ReleaseError(`${file}: requesterMayApprove ${REQUESTER_MAY_APPROVE_WORDS}`);
  const value = settings.releaseApproval;
  if (value === undefined) return 'independent';
  if (typeof value !== 'string' || !RELEASE_APPROVALS.includes(value)) throw new ReleaseError(`${file}: releaseApproval must be independent, requester or none`);
  return value;
}

// What a rule means for the releases after the one that sets it, in plain words, for the flag and the page of a release whose range
// changes the rule (lib/facts.js), for one of the three rules; null for anything else.
const RULE_WORDS = {
  none: 'After this release, releases of this repo need no approval',
  requester: 'After this release, a person who only asked for a change may approve it (a person who wrote it still cannot)',
  independent: 'After this release, every change and the release PR need an approval from a person who did not ask for the change',
};
const approvalRuleWords = (rule) => RULE_WORDS[rule] || null;

module.exports = {
  BOT, driversOf, barredOf, writersOfPull, releaseApprovalOf, approvalRuleWords, RELEASE_APPROVALS, NOBODY,
};
