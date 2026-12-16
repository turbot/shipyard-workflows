'use strict';

// The recut half of the central start (#1025): after a Shipyard release moves `v0` two or more minor versions past the Shipyard that
// cut an open release PR, that PR's release data is no longer read, so it can never ship as it is. The hourly start cuts it again, or
// holds it with a reason, with no one starting anything. It runs before the recheck (lib/recheck.js), which leaves every PR this pass
// judged to it (`skip`). Per release repo:
//   - its open PRs, from the run's one list (lib/schedule-command.js memoises it); a release PR is one `releasePulls` keeps. The
//     cheap filter reads the body's release-data block, with no call: a body with no block is left alone, and so is a cut the running
//     Shipyard still reads (the same or the previous minor version, `oldCut`);
//   - a repo with an old cut whose default branch is not on `.github/shipyard.yml` is skipped, counted, and touched by nothing: its own
//     workflows answer comments, and the hourly start files it no prep job;
//   - each old cut, in turn: a PR this pass already acted on for its head and the live commit is left alone; one it closed and a person
//     opened again is held (one `/recheck` comment, never closed twice); the PR is read again the verified way (`readOldCut`), so an
//     edited body never makes the App close it; a patch line, a refusal of the new cut's plan, and a start that would file no job leave
//     the PR as it was but for one comment, first line `/recheck`, saying why and what a person does next; else the PR is closed, its
//     own stale `/prepare-again` jobs are closed, the prep job for a new cut of the same work is filed, and the closing comment links it.
//
// Each comment ends with a hidden marker naming the head and the live commit, read back only from the Start App's bot, by account ID.
// In shadow it writes nothing and says what it would do. One PR's or repo's GitHub error is its row and never stops the others.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GitHubError } = require('./github');
const { ReleaseError, Refusal } = require('./release-git');
const { loadReaderConfig } = require('./reader-config');
const { isHubKind } = require('./kinds');
const { YAML_FILE } = require('./repo-config');
const { decodeReleaseData } = require('./release-data');
const { tagOf } = require('./record');
const { oldCut } = require('./shipyard-version');
const { isStartApp } = require('./comment-command');
const { releasePulls } = require('./recheck');
const {
  readOldCut, recutPlan, recutWouldStart, recut,
} = require('./recut');

const SHA = /^[0-9a-f]{40}$/;
const MARKER = /<!-- shipyard:recut (\{[^\n]*?\}) -->/g;
const OUTCOMES = new Set(['closed', 'stayed', 'reopened']);
const BY_HAND = 'README, "Starting a release"';
const YOUNG_MS = 7 * 24 * 60 * 60 * 1000;

const oneLine = (s, max = 300) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const short = (sha) => String(sha).slice(0, 7);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const skipKey = (repo, number) => `${String(repo).toLowerCase()}#${number}`;

/** The hidden marker a recut comment ends with: the head it judged, the Shipyard commit it judged from, what it did, and the job it filed. */
function recutMarker({
  head, shipyard, outcome, job, replacedBy,
}) {
  return `<!-- shipyard:recut ${JSON.stringify({
    head, shipyard, outcome, ...(job ? { job } : {}), ...(replacedBy ? { replacedBy } : {}),
  })} -->`;
}

// Every recut marker in a comment's body, in order, with the text it was read from (`raw`) and where it starts (`at`).
function scanMarkers(body) {
  const found = [];
  for (const m of String(body ?? '').matchAll(MARKER)) {
    try {
      const v = JSON.parse(m[1]);
      if (v && SHA.test(v.head) && SHA.test(v.shipyard) && OUTCOMES.has(v.outcome)) {
        found.push({
          head: v.head,
          shipyard: v.shipyard,
          outcome: v.outcome,
          job: Number.isInteger(v.job) && v.job > 0 ? v.job : null,
          ...(Number.isInteger(v.replacedBy) && v.replacedBy > 0 ? { replacedBy: v.replacedBy } : {}),
          raw: m[0],
          at: m.index,
        });
      }
    } catch {
      // not a marker
    }
  }
  return found;
}

/** Every `{ head, shipyard, outcome, job }` (and `replacedBy`, once the comment names its replacement) the recut markers in a comment's body name (each head and Shipyard a full commit), in order. */
function recutMarkersOf(body) {
  return scanMarkers(body).map(({ raw, at, ...marker }) => marker);
}

// The one account whose markers count: the Start App's bot, by its account ID and `Bot` type. The login is never read.
const byStartApp = (c) => Boolean(c) && isStartApp(c.user);

// The by-hand gate run an approver makes to hold the PR now: the router's `gate`, which posts HOLD for a release cut too far back. The
// router's workflow runs from `main` whatever branch the PR goes into (a patch line's `main-<x.y>` has no router run), so the ref is `main`.
const gateLine = (repo, number) => `\`gh workflow run shipyard-release.yml --repo ${repo} --ref main -f action=gate -f args='{"pr":${number}}'\``;

// A hub plugin or mod (`kind: plugin` or `kind: mod`) holds no key: its gate, tag and merge-back run from turbot/shipyard's `hub-release` workflow, polled
// every 15 minutes, and it has no `/prepare-again` and no router `gate` of its own (docs/release-hub.md).
const HUB_REPO = 'turbot/shipyard';
const isHub = (kind) => isHubKind(kind);

// What holds a plugin's PR and what a person does if it is not held: the hub's gate, started by hand on `main` of turbot/shipyard. The
// hub gates only release PRs into `main` (lib/hub-due.js), so a PR into a patch line is held by nothing there, and its comment says so.
const hubHold = ({ repo, number, base }, lead) => {
  if (base && base !== 'main') return `Nothing in the hub holds this PR: its poll gates only release PRs into main, not into ${base}, so close it before anyone merges it.`;
  return `${lead}: the hub's poll (turbot/shipyard's \`hub-release\`, every 15 minutes) posts a HOLD on a release cut this far back. If it has not, anyone with write on ${HUB_REPO} starts the hub's gate by hand: \`gh workflow run hub-release.yml --repo ${HUB_REPO} --ref main -f repo=${String(repo).split('/').pop()} -f pr=${number} -f step=gate\`.`;
};

// Why the PR cannot ship as it is: who cut it and who runs now.
const whyOld = ({ tag, by, current }) => `\`${tag}\` was cut by Shipyard ${by}, and \`v0\` is now Shipyard ${current}, which does not read a release cut two or more minor versions back, so this PR cannot ship as it is.`;

/** What a person does next when the new cut could not start, by the start's reason code (or the kind of refusal). */
function nextStep(code, { job, kind } = {}) {
  if (isHub(kind)) return pluginNextStep(code, { job });
  switch (code) {
    case 'job-open':
      return `Prep job${job ? ` #${job}` : ''} is already open for the work branch: let it finish, or close it and write \`/prepare-again\` here as an area approver to start the new cut.`;
    case 'nothing-shipped':
      return 'Nothing waits to ship since the newest release tag: the work has shipped or ships nothing, so close this PR.';
    case 'release-pr-merged':
      return 'A release PR merged and waits for its tag: wait for the tag, then write `/prepare-again` here as an area approver.';
    case 'release-pr-open':
      return 'Another release PR of this repo is open, and a release is never started on top of one: once it merges or closes, write `/prepare-again` here as an area approver.';
    case 'patch-line':
    case 'refused':
      return `Cut the release again by hand (${BY_HAND}).`;
    default:
      return `Once that clears, write \`/prepare-again\` here as an area approver, or cut the release again by hand (${BY_HAND}).`;
  }
}

// A hub plugin has no comment command to start a cut in its repo: its prep job comes from the central weekly start, so a person lets that
// job finish, or closes this PR and lets the next weekly start cut the work again.
function pluginNextStep(code, { job } = {}) {
  const WEEKLY = 'the central weekly start files the next prep job for this repo (docs/release-hub.md)';
  switch (code) {
    case 'job-open':
      return `Prep job${job ? ` #${job}` : ''} is already open for the work branch: let it finish, and its new cut replaces this PR.`;
    case 'nothing-shipped':
      return 'Nothing waits to ship since the newest release tag: the work has shipped or ships nothing, so close this PR.';
    case 'release-pr-merged':
      return `A release PR merged and waits for its tag, which turbot/shipyard's hub poll makes: once it is tagged, ${WEEKLY}. This PR never ships as it is, so close it.`;
    case 'release-pr-open':
      return `Another release PR of this repo is open, and a release is never started on top of one: once it merges or closes, ${WEEKLY}. This PR never ships as it is, so close it.`;
    case 'patch-line':
      return 'A patch line is never prepared again: close this PR.';
    default:
      return `This PR never ships as it is: close it, and ${WEEKLY} once the reason above clears.`;
  }
}

/** The closing comment: why, the prep job that makes the new cut, that reopening does not make it shippable, and the marker. */
function closedComment({
  tag, by, current, job, branch, closed = [], head, liveSha,
}) {
  const stale = closed.length ? ` Prep job${closed.length === 1 ? '' : 's'} ${closed.map((n) => `#${n}`).join(', ')}, filed for an earlier \`/prepare-again\` on this PR, ${closed.length === 1 ? 'is' : 'are'} closed: a release cut this far back cannot take a new prep.` : '';
  return [
    `This release PR is closed by the hourly start. ${whyOld({ tag, by, current })}`,
    '',
    `Prep job #${job} makes a new cut of the same work, from \`${branch}\` at its tip: the fleet's release prep takes it where this repo turns it on, else the release manager runs it. The new cut opens a new release PR, with the next free number, and asks the approvers there.${stale}`,
    '',
    'Opening this PR again does not make it shippable: the next hourly start holds it with `/recheck`, and its release check fails on the new Shipyard.',
    recutMarker({
      head, shipyard: liveSha, outcome: 'closed', job,
    }),
    '',
  ].join('\n');
}

/** The comment on an old cut that stays open: first line `/recheck`, why the new cut could not start, the next step, and the marker. */
function stayedComment({
  repo, number, base, kind, tag, by, current, reason, code, job, head, liveSha,
}) {
  return [
    '/recheck',
    '',
    `${whyOld({ tag, by, current })} A new cut could not start: ${String(reason).replace(/[\r\n]+/g, ' ').replace(/[.\s]+$/, '')}.`,
    '',
    nextStep(code, { job, kind }),
    '',
    isHub(kind)
      ? hubHold({ repo, number, base }, 'Meanwhile this PR cannot merge')
      : `Meanwhile this PR cannot merge: this comment runs its release check again on the new Shipyard, which holds it. If its check still shows a pass, an approver holds it by hand: ${gateLine(repo, number)}.`,
    recutMarker({ head, shipyard: liveSha, outcome: 'stayed' }),
    '',
  ].join('\n');
}

/** The comment on an old cut this pass closed and a person opened again: first line `/recheck`, so its gate runs and holds it. */
function reopenedComment({
  repo, number, base, kind, tag, by, current, job, head, liveSha,
}) {
  return [
    '/recheck',
    '',
    `This PR was closed by the hourly start and cut again as prep job${job ? ` #${job}` : ''}, and it is open again. It cannot merge: ${whyOld({ tag, by, current })} ${isHub(kind) ? 'The' : 'This comment runs its release check again on the new Shipyard, which holds it; the'} new cut's release PR replaces it, so close this one.`,
    '',
    isHub(kind)
      ? hubHold({ repo, number, base }, 'This PR is held')
      : `If its check still shows a pass, an approver holds it by hand: ${gateLine(repo, number)}.`,
    recutMarker({ head, shipyard: liveSha, outcome: 'reopened' }),
    '',
  ].join('\n');
}

// The cheap filter: the cutter the body's release-data block names, judged against the running Shipyard with no call. `{ tag, old }`
// for a release PR whose block names a cut two or more minor versions back, else null (no tag marker, no block, a block that does not
// decode, or a cut the running Shipyard reads).
function cheapOld(pull, current) {
  const tag = tagOf(pull.body);
  if (!tag) return null;
  let found;
  try {
    found = decodeReleaseData(pull.body);
  } catch (e) {
    if (e instanceof ReleaseError) return null;
    throw e;
  }
  if (!found) return null;
  const old = oldCut({ cutter: isObject(found.payload) ? found.payload.shipyard : undefined, current });
  return old ? { tag, old } : null;
}

/**
 * Cut again, or hold, every open release PR whose release data was cut two or more minor versions before the running Shipyard.
 *
 * @param {object} opts
 * @param {object} opts.github    the client (lib/github.js), the run's memoised one; its token is the Start App's
 * @param {Array<{repo: string, area: string}>} opts.repos  the release repos to look at, in order
 * @param {string} opts.liveSha   the live `v0` commit: the schedule's own `job_workflow_sha`
 * @param {string} opts.current   the running Shipyard's tag (`currentOf`)
 * @param {boolean} opts.live     close, file and post (else say what would be done)
 * @param {number} [opts.now]     the run's time in milliseconds, for the replacement link's seven days (default: the clock)
 * @param {(opts: {repo: string, dir: string}) => Promise<void>|void} opts.clone  makes the partial clone in `dir`
 * @returns {Promise<{rows: object[], skip: Set<string>, repos: number, skipped: number, looked: number, old: number, current: string, liveSha: string}>}
 *   one row for each old cut and for each repo or PR GitHub failed on; `skip` holds `<repo>#<n>` (lower case) of every old cut judged,
 *   for the recheck to leave alone
 */
async function runRecut({
  github, repos, liveSha, current, live, clone, now = Date.now(),
}) {
  if (!SHA.test(String(liveSha))) throw new ReleaseError('the recut needs the live Shipyard commit, 40 hex characters');
  if (!current) throw new ReleaseError('the recut needs the running Shipyard version');
  const rows = [];
  const skip = new Set();
  let read = 0;
  let skipped = 0;
  let looked = 0;
  let olds = 0;

  for (const row of repos) {
    const { repo } = row;
    let candidates = [];
    let pulls = [];
    let kind;
    try {
      pulls = releasePulls(repo, await github.listOpenPulls(repo));
      read += 1;
      looked += pulls.length;
      for (const p of pulls) {
        const found = cheapOld(p, current);
        if (found) candidates.push({ p, ...found });
      }
      if (candidates.length) {
        // Only a repo on shipyard.yml answers a `/recheck`, and only it is filed for by the hourly start.
        const facts = await github.repoFacts(repo);
        if (!facts) throw new GitHubError(`${repo} cannot be read with this token`, 404);
        const loaded = await loadReaderConfig({ github, repo, ref: facts.defaultBranch }, { warn: () => {}, legacy: 'skip' });
        if (loaded.file !== YAML_FILE) {
          skipped += 1;
          continue;
        }
        kind = loaded.config && typeof loaded.config.kind === 'string' ? loaded.config.kind : undefined;
      }
    } catch (e) {
      if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
      rows.push({
        repo, pr: null, outcome: 'error', reason: oneLine(`could not be read: ${e.message}`), liveSha, current,
      });
      continue;
    }
    olds += candidates.length;
    for (const c of candidates) {
      const base = {
        repo, pr: c.p.number, tag: c.tag, by: c.old.by, current, liveSha, head: c.p.head.sha,
      };
      skip.add(skipKey(repo, c.p.number));
      try {
        const r = await judge({
          github, repo, kind, c, live, liveSha, current, clone,
        });
        if (r.outcome === 'read') skip.delete(skipKey(repo, c.p.number));
        rows.push({ ...base, ...r });
      } catch (e) {
        if (!(e instanceof GitHubError || e instanceof ReleaseError)) throw e;
        rows.push({ ...base, outcome: 'error', reason: oneLine(e.message) });
      }
    }
    await linkReplacements({
      github, repo, pulls, current, liveSha, live, now, rows,
    });
  }
  return {
    rows, skip, repos: read, skipped, looked, old: olds, current, liveSha,
  };
}

// The new release PR of a repo (decision 8): the newest of its open release PRs into `main` opened in the last 7 days whose release
// data the running Shipyard reads (so no old cut, and none with no tag marker or release data). Null when there is none.
function replacementOf(pulls, current, now) {
  let best = null;
  for (const p of pulls) {
    const opened = Date.parse(p.created_at || '');
    if (p.base.ref !== 'main' || !Number.isFinite(opened) || opened > now || now - opened > YOUNG_MS) continue;
    const tag = tagOf(p.body);
    if (!tag || cheapOld(p, current)) continue;
    try {
      if (!decodeReleaseData(p.body)) continue;
    } catch (e) {
      if (e instanceof ReleaseError) continue;
      throw e;
    }
    if (!best || p.number > best.number) best = p;
  }
  return best;
}

// The replacement link: with a young replacement in the repo, the Start App's closing comment on each unmerged release PR closed before
// it is edited once to say which release PR replaced it. Pushes a row for each link and a `pr: null` or per-PR error row, never throws
// for GitHub: that repo's error is its row. Nothing is posted anew, and a comment that names a replacement already is left as it is.
async function linkReplacements({
  github, repo, pulls, current, liveSha, live, now, rows,
}) {
  const next = replacementOf(pulls, current, now);
  if (!next) return;
  let at = null;
  try {
    const opened = Date.parse(next.created_at);
    const closed = (await github.listRecentClosedPulls(repo)).filter((p) => p && p.head && p.base && !p.merged_at
      && p.number !== next.number && /^release\/\S+$/.test(String(p.head.ref || '')) && p.base.ref === 'main'
      && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase()
      && Date.parse(p.closed_at || '') < opened).sort((a, b) => a.number - b.number);
    for (const old of closed) {
      at = old.number;
      const comments = (await github.listIssueComments(repo, old.number)).filter(byStartApp);
      const marked = comments.map((c) => ({ c, markers: scanMarkers(c.body) })).filter((x) => x.markers.some((m) => m.outcome === 'closed'));
      if (!marked.length || marked.some((x) => x.markers.some((m) => m.outcome === 'closed' && m.replacedBy))) continue;
      const { c, markers } = marked[marked.length - 1];
      const m = markers.filter((x) => x.outcome === 'closed').pop();
      if (live) {
        const body = String(c.body);
        const line = `Replaced by #${next.number}, the new release PR of this work.`;
        const linked = recutMarker({
          head: m.head, shipyard: m.shipyard, outcome: 'closed', job: m.job, replacedBy: next.number,
        });
        await github.updateIssueComment(repo, c.id, `${body.slice(0, m.at)}${line}\n${linked}${body.slice(m.at + m.raw.length)}`);
      }
      rows.push({
        repo, pr: old.number, outcome: live ? 'linked' : 'would-link', replacedBy: next.number, liveSha, current,
      });
    }
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    rows.push({
      repo, pr: at, outcome: 'error', reason: oneLine(`could not name the replacement of an old release PR: ${e.message}`), liveSha, current,
    });
  }
}

// One old cut, in order: the markers, the verified read, the patch line, the plan, the dry-run start, then the cut or the hold.
async function judge({
  github, repo, kind, c, live, liveSha, current, clone,
}) {
  const { p, tag } = c;
  const number = p.number;
  const head = p.head.sha;
  const texts = {
    repo, number, base: p.base.ref, kind, tag, by: c.old.by, current, head, liveSha,
  };

  // a. Acted on already for this head and this Shipyard.
  const comments = await github.listIssueComments(repo, number);
  const mine = comments.filter(byStartApp).flatMap((x) => recutMarkersOf(x.body)).filter((m) => m.head === head && m.shipyard === liveSha);
  const settled = mine.find((m) => m.outcome === 'reopened' || m.outcome === 'stayed');
  if (settled) return { outcome: 'done-before', before: settled.outcome };
  const closedBefore = mine.find((m) => m.outcome === 'closed');
  if (closedBefore) {
    if (live) await github.createIssueComment(repo, number, reopenedComment({ ...texts, job: closedBefore.job }));
    return { outcome: live ? 'held-reopened' : 'would-hold', job: closedBefore.job };
  }

  // b. The verified read: an edited body never closes a PR.
  const verified = await readOldCut({
    github, repo, pull: p, current,
  });
  if (verified.kind === 'read') return { outcome: 'read' };
  if (verified.kind === 'unverified') return { outcome: 'unverified', reason: oneLine(verified.reason) };
  const old = verified;
  texts.by = old.by;

  const stays = async (reason, code, more = {}) => {
    if (live) {
      await github.createIssueComment(repo, number, stayedComment({
        ...texts, reason, code, job: more.job,
      }));
    }
    return {
      outcome: live ? 'stayed' : 'would-stay', reason: oneLine(reason), code, ...more,
    };
  };

  // c. A patch line is never prepared again.
  if (p.base.ref !== 'main') return stays(`it goes into ${p.base.ref}, a patch line, and a patch line is never prepared again`, 'patch-line');

  // d. and e. The plan and the dry-run start, on a partial clone.
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-recut-'));
    await clone({ repo, dir });
    let plan;
    try {
      plan = await recutPlan({
        github, repo, number, old, tag, dir,
      });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return await stays(e.message, 'refused');
    }
    const would = await recutWouldStart({
      plan, github, repo, dir, number,
    });
    if (!would.start) {
      const r = would.result;
      if (r && r.code === 'error') throw new ReleaseError(`the start could not decide: ${r.reason}`);
      return await stays(r ? `${r.branch} ${r.outcome}: ${r.reason}` : 'no branch was decided', r ? r.code : undefined, r && r.job ? { job: r.job } : {});
    }
    if (!live) return { outcome: 'would-close', branch: plan.branch, stale: plan.stale };
    const done = await recut({
      github,
      repo,
      number,
      plan,
      dir,
      staleWords: `Closed by the hourly start: ${tag} on #${number} was cut by Shipyard ${old.by}, which Shipyard ${current} does not read, so no new prep can be applied to it, and a new cut starts instead.`,
      startedReply: ({ job, closed }) => closedComment({
        ...texts, job, branch: plan.branch, closed,
      }),
    });
    if (done.outcome === 'stayed') {
      // A race: the dry run said yes and the real start filed nothing, so `recut` opened the PR again.
      if (done.code === 'error') throw new ReleaseError(`the start failed, and #${number} is open again: ${done.reason}`);
      return await stays(done.reason, done.code, { closedJobs: done.closed });
    }
    return {
      outcome: 'closed', job: done.job, branch: plan.branch, closedJobs: done.closed,
    };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const DID = {
  closed: (r) => `closed, prep job #${r.job} files the new cut`,
  'would-close': () => 'would close, and file a prep job for the new cut',
  stayed: (r) => `left open: ${r.reason}`,
  'would-stay': (r) => `would leave open: ${r.reason}`,
  'held-reopened': () => 'reopened, asked to recheck',
  'would-hold': () => 'reopened, would ask to recheck',
  'done-before': (r) => `left: handled already for this head and Shipyard (${r.before})`,
  read: (r) => `left: Shipyard ${r.current} reads its verified release data`,
  unverified: (r) => `left: the release data does not verify: ${r.reason}`,
};

/** One line a person can read a row by. */
function recutLine(r) {
  const where = `${r.repo}${r.pr ? `#${r.pr}` : ''}`;
  if (r.outcome === 'error') return `recut: error: ${where}${r.tag ? ` (${r.tag})` : ''}: ${r.reason}`;
  if (r.outcome === 'linked') return `recut: ${where} replaced by #${r.replacedBy}`;
  if (r.outcome === 'would-link') return `recut: ${where}: would name #${r.replacedBy} on #${r.pr}`;
  const did = DID[r.outcome] ? DID[r.outcome](r) : r.outcome;
  return `recut: ${where} (${r.tag}, cut by Shipyard ${r.by}, running ${r.current} at ${short(r.liveSha)}): ${did}`;
}

/** The count line of a run: how many release PRs were looked at, how many were cut too far back, and what came of them. */
function recutCountLine(result) {
  const n = (...k) => result.rows.filter((r) => k.includes(r.outcome)).length;
  const s = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const shadow = n('would-close', 'would-stay', 'would-hold') > 0;
  const parts = shadow
    ? [`${n('closed', 'would-close')} would be closed`, `${n('stayed', 'would-stay')} would be left open`, `${n('held-reopened', 'would-hold')} reopened would be asked to recheck`]
    : [`${n('closed')} closed`, `${n('stayed')} left open`, `${n('held-reopened')} reopened asked to recheck`];
  parts.push(`${n('done-before')} handled before`, `${n('unverified')} left unverified`);
  if (n('read')) parts.push(`${n('read')} read after all`);
  if (n('linked')) parts.push(`${s(n('linked'), 'closed release PR')} now name${n('linked') === 1 ? 's' : ''} the PR that replaced ${n('linked') === 1 ? 'it' : 'them'}`);
  if (n('would-link')) parts.push(`${s(n('would-link'), 'closed release PR')} would be told which PR replaced ${n('would-link') === 1 ? 'it' : 'them'}`);
  if (result.skipped) parts.push(`${s(result.skipped, 'repo')} not on ${YAML_FILE} skipped`);
  if (n('error')) parts.push(`${n('error')} failed`);
  return `recut: ${s(result.looked, 'open release PR')} in ${s(result.repos, 'repo')}, ${result.old} cut two or more minor versions before ${result.current}: ${parts.join(', ')}`;
}

// Only GitHub (or a clone, or the start) failing fails the run: a PR left open, held or unverified is the pass working as designed.
const recutFailed = (r) => r.outcome === 'error';

module.exports = {
  runRecut, recutLine, recutCountLine, recutFailed, recutMarker, recutMarkersOf, closedComment, stayedComment, reopenedComment, nextStep,
};
