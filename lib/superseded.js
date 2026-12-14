'use strict';

// A release held for a failed test and fixed forward says so on its own release PR (docs/release-announce.md, "Live once proved").
//
// A repo that sets `announceAfterShip` never announces a release whose `test-shipped.yml` did not pass. When the fix comes as the next
// release of the same line and that one is announced, the held release's PR still reads as if it were forgotten: its last word is
// "not live". `noteSuperseded` runs when a release has been proved and is being announced: for each earlier release of the same line
// (the same base branch) whose newest after-ship report does not prove it, it writes one comment on that release's PR, saying that it
// was never announced and which release is live in its place. The comment ends in a hidden marker, written by the job token (the Actions
// bot, by its ID), so a run again, or the next release, writes nothing more on a PR that has one.
//
// A release with no report is left alone: its test may still be running, or its report not made. One whose newest report says its test
// is still running (`late`) is left alone for the same reason. So is one the key never held: a release is held only when the repo's
// config at its merge commit sets `announceAfterShip` and no #releases post of the job's own is on its PR. A repo without the key at
// that commit announced it from the tag whatever its report says (a report of a failed test says `passed: false` there too, and one
// from before the key has no `passed` at all), so a repo that turns the key on later gets no false note on the releases it announced.
// It reads and writes GitHub only, never fails a release, and looks at the newest few release PRs of the repo, so a long history costs
// one list, a few reads and a few comments.

const { isOpener, ACTIONS_BOT_ID } = require('./openers');
const { reportOf, KEY } = require('./live-hold');
const { TAG_PREFIX } = require('./resolve');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { markerOf } = require('./announce');
const { ReleaseError } = require('./release-git');

// The release PRs looked back over: the newest merged ones of the line, up to this many, merged within this long before the release.
const MAX_EARLIER = 5;
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;
const MARKER = /<!-- shipyard:superseded (\{[^\n]*?\}) -->/g;
const OWN = { ids: [ACTIONS_BOT_ID], logins: [] };

// Whether the job's own accounts (`trusted`) left the #releases post's marker for `tag` on a release PR: the release was announced.
const announced = (comments, tag, trusted) => comments.some((c) => c && isOpener(c.user, trusted) && String(c.body || '').includes(markerOf('post', tag)));

// Whether the repo's config at the release's merge commit sets the key, so that its announcement was held for the report. A commit
// that is not known, or a config that cannot be read as a config (a ReleaseError), says nothing of the key: the release is not noted.
// A read GitHub failed is thrown.
async function keyHeld({ github, repo, sha }) {
  if (!sha) return false;
  try {
    // The key is read from shipyard.yml alone, as the announcement reads it: a repo on release.json is never held (lib/live-hold.js).
    const { config, file } = await loadReaderConfig({ github, repo, ref: sha }, { warn: () => {} });
    return file === YAML_FILE && Boolean(config && config[KEY] === true);
  } catch (e) {
    if (e instanceof ReleaseError) return false;
    throw e;
  }
}

// The words of the comment, and the marker only a machine reads. Every piece is a checked shape (a tag, a PR number), never text from
// outside that needs cleaning.
function supersededComment({ tag, by, number }) {
  const data = JSON.stringify({ v: 1, tag, by });
  return `${tag} was held and never announced: no after-ship report proved it (its test-shipped.yml did not pass, or its pass was not tied to this release), so no #releases post, no "Live in" comments and no changelog page were made. A later release of the same line, ${by} (#${number}), has passed and is announced as live, so the fix went forward and nothing more is needed here.\n\n<!-- shipyard:superseded ${data} -->\n`;
}

// Whether a comment by the job token holds a superseded marker for `tag`.
const marksTag = (comment, tag) => Boolean(comment && isOpener(comment.user, OWN)) && [...String(comment.body || '').matchAll(MARKER)].some((m) => {
  try {
    const v = JSON.parse(m[1]);
    return v && v.v === 1 && v.tag === tag;
  } catch {
    return false;
  }
});

/**
 * Writes the note on each earlier release of the line that this release fixes forward. Returns the tags noted, in the order written.
 * Throws what GitHub throws: the caller treats it as a warning.
 * @param {object} i
 * @param {object} i.github   `createClient`'s answer (`listRecentClosedPulls`, `listIssueComments`, `createIssueComment`)
 * @param {string} i.repo     `<owner>/<name>`
 * @param {{tag: string, number: number, base: string, mergedAt: string}} i.release  the release that is announced: its tag, its PR, the branch it merged into and when
 * @param {string} [i.prefix]  the repo's tag prefix
 * @param {{ids: number[], logins: string[]}} [i.trusted]  the accounts whose #releases post marker counts (the job's own; the job token's by default)
 * @returns {Promise<string[]>}
 */
async function noteSuperseded({
  github, repo, release, prefix = TAG_PREFIX, trusted = OWN,
}) {
  const closed = await github.listRecentClosedPulls(repo);
  const mergedAt = Date.parse(release.mergedAt);
  if (!Number.isFinite(mergedAt)) return [];
  const earlier = (closed || [])
    .filter((p) => p && p.number !== release.number && p.merged_at && p.head && p.base && p.base.ref === release.base)
    .map((p) => ({ p, m: RELEASE_HEAD.exec(String(p.head.ref)) }))
    .filter(({ p, m }) => m && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase()
      && p.title === `Release ${prefix}${m[1]}` && Date.parse(p.merged_at) < mergedAt && mergedAt - Date.parse(p.merged_at) <= WINDOW_MS)
    .sort((a, b) => Date.parse(b.p.merged_at) - Date.parse(a.p.merged_at))
    .slice(0, MAX_EARLIER);
  const noted = [];
  for (const { p, m } of earlier) {
    const tag = `${prefix}${m[1]}`;
    const comments = await github.listIssueComments(repo, p.number);
    const reports = (Array.isArray(comments) ? comments : []).map((c) => reportOf(c, tag)).filter(Boolean);
    const newest = reports[reports.length - 1];
    // Held for a failed test: its newest report is a report that does not prove it, and not one whose test was still running.
    if (!newest || newest.passed === true || newest.late) continue;
    const all = Array.isArray(comments) ? comments : [];
    if (all.some((c) => marksTag(c, tag))) continue;
    // Never announced, and held by the key: any other release was announced from its tag, whatever its report says.
    if (announced(all, tag, trusted)) continue;
    if (!(await keyHeld({ github, repo, sha: p.merge_commit_sha }))) continue;
    await github.createIssueComment(repo, p.number, supersededComment({ tag, by: release.tag, number: release.number }));
    noted.push(tag);
  }
  return noted;
}

module.exports = { noteSuperseded, supersededComment };
