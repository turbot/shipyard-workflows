'use strict';

// A stuck release is named once, where its team will see it (#1026). Two kinds are stuck:
//
//   - a prep job the fleet gave up on: an open issue with the fleet's release label and its blocked label, whose body holds a
//     prep-job block of this repo (lib/prep-job.js). It counts an hour after the label went on, so the note the fleet leaves
//     with it has landed and a block that clears at once is never named;
//   - a release PR approved more than a day ago and still open: a `release/` branch of the repo into `main` or `main-<x.y>`
//     (lib/recheck.js `releasePulls`) with an approval of its current head, by a person, that is over a day old and not
//     withdrawn by a standing request for changes.
//
// `findStuck` only reads. `nameStuck` posts one message for each item not yet named, in the repo's `ask.channel` (the ask's
// own, lib/ask-command.js) or, with none, in the channel the run already posts its other findings to; and only then writes the
// note that keeps it from posting again: one comment by the Start App's bot, ending in a hidden marker. A marker counts only
// from that account, by ID. Nothing here is kept apart from that comment, so a stuck release that moves (merged, closed,
// unblocked, cut again) leaves the list by being no longer found, and one that is stuck again by another head is a new one.
//
// A repo GitHub fails on is a problem, never a stop: the others are still read and named.

const { GitHubError } = require('./github');
const { SlackError } = require('./slack');
const { ReleaseError } = require('./release-git');
const { RELEASE, BLOCKED } = require('./fleet-labels');
const { parseJob, productOf } = require('./prep-job');
const { releasePulls, HOUR_MS } = require('./recheck');
const { isStartApp } = require('./comment-command');
const { isFleet } = require('./record');
const { fleetLoginsOf, FLEET_APP_IDS } = require('./openers');
const { loadReaderConfig } = require('./reader-config');
const { hasSecret } = require('./clean');
const { slackText } = require('./ask');
const { CHANNEL } = require('./ask-command');
const { CHANNEL: FALLBACK_CHANNEL } = require('./schedule-unset');

const DAY_MS = 24 * HOUR_MS;
// The fleet's note, as the fleet marks its own comments (`<!-- fleet-agent -->`, or the name a repo writes it under).
const AGENT_MARKER = /<!--\s*[A-Za-z0-9_-]*agent\s*-->/;
// The label as it was named when it went on: a repo's labels were renamed (`agent:blocked`, now `fleet:blocked`), and an event keeps
// the name of its day.
const BLOCKED_EVENT = /^[a-z]+:blocked$/;
// The note comes with the label or just after it: a comment up to this long before the label still counts.
const NOTE_SLACK_MS = 10 * 60 * 1000;
const REASON_MAX = 300;
const MARKER = /<!-- shipyard:stuck (\{[^\n]*?\}) -->/g;
const SHA = /^[0-9a-f]{40}$/;

const oneLine = (s, max = 300) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ---------------------------------------------------------------------------------------------------------------------
// The note that says an item was named

/** The note's comment: a line for people, then the marker only a machine reads. */
function stuckComment({ kind, head = null, channel, at }) {
  const what = kind === 'pr' ? 'This release PR was approved more than a day ago and is still open' : "This release's prep job is blocked";
  const data = { v: 1, kind, ...(head ? { head } : {}) };
  return `${what}, so Shipyard named it in ${channel} on ${new Date(at).toISOString().slice(0, 10)}. It names a stuck release once.\n\n<!-- shipyard:stuck ${JSON.stringify(data)} -->\n`;
}

/** Every `{ kind, head? }` the markers of a comment name, in order. */
function markersOf(body) {
  const found = [];
  for (const m of String(body ?? '').matchAll(MARKER)) {
    try {
      const v = JSON.parse(m[1]);
      if (v && v.v === 1 && (v.kind === 'prep' || (v.kind === 'pr' && SHA.test(String(v.head))))) found.push({ kind: v.kind, ...(v.head ? { head: v.head } : {}) });
    } catch {
      // not a marker
    }
  }
  return found;
}

// Whether a comment by the Start App's bot (the only account whose marker counts) names this item.
const namesItem = (comments, item) => (comments || []).some((c) => c && isStartApp(c.user)
  && markersOf(c.body).some((m) => m.kind === item.kind && (item.kind === 'prep' || m.head === item.head)));

// ---------------------------------------------------------------------------------------------------------------------
// Reading

// Whether the fleet wrote a comment: its Apps by account ID, or its human account by login. A marker in anyone else's comment counts for
// nothing, so a stranger on a public repo cannot choose what Shipyard says in the team's channel.
const byFleet = (user) => Boolean(user) && ((user.type === 'Bot' && FLEET_APP_IDS.includes(user.id))
  || (user.type !== 'Bot' && fleetLoginsOf().includes(String(user.login || '').toLowerCase())));

// What blocked a job, from the fleet's own note: its first sentence, with no secret in it.
function reasonOf(body) {
  const text = String(body || '').replace(/<!--[\s\S]*?-->/g, '').trim();
  const paragraph = oneLine(text.split(/\n\s*\n/)[0] || '', 1000);
  if (!paragraph) return null;
  const sentence = /^(.+?[.!?])(?:\s|$)/.exec(paragraph);
  const line = oneLine(sentence && sentence[1].length >= 20 ? sentence[1] : paragraph.replace(/:$/, '.'), REASON_MAX);
  return hasSecret(line) ? '(redacted)' : line;
}

const stamp = (v) => {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : null;
};

async function prepJobs({ github, repo, now }) {
  const found = [];
  for (const issue of await github.listOpenIssuesByLabel(repo, BLOCKED)) {
    if (!(issue.labels || []).some((l) => l && l.name === RELEASE)) continue;
    const job = parseJob(issue.body);
    if (!job || job.repo.toLowerCase() !== repo.toLowerCase()) continue;
    const labelled = (await github.listIssueEvents(repo, issue.number))
      .filter((e) => e && e.event === 'labeled' && e.label && BLOCKED_EVENT.test(String(e.label.name))).map((e) => stamp(e.created_at)).filter((t) => t !== null);
    // No event: when it went on is not known, and the job is stuck from now (the issue's own dates move with every comment).
    const since = labelled.length ? Math.max(...labelled) : null;
    if (since !== null && now - since < HOUR_MS) continue;
    const comments = await github.listIssueComments(repo, issue.number);
    const note = comments.filter((c) => c && byFleet(c.user) && AGENT_MARKER.test(String(c.body || '')) && (since === null || (stamp(c.created_at) ?? since) >= since - NOTE_SLACK_MS)).pop();
    found.push({
      kind: 'prep',
      repo,
      number: issue.number,
      url: `https://github.com/${repo}/issues/${issue.number}`,
      since: since === null ? null : new Date(since).toISOString(),
      reason: (note && reasonOf(note.body)) || 'the fleet left no note saying why',
      branch: job.branch,
      named: namesItem(comments, { kind: 'prep' }),
    });
  }
  return found;
}

// When a PR has been approved at its head: the oldest approval still standing, or null. A reviewer's last say counts (a dismissal
// clears it); a person's request for changes that stands means it is not approved; the fleet's and a bot's reviews never count.
function approvedSince(reviews, head, fleet) {
  const last = new Map();
  for (const r of reviews || []) {
    const login = r && r.user && r.user.login;
    if (!login || isFleet(r.user, fleet)) continue;
    const state = String(r.state || '').toUpperCase();
    const key = login.toLowerCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') last.set(key, { state, commit: r.commit_id || null, at: stamp(r.submitted_at) });
    else if (state === 'DISMISSED') last.delete(key);
  }
  const standing = [...last.values()];
  if (standing.some((r) => r.state === 'CHANGES_REQUESTED')) return null;
  const at = standing.filter((r) => r.state === 'APPROVED' && r.commit === head && r.at !== null).map((r) => r.at);
  return at.length ? Math.min(...at) : null;
}

async function approvedPulls({ github, repo, now, fleet }) {
  const found = [];
  for (const p of releasePulls(repo, await github.listOpenPulls(repo))) {
    const at = approvedSince(await github.listPullReviews(repo, p.number), p.head.sha, fleet);
    if (at === null || now - at <= DAY_MS) continue;
    const comments = await github.listIssueComments(repo, p.number);
    found.push({
      kind: 'pr',
      repo,
      number: p.number,
      url: `https://github.com/${repo}/pull/${p.number}`,
      since: new Date(at).toISOString(),
      head: p.head.sha,
      tag: String(p.head.ref).replace(/^release\//, ''),
      base: p.base.ref,
      named: namesItem(comments, { kind: 'pr', head: p.head.sha }),
    });
  }
  return found;
}

/**
 * The stuck releases of the repos, read only.
 *
 * @param {object} opts
 * @param {object} opts.github  the client (lib/github.js)
 * @param {Array<{repo: string}>} opts.repos  the release repos to read
 * @param {number} opts.now  ms since the epoch
 * @returns {Promise<{items: object[], problems: string[]}>} `items` are every stuck release, oldest first, each with `named`:
 *   whether the Start App's note says it was named; `problems` are the repos or kinds GitHub failed on, one line each
 */
async function findStuck({ github, repos, now }) {
  const fleet = new Set(fleetLoginsOf());
  const items = [];
  const problems = [];
  for (const { repo } of repos) {
    for (const [what, read] of [['prep jobs', prepJobs], ['release PRs', approvedPulls]]) {
      try {
        items.push(...await read({ github, repo, now, fleet }));
      } catch (e) {
        if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
        problems.push(`the ${what} of ${repo} could not be read: ${oneLine(e.message)}`);
      }
    }
  }
  items.sort((a, b) => (stamp(a.since) ?? Infinity) - (stamp(b.since) ?? Infinity) || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number));
  return { items, problems };
}

// ---------------------------------------------------------------------------------------------------------------------
// Saying so

// How long ago, in whole days or hours, for a person.
function howLongAgo(since, now) {
  const at = stamp(since);
  if (at === null) return 'a while ago';
  const hours = Math.max(0, Math.floor((now - at) / HOUR_MS));
  if (hours >= 48) return `${Math.floor(hours / 24)} days ago`;
  if (hours >= 24) return '1 day ago';
  return `${hours} hour${hours === 1 ? '' : 's'} ago`;
}

// A zero-width space after each dot of a name keeps a product named like a domain from becoming a link in a notification.
const plainName = (value, max) => slackText(value, max).replace(/\.(?=[A-Za-z0-9])/g, '.\u200b');
const slackUrl = (url) => String(url).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * The message for an item, in plain text (Slack shows a name or a reason as typed, never as a mention or a link).
 * @param {object} item
 * @param {number} now
 * @param {boolean} [fallback]  the repo has no `ask.channel`, so the message says where it should have gone
 */
function stuckMessage(item, now, fallback = false) {
  const product = plainName(productOf(item.repo), 80);
  const lines = item.kind === 'pr'
    ? [`The release PR of ${product} ${slackText(item.tag, 40)} was approved ${howLongAgo(item.since, now)} and is still open. Can someone merge it, or close it if it should not ship?`]
    : [`The release of ${product} is stuck: the fleet blocked its prep job ${howLongAgo(item.since, now)}, so no release PR opens until someone looks at it.`];
  lines.push(`\u2022 ${slackUrl(item.url)}`);
  if (item.kind === 'prep') lines.push('', `What blocked it: ${slackText(item.reason, REASON_MAX)}`);
  if (fallback) lines.push('', `${plainName(item.repo, 100)} has no ask.channel, so this is posted here.`);
  return lines.join('\n');
}

// The repo's `ask.channel`, as the ask reads it, at the first ref that sets one; null when none does or the file cannot be read.
async function askChannel(github, repo, refs) {
  for (const ref of refs) {
    let loaded;
    try {
      loaded = await loadReaderConfig({ github, repo, ref }, { warn: () => {} });
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
      continue;
    }
    const ask = loaded.config && loaded.config.ask;
    if (ask && typeof ask.channel === 'string' && CHANNEL.test(ask.channel)) return ask.channel;
  }
  return null;
}

/**
 * Post a message for each item not yet named, and write its note. Never throws for GitHub or Slack failing: the item's row says so.
 *
 * @param {object} opts
 * @param {object} opts.github
 * @param {{postMessage: Function}|null} opts.slack  null: no token, so nothing is posted
 * @param {object[]} opts.items  `findStuck`'s
 * @param {boolean} opts.live  post and write (else say what would be)
 * @param {number} opts.now
 * @returns {Promise<{rows: object[], problems: string[]}>} a row for each item: `{ item, outcome: 'named' | 'would-name' | 'already' | 'error', channel?, reason? }`
 */
async function nameStuck({
  github, slack, items, live, now,
}) {
  const rows = [];
  const problems = [];
  const defaults = new Map();
  const channels = new Map();
  for (const item of items) {
    if (item.named) {
      rows.push({ item, outcome: 'already' });
      continue;
    }
    const fail = (reason) => {
      rows.push({ item, outcome: 'error', reason: oneLine(reason) });
      problems.push(`${item.repo}#${item.number}: ${oneLine(reason)}`);
    };
    let posted = false;
    try {
      const { repo } = item;
      const key = `${repo}@${item.kind === 'pr' ? item.base : item.branch}`;
      if (!channels.has(key)) {
        if (!defaults.has(repo)) defaults.set(repo, await github.defaultBranch(repo));
        const refs = [...new Set([item.kind === 'pr' ? item.base : item.branch, defaults.get(repo)].filter(Boolean))];
        channels.set(key, await askChannel(github, repo, refs));
      }
      const asked = channels.get(key);
      const channel = asked || FALLBACK_CHANNEL;
      if (!live) {
        rows.push({ item, outcome: 'would-name', channel, fallback: !asked });
        continue;
      }
      if (!slack) {
        fail('not posted: SHIPYARD_SLACK_BOT_TOKEN is not set');
        continue;
      }
      await slack.postMessage(channel, stuckMessage(item, now, !asked));
      posted = true;
      await github.createIssueComment(repo, item.number, stuckComment({
        kind: item.kind, head: item.head, channel, at: now,
      }));
      rows.push({
        item, outcome: 'named', channel, fallback: !asked,
      });
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof SlackError || e instanceof ReleaseError)) throw e;
      if (e instanceof SlackError) fail(`not posted: ${e.message}`);
      else if (posted) fail(`posted, but its note could not be written (${e.message}), so the next run posts it again`);
      else fail(e.message);
    }
  }
  return { rows, problems };
}

/** One line a person can read an item by. */
function stuckLine(r, now) {
  const { item } = r;
  const what = item.kind === 'pr' ? `release PR ${item.tag} approved ${howLongAgo(item.since, now)}` : `prep job blocked ${howLongAgo(item.since, now)}`;
  const where = `${item.repo}#${item.number}`;
  const to = r.channel ? ` in ${r.channel}${r.fallback ? ' (no ask.channel)' : ''}` : '';
  const verb = {
    named: 'named', 'would-name': 'would name', already: 'named already', error: 'error',
  }[r.outcome];
  return `stuck: ${where} ${what}: ${verb}${to}${r.reason ? `: ${r.reason}` : ''}`;
}

/** The count line of a run. */
function stuckCountLine(items, rows) {
  const n = (k) => rows.filter((r) => r.outcome === k).length;
  const named = n('named') + n('would-name');
  return `stuck: ${items.length} stuck release${items.length === 1 ? '' : 's'}: ${named} ${n('would-name') ? 'would be named' : 'named'}, ${n('already')} named already${n('error') ? `, ${n('error')} failed` : ''}`;
}

module.exports = {
  DAY_MS, findStuck, nameStuck, stuckMessage, stuckComment, stuckLine, stuckCountLine, markersOf, reasonOf, approvedSince, howLongAgo,
};
