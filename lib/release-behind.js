'use strict';

// A release PR whose base branch has not caught up with the last release: GitHub's Files tab shows every change since the
// base last moved, not only this release's (a `main` that stopped at v1.4.3 while releases up to v2.10.0 were tagged from
// `develop`). The top of the page says so in one line: how many files GitHub shows, how many the release changes, and a
// link that compares the last release tag with the release branch. A base that already holds the last release, and a first
// release (it has no earlier tag), get no line. `shipyard record` reads the counts again on every pass, so the line follows
// the branch.

const { git } = require('./release-git');
const { clean } = require('./clean');
const { GATED_START } = require('./release-gated');

const BEHIND_START = '<!-- shipyard:behind:start -->';
const BEHIND_END = '<!-- shipyard:behind:end -->';

const files = (n) => `${n} file${n === 1 ? '' : 's'}`;
const link = (name) => name.split('/').map(encodeURIComponent).join('/');

// What the line needs, or null when the page gets none: `{ tag, branch, base, url, shown, release, nothingLost }` (the url, the compare page). `pr` is the
// release PR as GitHub holds it, `fromCommit` the commit of the last release tag (null for a first release). GitHub's own
// answer says whether the base holds the last release (`compare` of the tag against the base: `ahead` or `identical` is yes),
// and, for the claim that a merge only brings the base up to date, whether the base holds a commit the release branch lacks.
// A comparison GitHub cannot make gives no line. The release's file count is read from the checkout, from the last release
// to the head, as the link's three dots read it.
async function readBehind({ github, repo, dir, pr, head, tag, fromCommit }) {
  if (!tag || !fromCommit || !pr.base || !pr.base.ref || !pr.head) return null;
  const base = pr.base.ref;
  const holds = await github.compareAhead(repo, fromCommit, base);
  if (!holds || holds.status === 'ahead' || holds.status === 'identical') return null;
  const lacks = await github.compareAhead(repo, head, base);
  const diff = git(dir, ['diff', '--name-only', '-z', `${fromCommit}...${head}`], { allowFail: true });
  if (diff === null) return null;
  const names = diff.split('\0').filter(Boolean);
  return {
    tag,
    branch: pr.head.ref,
    base,
    url: `https://github.com/${repo.split('/').map(encodeURIComponent).join('/')}/compare/${link(tag)}...${link(pr.head.ref)}`,
    shown: Number.isSafeInteger(pr.changed_files) && pr.changed_files >= 0 ? pr.changed_files : null,
    release: names.length,
    // True only when GitHub says the base has no commit the release branch lacks.
    nothingLost: Boolean(lacks) && lacks.aheadBy === 0,
  };
}

// The section for the top of the page, or '' when there is none.
function renderBehind(behind) {
  if (!behind) return '';
  const tag = clean(behind.tag, 80);
  const base = clean(behind.base, 80);
  const shown = behind.shown === null ? "GitHub's Files tab shows every change since" : `GitHub's Files tab shows ${files(behind.shown)}: every change since`;
  const line = `**${shown} ${base} last moved, because ${base} does not contain ${tag}, the last release. This release changes ${files(behind.release)} ([${tag}...${clean(behind.branch, 80)}](${behind.url})).`
    + `${behind.nothingLost ? ` ${base} has no commits this branch lacks, so merging only brings ${base} up to date.` : ''}**`;
  return `${BEHIND_START}\n${line}\n${BEHIND_END}`;
}

// The body with its section written again: the old one removed, the new one put straight before the list of changes merged
// past a reviewer's call (when the page has one), else before `before`. No section leaves the body as it would be with none.
function withBehind(body, behind, before) {
  let text = String(body);
  const a = text.indexOf(BEHIND_START);
  const b = text.indexOf(BEHIND_END);
  if (a !== -1 && b > a) text = `${text.slice(0, a)}${text.slice(b + BEHIND_END.length).replace(/^\n+/, '')}`;
  const section = renderBehind(behind);
  if (!section) return text;
  const gated = text.indexOf(GATED_START);
  const at = gated !== -1 ? gated : text.indexOf(before);
  if (at === -1) return text;
  return `${text.slice(0, at)}${section}\n\n${text.slice(at)}`;
}

module.exports = { BEHIND_START, BEHIND_END, readBehind, renderBehind, withBehind };
