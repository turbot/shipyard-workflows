'use strict';

// A commit that came by no pull request, kept in one place for the release check, the record and the ask: whether an
// approval can cover it, and who wrote it.
//
// Rule 9 of the release check (docs/release-check.md) treats such a commit, when it is history from before the repo joined
// Shipyard, as a PR nobody reviewed: an approval of the release PR at its head covers it when the approver is not the commit's
// author or committer, read as the GitHub accounts GitHub links to them. `web-flow` is the account GitHub itself commits a web
// edit as: it never reviews, so it is left out. A commit with no PR made after the repo joined went around the branch's rules,
// and no approval covers it.

const { git, isAncestor } = require('./release-git');
const { YAML_FILE, LEGACY_FILE } = require('./repo-config');

const WEB_FLOW = 'web-flow';
// The old settings file still dates the join: this reads git history for the path, never the file's settings.
const CONFIG_FILES = [YAML_FILE, LEGACY_FILE];

// The commit where the repo joined Shipyard: the first commit on the work branch's first-parent line up to `tip` that added its
// Shipyard config, `.github/shipyard.yml` or the old `.github/release.json`, whichever came first (a repo that moved from one to the
// other joined with the first). A PR merged with a merge commit adds it at that merge. Null when no commit up to `tip` added one.
function joinedAt(dir, tip) {
  let first = null;
  for (const file of CONFIG_FILES) {
    const out = git(dir, ['log', '--first-parent', '--diff-merges=first-parent', '--diff-filter=A', '--no-patch', '--format=%H', tip, '--', file], { allowFail: true });
    const added = out ? out.split('\n').filter(Boolean) : [];
    const oldest = added.length ? added[added.length - 1] : null;
    if (oldest && (!first || isAncestor(dir, oldest, first))) first = oldest;
  }
  return first;
}

// Whether `sha` is history from before the repo joined Shipyard: an ancestor of the commit that joined it (`joined`, from
// joinedAt), and not that commit itself. With no such commit known, nothing is.
function beforeJoining(dir, joined, sha) {
  return Boolean(joined) && sha !== joined && isAncestor(dir, sha, joined);
}

/**
 * @param {object} i
 * @param {object} i.github  the client (lib/github.js), with `commitPeople`
 * @param {string} i.repo    owner/name
 * @param {string} i.sha     the commit
 * @returns {Promise<{ drivers: Set<string>, author: string|null, authorName: string|null, committer: string|null }>}
 *   `drivers` the lowercase logins whose approval does not cover the commit; `author` the author's login (null when GitHub
 *   links no account to them, `authorName` then the name git holds); `committer` the committer's login when it is another
 *   account than the author's and not GitHub's own, else null
 */
async function commitWriters({ github, repo, sha }) {
  const people = await github.commitPeople(repo, sha);
  const login = (side) => (side && side.account && side.account.login ? side.account.login : null);
  const author = login(people.author);
  const committerLogin = login(people.committer);
  const drivers = new Set([author, committerLogin].filter((l) => l && l.toLowerCase() !== WEB_FLOW).map((l) => l.toLowerCase()));
  const committer = committerLogin && committerLogin.toLowerCase() !== WEB_FLOW && (!author || committerLogin.toLowerCase() !== author.toLowerCase())
    ? committerLogin : null;
  return {
    drivers,
    author,
    authorName: people.author && people.author.name ? people.author.name : null,
    committer,
  };
}

// Who wrote it, as one line of plain text: the author's login (or the name git holds, when GitHub links no account), and
// the committer when it is another account.
function writtenBy(w) {
  if (!w) return 'not known';
  const who = w.author || (w.authorName ? `${w.authorName} (no GitHub account)` : 'not known');
  return w.committer ? `${who}, committed by ${w.committer}` : who;
}

module.exports = {
  commitWriters, writtenBy, joinedAt, beforeJoining,
};
