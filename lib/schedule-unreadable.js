'use strict';

// The approver's half of #1025 (decision 9): Shipyard's own open release PR into `main` carries one comment, kept by the
// hourly start, naming every open release PR in the other release repos that the running Shipyard reads and the version that
// PR will publish will not. After that release moves `v0`, the recut pass closes and cuts each of them again (or says on it why
// it cannot), so the approver sees what the move will do.
//
// The record that writes Shipyard's PR body cannot list other repos' PRs, but the Start App can, in the hourly run, so it is this
// pass that does. Per run:
//   - Shipyard's open release PRs into `main`, each with a `release-pr` tag (`tagOf`), from the run's memoised list;
//   - none: nothing else is read. Otherwise every other release repo's open release PRs (the same memoised lists, so no call is
//     added) whose release data names a cutter that `current` reads and that PR's tag does not (`oldCut`), in repo and number order.
//     A body with no release data, or data that cannot be decoded, is left out;
//   - one comment by the Start App's bot (by account ID) on each Shipyard release PR, first line
//     `<!-- shipyard:unreadable-after <tag> -->`: made when the list is first non-empty, edited in place when the list changes
//     ("None any more" once it empties), never posted twice, and never made when there was never a list. A person's comment with
//     the same first line is not taken for it;
//   - if any repo could not be read the list is not known, so nothing is written this hour.
//
// In shadow it writes nothing and says what it would write. A GitHub error is a row and never stops the other Shipyard PR.

const { GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { decodeReleaseData } = require('./release-data');
const { tagOf } = require('./record');
const { oldCut } = require('./shipyard-version');
const { isStartApp } = require('./comment-command');
const { releasePulls } = require('./recheck');

const oneLine = (s, max = 300) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const normal = (text) => String(text ?? '').replace(/\r\n?/g, '\n');
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The version form of a release tag: `v` and X.Y.Z, with an optional prerelease (`v1.5.0`, `v1.5.0-rc.1`). The tag of another repo's release
// PR is read from that PR's body (`tagOf` takes any word), so only one in this form is written into Shipyard's own PR.
const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The first line of the comment kept on a Shipyard release PR that will publish `tag`. */
const unreadableMarker = (tag) => `<!-- shipyard:unreadable-after ${tag} -->`;

/**
 * The comment: the marker, one sentence, then one bullet for each release PR (or, once there are none, that there are none).
 *
 * @param {string} tag  the version Shipyard's release PR will publish
 * @param {Array<{repo: string, number: number, tag: string, by: string}>} entries  sorted by repo and number
 */
function unreadableComment(tag, entries) {
  const lines = [unreadableMarker(tag), ''];
  if (entries.length) {
    lines.push(`When this release moves \`v0\`, these release PRs can no longer be read: the hourly start closes each and cuts it again, or says on it why it cannot.`, '');
    // Another repo's body is not trusted past the form of a version: a tag that fails it is left out and the PR is named by its number.
    for (const e of entries) {
      const tagged = typeof e.tag === 'string' && RELEASE_TAG.test(e.tag) ? `${e.tag}, ` : '';
      lines.push(`- ${e.repo}#${e.number} (${tagged}cut by Shipyard ${e.by})`);
    }
  } else {
    lines.push('None any more: when this release moves `v0`, every open release PR can still be read.');
  }
  lines.push('');
  return lines.join('\n');
}

// The cutter a body's release data names, as `oldCut` reads it, or `undefined` when the body has no data or its data cannot be decoded.
function cutterOf(body) {
  let found;
  try {
    found = decodeReleaseData(body);
  } catch (e) {
    if (e instanceof ReleaseError) return undefined;
    throw e;
  }
  if (!found) return undefined;
  return { cutter: isObject(found.payload) ? found.payload.shipyard : undefined };
}

// The release PRs of the other repos that `current` reads and the version `tag` will publish does not: `{ repo, number, tag, by }`.
function unreadableAfter({ tag, current, others }) {
  const found = [];
  for (const { repo, pulls } of others) {
    for (const p of pulls) {
      const ptag = tagOf(p.body);
      const data = ptag ? cutterOf(p.body) : undefined;
      if (!data) continue;
      const after = oldCut({ cutter: data.cutter, current: tag });
      if (after && !oldCut({ cutter: data.cutter, current })) found.push({ repo, number: p.number, tag: ptag, by: after.by });
    }
  }
  return found.sort((a, b) => (a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : a.repo.toLowerCase() > b.repo.toLowerCase() ? 1 : a.number - b.number));
}

/**
 * Keep the comment on each of Shipyard's open release PRs naming the release PRs its `v0` move will leave unreadable.
 *
 * @param {object} opts
 * @param {object} opts.github    the client (lib/github.js), the run's memoised one; its token is the Start App's
 * @param {Array<{repo: string, area: string}>} opts.repos  the release repos the run covers, in order
 * @param {string} opts.selfRepo  Shipyard's own repo (`<owner>/<name>`)
 * @param {string} opts.current   the running Shipyard's tag (`currentOf`)
 * @param {boolean} opts.live     write the comments (else say what would be written)
 * @returns {Promise<{rows: object[], looked: number, repos: number, current: string}>} one row for each comment made or edited (or
 *   that would be), and for each repo or PR GitHub failed on; `looked` counts Shipyard's open release PRs, `repos` the other repos read
 */
async function runUnreadable({
  github, repos, selfRepo, current, live,
}) {
  if (!current) throw new ReleaseError('the unreadable pass needs the running Shipyard version');
  if (!selfRepo) throw new ReleaseError('the unreadable pass needs Shipyard\'s own repo');
  const rows = [];
  const result = (looked, read) => ({
    rows, looked, repos: read, current,
  });
  let own;
  try {
    own = releasePulls(selfRepo, await github.listOpenPulls(selfRepo)).filter((p) => p.base.ref === 'main' && tagOf(p.body));
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    rows.push({ repo: selfRepo, pr: null, outcome: 'error', reason: oneLine(`could not be read: ${e.message}`) });
    return result(0, 0);
  }
  if (!own.length) return result(0, 0);

  const others = [];
  let read = 0;
  let unread = false;
  for (const row of repos) {
    if (same(row.repo, selfRepo)) continue;
    try {
      others.push({ repo: row.repo, pulls: releasePulls(row.repo, await github.listOpenPulls(row.repo)) });
      read += 1;
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      unread = true;
      rows.push({ repo: row.repo, pr: null, outcome: 'error', reason: oneLine(`could not be read: ${e.message}`) });
    }
  }
  // A list with a repo missing could name too few, and an edit would say "None any more" wrongly: write nothing this hour.
  if (unread) return result(own.length, read);

  for (const p of own) {
    const tag = tagOf(p.body);
    const entries = unreadableAfter({ tag, current, others });
    try {
      const marker = unreadableMarker(tag);
      const ours = (await github.listIssueComments(selfRepo, p.number))
        .find((c) => c && isStartApp(c.user) && normal(c.body).split('\n')[0].trim() === marker);
      if (!ours && !entries.length) continue;
      const body = unreadableComment(tag, entries);
      if (ours && normal(ours.body) === body) continue;
      const row = {
        repo: selfRepo, pr: p.number, tag, listed: entries.length, entries, outcome: '',
      };
      if (!ours) {
        if (live) await github.createIssueComment(selfRepo, p.number, body);
        row.outcome = live ? 'created' : 'would-create';
      } else {
        if (live) await github.updateIssueComment(selfRepo, ours.id, body);
        row.outcome = live ? 'updated' : 'would-update';
      }
      rows.push(row);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      rows.push({
        repo: selfRepo, pr: p.number, tag, outcome: 'error', reason: oneLine(`the comment could not be kept: ${e.message}`),
      });
    }
  }
  return result(own.length, read);
}

/** One line a person can read a row by. */
function unreadableLine(r) {
  const where = `${r.repo}${r.pr ? `#${r.pr}` : ''}`;
  if (r.outcome === 'error') return `unreadable: error: ${where}: ${r.reason}`;
  const names = r.listed ? `naming ${r.listed} release PR${r.listed === 1 ? '' : 's'} (${r.entries.map((e) => `${e.repo}#${e.number}`).join(', ')})` : 'saying none are left';
  const did = { created: 'comment made', updated: 'comment edited', 'would-create': 'would make a comment', 'would-update': 'would edit its comment' }[r.outcome] || r.outcome;
  return `unreadable: ${where} (${r.tag}): ${did}, ${names}`;
}

/** The count line of a run. */
function unreadableCountLine(result) {
  const wrote = result.rows.filter((r) => r.outcome !== 'error').length;
  const would = result.rows.some((r) => r.outcome.startsWith('would-'));
  const errors = result.rows.filter((r) => r.outcome === 'error').length;
  return `unreadable: ${result.looked} open Shipyard release PR${result.looked === 1 ? '' : 's'} into main (running ${result.current}), ${wrote} comment${wrote === 1 ? '' : 's'} ${would ? 'would be written' : 'written'}${errors ? `, ${errors} failed` : ''}`;
}

// Only GitHub failing fails the run.
const unreadableFailed = (r) => r.outcome === 'error';

module.exports = {
  runUnreadable, unreadableLine, unreadableCountLine, unreadableFailed, unreadableComment, unreadableMarker, unreadableAfter,
};
