'use strict';

// A stuck release is named once, where its team will see it (#1026). Two kinds are stuck for every repo, and a third for a repo that opts in:
//
//   - a prep job the fleet gave up on: an open issue with the fleet's release label and its blocked label, whose body holds a
//     prep-job block of this repo (lib/prep-job.js). It counts an hour after the label went on, so the note the fleet leaves
//     with it has landed and a block that clears at once is never named;
//   - a release PR approved more than a day ago and still open: a `release/` branch of the repo into `main` or `main-<x.y>`
//     (lib/recheck.js `releasePulls`) with an approval of its current head, by a person, that is over a day old and not
//     withdrawn by a standing request for changes.
//
//   - a merged release PR whose release never finished (#1119, lib/unfinished.js), for a repo that turned it on with
//     `stuck: { unfinished: true }`: no release tag for its version, or a tag with no published GitHub Release, once nothing on its
//     merge commit is still running and its next step is not a person's. A release that is out but whose merge-back did not land is
//     named too, as a smaller note (`mergeback`). One still running, one waiting for a person's `/shipped`, a re-ship under review
//     and a plugin the hub has not tagged are only listed in the report. The note's marker holds the Slack message's channel and
//     `ts`, and a later pass that finds the release done replies in that thread once and writes a `finished` marker.
//
// `findStuck` only reads. `nameStuck` posts one message for each item not yet named, in the repo's `ask.channel` (the ask's
// own, lib/ask-command.js) or, with none, in the channel the run already posts its other findings to; and only then writes the
// note that keeps it from posting again: one comment by the Start App's bot, ending in a hidden marker. A marker counts only
// from that account, by ID. Nothing here is kept apart from that comment, so a stuck release that moves (merged, closed,
// unblocked, cut again) leaves the list by being no longer found, and one that is stuck again by another head is a new one.
//
// A repo GitHub fails on is a problem, never a stop: the others are still read and named.

const { GitHubError } = require('./github');
const { readUnfinished } = require('./unfinished');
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
// The kinds of the third check: a note carries the Slack message it was posted as (`channel` and `ts`), a `finished` marker says which
// note it answers.
const THREAD_KINDS = ['unfinished', 'mergeback'];
const SLACK_CHANNEL = /^[#A-Za-z0-9._-]{2,80}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,10}$/;

const oneLine = (s, max = 300) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ---------------------------------------------------------------------------------------------------------------------
// The note that says an item was named

/**
 * The note's comment: a line for people, then the marker only a machine reads. A note of the third check also carries `slack`, the
 * `{ channel, ts }` the message came back with, so a later pass can reply in its thread.
 */
function stuckComment({
  kind, head = null, channel, at, slack = null,
}) {
  const what = {
    pr: 'This release PR was approved more than a day ago and is still open',
    unfinished: 'This release merged and did not finish',
    mergeback: "This release is out, but its merge-back did not land",
  }[kind] || "This release's prep job is blocked";
  const data = {
    v: 1, kind, ...(head ? { head } : {}), ...(slack ? { channel: slack.channel, ts: slack.ts } : {}),
  };
  const tail = THREAD_KINDS.includes(kind) ? ' and replies in that thread once it is done' : '';
  return `${what}, so Shipyard named it in ${channel} on ${new Date(at).toISOString().slice(0, 10)}. It names a stuck release once${tail}.\n\n<!-- shipyard:stuck ${JSON.stringify(data)} -->\n`;
}

/** The note that closes an `unfinished` or `mergeback` note (`of`) at `head`: written after the reply, so the next pass leaves it. */
function finishedComment({ of, head, at }) {
  const what = of === 'mergeback' ? 'The merge-back of this release landed' : 'This release is out';
  return `${what}, so Shipyard replied in the thread of its note on ${new Date(at).toISOString().slice(0, 10)}.\n\n<!-- shipyard:stuck ${JSON.stringify({ v: 1, kind: 'finished', of, head })} -->\n`;
}

/** Every `{ kind, head?, ... }` the markers of a comment name, in order. */
function markersOf(body) {
  const found = [];
  for (const m of String(body ?? '').matchAll(MARKER)) {
    try {
      const v = JSON.parse(m[1]);
      if (!v || v.v !== 1) continue;
      if (v.kind === 'prep') found.push({ kind: 'prep' });
      else if (v.kind === 'pr' && SHA.test(String(v.head))) found.push({ kind: 'pr', head: v.head });
      else if (THREAD_KINDS.includes(v.kind) && SHA.test(String(v.head)) && SLACK_CHANNEL.test(String(v.channel)) && SLACK_TS.test(String(v.ts))) {
        found.push({
          kind: v.kind, head: v.head, channel: v.channel, ts: v.ts,
        });
      } else if (v.kind === 'finished' && THREAD_KINDS.includes(v.of) && SHA.test(String(v.head))) found.push({ kind: 'finished', of: v.of, head: v.head });
    } catch {
      // not a marker
    }
  }
  return found;
}

// Whether a comment by the Start App's bot (the only account whose marker counts) names this item.
const namesItem = (comments, item) => (comments || []).some((c) => c && isStartApp(c.user)
  && markersOf(c.body).some((m) => m.kind === item.kind && (item.kind === 'prep' || m.head === item.head)));

// The notes of the third check on a PR that no `finished` marker closes yet, by the Start App's bot alone: `[{ kind, head, channel, ts }]`.
function openNotes(comments) {
  const markers = (comments || []).filter((c) => c && isStartApp(c.user)).flatMap((c) => markersOf(c.body));
  return markers.filter((m) => THREAD_KINDS.includes(m.kind) && !markers.some((f) => f.kind === 'finished' && f.of === m.kind && f.head === m.head));
}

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

// The merged releases of a repo that opted in (lib/unfinished.js), as items to name, rows only to list, and notes to clear.
async function unfinishedReleases({ github, repo, now }) {
  const out = { items: [], waiting: [], clears: [] };
  const read = await readUnfinished({ github, repo, now });
  if (!read) return out;
  const commentsOf = new Map();
  const comments = async (pull) => {
    if (!commentsOf.has(pull.number)) commentsOf.set(pull.number, await github.listIssueComments(repo, pull.number));
    return commentsOf.get(pull.number);
  };
  for (const v of read.versions) {
    const [pull] = v.pulls;
    const base = {
      repo,
      number: pull.number,
      url: `https://github.com/${repo}/pull/${pull.number}`,
      since: new Date(Date.parse(pull.merged_at)).toISOString(),
      head: pull.merge_commit_sha,
      tag: v.tag,
      version: v.version,
      base: pull.base.ref,
      reason: v.reason,
    };
    if (v.state === 'waiting') {
      out.waiting.push({ ...base, kind: 'waiting' });
    } else if (v.state === 'unfinished') {
      out.items.push({ ...base, kind: 'unfinished', named: namesItem(await comments(pull), { kind: 'unfinished', head: base.head }) });
    }
    const mb = v.mergeBack;
    if (v.state === 'done' && mb && mb.landed === false && mb.evidence && !mb.running) {
      out.items.push({
        ...base,
        kind: 'mergeback',
        reason: `${mb.evidence}, and ${mb.workBranch} does not hold ${v.tag}`,
        workBranch: mb.workBranch,
        named: namesItem(await comments(pull), { kind: 'mergeback', head: base.head }),
      });
    }
    // A note on any PR of the version whose release is now done, or whose merge-back landed, is answered once.
    for (const p of v.pulls) {
      if (v.state !== 'done') break;
      for (const note of openNotes(await comments(p))) {
        if (note.kind === 'mergeback' && !(mb && mb.landed === true)) continue;
        out.clears.push({
          kind: 'clear',
          of: note.kind,
          repo,
          number: p.number,
          url: `https://github.com/${repo}/pull/${p.number}`,
          tag: v.tag,
          head: note.head,
          channel: note.channel,
          ts: note.ts,
          releaseUrl: v.release ? v.release.url : null,
          workBranch: mb ? mb.workBranch : read.defaultBranch,
        });
      }
    }
  }
  return out;
}

/**
 * The stuck releases of the repos, read only.
 *
 * @param {object} opts
 * @param {object} opts.github  the client (lib/github.js)
 * @param {Array<{repo: string}>} opts.repos  the release repos to read
 * @param {number} opts.now  ms since the epoch
 * @returns {Promise<{items: object[], waiting: object[], clears: object[], problems: string[]}>} `items` are every stuck release, oldest
 *   first, each with `named`: whether the Start App's note says it was named; `waiting` are the merged releases that are not finished
 *   and not named (the report lists them); `clears` are the notes whose release is now out, to answer once; `problems` are the repos
 *   or kinds GitHub failed on, one line each
 */
async function findStuck({ github, repos, now }) {
  const fleet = new Set(fleetLoginsOf());
  const items = [];
  const waiting = [];
  const clears = [];
  const problems = [];
  const guard = async (what, repo, read) => {
    try {
      return await read();
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
      problems.push(`the ${what} of ${repo} could not be read: ${oneLine(e.message)}`);
      return null;
    }
  };
  for (const { repo } of repos) {
    for (const [what, read] of [['prep jobs', prepJobs], ['release PRs', approvedPulls]]) {
      items.push(...(await guard(what, repo, () => read({ github, repo, now, fleet }))) || []);
    }
    const merged = await guard('merged release PRs', repo, () => unfinishedReleases({ github, repo, now }));
    if (merged) {
      items.push(...merged.items);
      waiting.push(...merged.waiting);
      clears.push(...merged.clears);
    }
  }
  const byAge = (a, b) => (stamp(a.since) ?? Infinity) - (stamp(b.since) ?? Infinity) || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.number - b.number);
  items.sort(byAge);
  waiting.sort(byAge);
  return {
    items, waiting, clears, problems,
  };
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
  let lines;
  if (item.kind === 'pr') {
    lines = [`The release PR of ${product} ${slackText(item.tag, 40)} was approved ${howLongAgo(item.since, now)} and is still open. Can someone merge it, or close it if it should not ship?`];
  } else if (item.kind === 'unfinished') {
    lines = [`The release of ${product} ${slackText(item.tag, 40)} merged ${howLongAgo(item.since, now)} and did not finish: ${slackText(item.reason, REASON_MAX)}.`];
  } else if (item.kind === 'mergeback') {
    lines = [`${product} ${slackText(item.tag, 40)} is out, but its merge-back did not land: ${slackText(item.reason, REASON_MAX)}. The next release of the repo is refused until it does.`];
  } else {
    lines = [`The release of ${product} is stuck: the fleet blocked its prep job ${howLongAgo(item.since, now)}, so no release PR opens until someone looks at it.`];
  }
  lines.push(`\u2022 ${slackUrl(item.url)}`);
  if (item.kind === 'prep') lines.push('', `What blocked it: ${slackText(item.reason, REASON_MAX)}`);
  if (item.kind === 'unfinished') {
    lines.push('', `To finish it: run the failed job again as a person, comment /shipped on the release PR where the repo wires it, or start a re-ship with shipyard start --reship ${slackText(item.version, 20)}.`);
  }
  if (item.kind === 'mergeback') {
    lines.push('', `Merge its merge-back PR, or merge ${slackText(item.base, 40)} into ${slackText(item.workBranch, 60)} with a merge commit.`);
  }
  if (fallback) lines.push('', `${plainName(item.repo, 100)} has no ask.channel, so this is posted here.`);
  return lines.join('\n');
}

/** The reply that answers a note in its thread once the release is out (or its merge-back landed). */
function clearMessage(clear) {
  if (clear.of === 'mergeback') return `The merge-back of ${slackText(clear.tag, 40)} landed: ${slackText(clear.workBranch, 60)} holds the tag.`;
  return clear.releaseUrl ? `${slackText(clear.tag, 40)} is out: ${slackUrl(clear.releaseUrl)}` : `${slackText(clear.tag, 40)} is out: a newer release holds its changes.`;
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
 * @param {object[]} [opts.clears]  `findStuck`'s: the notes whose release is out, each answered once in its thread
 * @param {boolean} opts.live  post and write (else say what would be)
 * @param {number} opts.now
 * @returns {Promise<{rows: object[], cleared: object[], problems: string[]}>} a row for each item: `{ item, outcome: 'named' | 'would-name' | 'already' | 'error', channel?, reason? }`;
 *   a row for each clear: `{ item, outcome: 'cleared' | 'would-clear' | 'error', reason? }`
 */
async function nameStuck({
  github, slack, items, clears = [], live, now,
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
      const at = item.kind === 'prep' ? item.branch : item.base;
      const key = `${repo}@${at}`;
      if (!channels.has(key)) {
        if (!defaults.has(repo)) defaults.set(repo, await github.defaultBranch(repo));
        const refs = [...new Set([at, defaults.get(repo)].filter(Boolean))];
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
      const answer = await slack.postMessage(channel, stuckMessage(item, now, !asked));
      posted = true;
      await github.createIssueComment(repo, item.number, stuckComment({
        kind: item.kind, head: item.head, channel, at: now, slack: THREAD_KINDS.includes(item.kind) ? { channel: answer.channel, ts: answer.ts } : null,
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
  const cleared = await clearNotes({
    github, slack, clears, live, now, problems,
  });
  return { rows, cleared, problems };
}

// Answer each note whose release is out, once: one reply in the note's own Slack thread, then a comment with a `finished` marker. A
// reply that fails writes nothing, so the next pass tries again; a reply that went out whose comment failed is tried again too (said so).
async function clearNotes({
  github, slack, clears, live, now, problems,
}) {
  const rows = [];
  for (const clear of clears) {
    const fail = (reason) => {
      rows.push({ item: clear, outcome: 'error', reason: oneLine(reason) });
      problems.push(`${clear.repo}#${clear.number}: ${oneLine(reason)}`);
    };
    if (!live) {
      rows.push({ item: clear, outcome: 'would-clear' });
      continue;
    }
    if (!slack) {
      fail('not replied: SHIPYARD_SLACK_BOT_TOKEN is not set');
      continue;
    }
    let replied = false;
    try {
      await slack.postMessage(clear.channel, clearMessage(clear), { threadTs: clear.ts });
      replied = true;
      await github.createIssueComment(clear.repo, clear.number, finishedComment({ of: clear.of, head: clear.head, at: now }));
      rows.push({ item: clear, outcome: 'cleared' });
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof SlackError || e instanceof ReleaseError)) throw e;
      if (e instanceof SlackError) fail(`not replied: ${e.message}`);
      else if (replied) fail(`replied, but its note could not be written (${e.message}), so the next run replies again`);
      else fail(e.message);
    }
  }
  return rows;
}

/** One line a person can read an item by. */
function stuckLine(r, now) {
  const { item } = r;
  const what = {
    pr: `release PR ${item.tag} approved ${howLongAgo(item.since, now)}`,
    unfinished: `release ${item.tag} merged ${howLongAgo(item.since, now)} and not finished (${oneLine(item.reason)})`,
    mergeback: `release ${item.tag} is out, merge-back not landed (${oneLine(item.reason)})`,
  }[item.kind] || `prep job blocked ${howLongAgo(item.since, now)}`;
  const where = `${item.repo}#${item.number}`;
  const to = r.channel ? ` in ${r.channel}${r.fallback ? ' (no ask.channel)' : ''}` : '';
  const verb = {
    named: 'named', 'would-name': 'would name', already: 'named already', error: 'error',
  }[r.outcome];
  return `stuck: ${where} ${what}: ${verb}${to}${r.reason ? `: ${r.reason}` : ''}`;
}

/** The line for a merged release that is not finished and not named: it waits, and the report lists it. */
function stuckWaitingLine(item, now) {
  return `stuck: ${item.repo}#${item.number} release ${item.tag} merged ${howLongAgo(item.since, now)} and waiting, not named (${oneLine(item.reason)})`;
}

/** The line for a note answered in its thread (or one that would be). */
function stuckClearLine(r) {
  const { item } = r;
  const what = item.of === 'mergeback' ? `merge-back of release ${item.tag} landed` : `release ${item.tag} is out`;
  const verb = { cleared: 'replied in its note\'s thread', 'would-clear': 'would reply in its note\'s thread', error: 'error' }[r.outcome];
  return `stuck: ${item.repo}#${item.number} ${what}: ${verb}${r.reason ? `: ${r.reason}` : ''}`;
}

/** The count line of a run. */
function stuckCountLine(items, rows) {
  const n = (k) => rows.filter((r) => r.outcome === k).length;
  const named = n('named') + n('would-name');
  return `stuck: ${items.length} stuck release${items.length === 1 ? '' : 's'}: ${named} ${n('would-name') ? 'would be named' : 'named'}, ${n('already')} named already${n('error') ? `, ${n('error')} failed` : ''}`;
}

module.exports = {
  DAY_MS, findStuck, nameStuck, stuckMessage, stuckComment, finishedComment, clearMessage, stuckLine, stuckWaitingLine, stuckClearLine, stuckCountLine, markersOf, reasonOf, approvedSince, howLongAgo,
};
