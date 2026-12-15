'use strict';

// The recheck half of the central start (#957): after a Shipyard release moves `v0`, every open release PR whose release check
// failed on an older Shipyard is asked to check again, with no one starting anything.
//
// A re-run of a failed job runs the Shipyard of its first run (README, "After a Shipyard release"), so a check that failed
// because of a Shipyard defect stays failed after the release that fixed it. The schedule runs at the commit `v0` resolved for
// this run (`--shipyard-sha`, its own `job_workflow_sha`), and a failed or errored `shipyard/release-check` status ends with the
// Shipyard commit it ran at (` (Shipyard <sha7>)`, lib/release-check-command.js `stampOf`). Per release repo:
//   - its open PRs, in one call; a release PR is one whose head is a `release/` branch of the repo itself and whose base is
//     `main` or `main-<x.y>`;
//   - the newest `shipyard/release-check` status on each release PR's head; the PRs to ask are those whose status is `failure`
//     or `error` and not stamped with the live commit (no stamp, or another one). A pass, a `Waits for an approval (9)`, a
//     pending status, no status, and a check that already ran on the live commit are left alone. The repo's whole set is
//     chosen before anything is posted;
//   - a repo whose default branch is not on `.github/shipyard.yml` is skipped: its own workflows answer comments;
//   - each PR to ask gets one comment by the Start App's bot, first line `/recheck`, which the repo's own `shipyard-pr.yml`
//     answers by starting the router's `recheck` (lib/comment-command.js). A hidden marker names the head and the live commit,
//     so a PR is asked once per head and Shipyard. A marker counts only in a comment by the Start App's bot, by account ID: a
//     person who pastes one silences nothing. Once that comment is over an hour old and the check is still not on the live
//     commit, the PR gets a warning line naming the README's by-hand fallback, never a second comment;
//   - a repo that owns its record (its `own` list, or a workflow of its own that calls the published `record.yml`) has its
//     check restarted, and the line and the comment say its record must be started by hand (decision 8 of the plan);
//   - a PR the recut pass judged cut two or more minor versions back (lib/schedule-recut.js, its `skip`) is that pass's, and is left
//     alone here, so it is never asked twice in one run.
//
// It dispatches no workflow, changes no draft and touches no label: the Start App has no `actions` permission, and the run
// the comment starts is the repo's own. In shadow it posts nothing and says what it would ask. One repo's GitHub error is
// that repo's row and never stops the others.

const { GitHubError } = require('./github');
const { ReleaseError, lineOf } = require('./release-git');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { resolveConfig, ConfigResolveError } = require('./resolve');
const { ownedByWorkflows } = require('./route');
const { stampOf, CONTEXT } = require('./release-check-command');
const { howLong } = require('./schedule-release-now');
const { isStartApp } = require('./comment-command');

const HOUR_MS = 60 * 60 * 1000;
const SHA = /^[0-9a-f]{40}$/;
const RESTARTED = new Set(['failure', 'error']);
const WORKFLOWS = '.github/workflows';
const FALLBACK = 'README, After a Shipyard release';
const MARKER = /<!-- shipyard:recheck (\{[^\n]*?\}) -->/g;

const oneLine = (s, max = 300) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const short = (sha) => String(sha).slice(0, 7);

/** The hidden marker a `/recheck` comment ends with: the head it asks about and the Shipyard commit it asks from. */
function recheckMarker(head, shipyard) {
  return `<!-- shipyard:recheck ${JSON.stringify({ head, shipyard })} -->`;
}

/** Every `{ head, shipyard }` the markers in a comment's body name (each a full commit), in order. */
function markersOf(body) {
  const found = [];
  for (const m of String(body ?? '').matchAll(MARKER)) {
    try {
      const v = JSON.parse(m[1]);
      if (v && SHA.test(v.head) && SHA.test(v.shipyard)) found.push({ head: v.head, shipyard: v.shipyard });
    } catch {
      // not a marker
    }
  }
  return found;
}

// The one account whose markers count: the Start App's bot, by its account ID and `Bot` type. The login is never read.
const byStartApp = (c) => Boolean(c) && isStartApp(c.user);

// The README's owned-record command, as a person runs it for this PR.
const ownedCommand = (repo, number, defaultBranch) => `\`gh workflow run <record workflow> --repo ${repo} --ref ${defaultBranch || '<default>'} -f pr=${number} -f results-run=<run id>\``;

/**
 * The comment that asks a release PR's check to run again: `/recheck` on its first line, why on the next, and the marker.
 *
 * @param {object} o
 * @param {string|null} o.stamp   the seven characters of the Shipyard the check failed on, or null when it named none
 * @param {string} o.head         the PR's head commit
 * @param {string} o.liveSha      the live `v0` commit
 * @param {{owned: boolean}|{unknown: string}|null} [o.record]  whether the repo owns its record; null when it does not
 * @param {string} o.repo
 * @param {number} o.number
 * @param {string} [o.defaultBranch]
 */
function recheckComment({
  stamp, head, liveSha, record = null, repo, number, defaultBranch,
}) {
  const lines = [
    '/recheck',
    '',
    `This PR's release check failed on ${stamp ? `Shipyard \`${stamp}\`` : 'an older Shipyard'}, and \`v0\` is now \`${short(liveSha)}\`, so ${record && record.owned ? 'the check runs' : 'the check, the record and the ask run'} again from it.`,
  ];
  if (record && record.owned) {
    lines.push('', `The record is this repo's own, so a person starts it once the new check has answered, with the README's owned-record command (After a Shipyard release): ${ownedCommand(repo, number, defaultBranch)}.`);
  } else if (record && record.unknown) {
    lines.push('', `Shipyard could not read whether the record is this repo's own: if it is, a person starts it once the new check has answered, with the README's owned-record command (After a Shipyard release): ${ownedCommand(repo, number, defaultBranch)}.`);
  }
  lines.push(recheckMarker(head, liveSha), '');
  return lines.join('\n');
}

// The newest `shipyard/release-check` status of a commit, or null.
function newestCheck(statuses) {
  let best = null;
  let bestAt = -Infinity;
  for (const s of statuses || []) {
    if (!s || s.context !== CONTEXT) continue;
    const at = Date.parse(s.updated_at || s.created_at || '');
    const t = Number.isFinite(at) ? at : -Infinity;
    if (!best || t > bestAt) {
      best = s;
      bestAt = t;
    }
  }
  return best;
}

// The open release PRs of a repo: a `release/` branch of the repo itself into `main` or `main-<x.y>`, in number order.
function releasePulls(repo, pulls) {
  return (pulls || []).filter((p) => p && p.head && p.base
    && /^release\/\S+$/.test(String(p.head.ref || ''))
    && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase()
    && lineOf(p.base.ref) !== null
    && SHA.test(String(p.head.sha || '')))
    .sort((a, b) => a.number - b.number);
}

// Whether the repo owns its record, as the router tells it on the PR's base branch: the `own` list of `.github/shipyard.yml`
// there (the file's over the kind's, through resolveConfig) and its workflow files (`ownedByWorkflows`). `{ owned }`, or
// `{ unknown: why }` when either cannot be read.
async function recordOwnership({
  github, repo, base, area, defaultBranch,
}) {
  try {
    const loaded = await loadReaderConfig({ github, repo, ref: base }, { warn: () => {}, legacy: 'skip' });
    if (loaded.file !== YAML_FILE) return { unknown: `${base} holds no ${YAML_FILE}` };
    const { settings } = resolveConfig(loaded.config, { repo, area, facts: { defaultBranch } });
    if ((settings.own || []).includes('record')) return { owned: true, by: 'own' };
    const names = (await github.listFolder(repo, WORKFLOWS, base)).filter((n) => /\.ya?ml$/.test(n)).sort();
    const texts = [];
    for (const name of names) {
      const text = await github.getFileText(repo, `${WORKFLOWS}/${name}`, base);
      if (typeof text === 'string') texts.push(text);
    }
    if (ownedByWorkflows(texts).includes('record')) return { owned: true, by: 'workflow' };
    return { owned: false };
  } catch (e) {
    if (e instanceof GitHubError || e instanceof ReleaseError || e instanceof ConfigResolveError) {
      return { unknown: oneLine(e.message.split('\n')[0], 160) };
    }
    throw e;
  }
}

/**
 * Ask every open release PR whose check failed on an older Shipyard to check again.
 *
 * @param {object} opts
 * @param {object} opts.github    the client (lib/github.js); its token is the Start App's
 * @param {Array<{repo: string, area: string}>} opts.repos  the release repos to look at, in order
 * @param {string} opts.liveSha   the live `v0` commit: the schedule's own `job_workflow_sha`
 * @param {boolean} opts.live     post the comments (else say what would be posted)
 * @param {number} opts.now       ms since the epoch
 * @param {Set<string>} [opts.skip] `<repo>#<n>` (lower case) of the PRs the recut pass judged: left alone, counted as left
 * @returns {Promise<{rows: object[], repos: number, skipped: number, looked: number, left: number}>} one row for each PR acted
 *   on (`asked`, `would-ask`, `warned`) and for each repo or PR GitHub failed on (`error`); the counts of the repos read, the
 *   repos skipped (not on `shipyard.yml`), the release PRs looked at and the PRs left alone
 */
async function runRecheck({
  github, repos, liveSha, live, now, skip = new Set(),
}) {
  if (!SHA.test(String(liveSha))) throw new ReleaseError('the recheck needs the live Shipyard commit, 40 hex characters');
  const live7 = short(liveSha);
  const rows = [];
  let read = 0;
  let skipped = 0;
  let looked = 0;
  let left = 0;

  for (const row of repos) {
    const { repo } = row;
    const fail = (reason, pr = null) => rows.push({
      repo, pr, outcome: 'error', reason: oneLine(reason),
    });
    // Read everything and choose the repo's whole set before anything is posted.
    let chosen = [];
    let defaultBranch = null;
    try {
      const pulls = releasePulls(repo, await github.listOpenPulls(repo));
      read += 1;
      if (!pulls.length) continue;
      looked += pulls.length;
      for (const p of pulls) {
        if (skip.has(`${repo.toLowerCase()}#${p.number}`)) {
          left += 1;
          continue;
        }
        const check = newestCheck(await github.listCommitStatuses(repo, p.head.sha));
        const stamp = check ? stampOf(check.description) : null;
        if (!check || !RESTARTED.has(check.state) || stamp === live7) {
          left += 1;
          continue;
        }
        chosen.push({ p, stamp });
      }
      if (!chosen.length) continue;
      // Only a repo on shipyard.yml answers a `/recheck` (its default branch, as the comment job reads it).
      const facts = await github.repoFacts(repo);
      if (!facts) throw new GitHubError(`${repo} cannot be read with this token`, 404);
      defaultBranch = facts.defaultBranch;
      const loaded = await loadReaderConfig({ github, repo, ref: defaultBranch }, { warn: () => {}, legacy: 'skip' });
      if (loaded.file !== YAML_FILE) {
        skipped += 1;
        left += chosen.length;
        continue;
      }
      // Asked already for this head and this Shipyard: left alone, or named for a person once the ask is over an hour old.
      const toAsk = [];
      for (const c of chosen) {
        const comments = await github.listIssueComments(repo, c.p.number);
        const asked = comments.filter((x) => byStartApp(x) && markersOf(x.body).some((m) => m.head === c.p.head.sha && m.shipyard === liveSha));
        if (!asked.length) {
          toAsk.push(c);
          continue;
        }
        const first = Math.min(...asked.map((x) => Date.parse(x.created_at || '')).filter(Number.isFinite));
        const age = Number.isFinite(first) ? now - first : 0;
        if (age > HOUR_MS) {
          rows.push({
            repo, pr: c.p.number, outcome: 'warned', head: c.p.head.sha, stamp: c.stamp, ageMs: age, liveSha,
          });
        } else {
          left += 1;
        }
      }
      chosen = toAsk;
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
      fail(`could not be read: ${e.message}`);
      continue;
    }

    const owners = new Map();
    for (const { p, stamp } of chosen) {
      try {
        const base = p.base.ref;
        if (!owners.has(base)) {
          owners.set(base, await recordOwnership({
            github, repo, base, area: row.area, defaultBranch,
          }));
        }
        const owned = owners.get(base);
        const record = owned.owned || owned.unknown ? owned : null;
        const r = {
          repo, pr: p.number, outcome: live ? 'asked' : 'would-ask', head: p.head.sha, stamp, liveSha, record,
        };
        if (live) {
          await github.createIssueComment(repo, p.number, recheckComment({
            stamp, head: p.head.sha, liveSha, record, repo, number: p.number, defaultBranch,
          }));
        }
        rows.push(r);
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        fail(`the /recheck comment could not be posted: ${e.message}`, p.number);
      }
    }
  }
  return {
    rows, repos: read, skipped, looked, left,
  };
}

/** One line a person can read a row by. */
function recheckLine(r) {
  const where = `${r.repo}${r.pr ? `#${r.pr}` : ''}`;
  if (r.outcome === 'error') return `recheck: error: ${where}: ${r.reason}`;
  const live7 = short(r.liveSha);
  if (r.outcome === 'warned') {
    return `recheck: ${where} asked ${howLong(r.ageMs)} ago and its check is still not on ${live7}: start it by hand (${FALLBACK})`;
  }
  const verb = r.outcome === 'asked' ? 'asked to check again' : 'would ask to check again';
  let line = `recheck: ${where} failed on ${r.stamp || 'unstamped'}, ${verb} on ${live7}`;
  if (r.record && r.record.owned) line += `; its record is the repo's own, so start the record by hand once the new check has answered (${FALLBACK})`;
  else if (r.record && r.record.unknown) line += `; whether its record is the repo's own could not be read (${r.record.unknown}): if it is, start the record by hand once the new check has answered (${FALLBACK})`;
  return line;
}

/** The count line of a run: how many release PRs were looked at and what came of them. */
function recheckCountLine(result) {
  const n = (k) => result.rows.filter((r) => r.outcome === k).length;
  const asked = n('asked') + n('would-ask');
  const verb = n('would-ask') ? 'would be asked' : 'asked';
  const skipped = result.skipped ? `, ${result.skipped} repo${result.skipped === 1 ? '' : 's'} not on ${YAML_FILE} skipped` : '';
  return `recheck: ${result.looked} open release PR${result.looked === 1 ? '' : 's'} in ${result.repos} repo${result.repos === 1 ? '' : 's'}: ${asked} ${verb}, ${n('warned')} still not checked again after an hour, ${result.left} left alone${skipped}${n('error') ? `, ${n('error')} failed` : ''}`;
}

// Only GitHub failing fails the run: a warning is the restart working as designed, for a person to act on.
const recheckFailed = (r) => r.outcome === 'error';

module.exports = {
  runRecheck, recheckLine, recheckCountLine, recheckFailed, recheckComment, recheckMarker, markersOf, newestCheck, releasePulls, HOUR_MS,
};
