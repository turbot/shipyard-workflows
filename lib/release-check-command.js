'use strict';

// `shipyard release-check`: the release rules' status on a PR into `main` or `main-*`. Reads the PR
// event ($GITHUB_EVENT_PATH: a pull_request_target, pull_request_review or issue_comment event),
// reads the PR as GitHub holds it now, runs the thirteen rules of lib/release-check.js against a
// checkout holding every branch and tag, and sets the commit status `shipyard/release-check` on the PR's
// head, and no other: the unprefixed status it once posted beside it is gone (#847). Exit 0 when every rule passes (or the event is not for a release PR), 1 when one fails,
// 2 when the check could not run. With `--status-only` a failing rule is 0 too: the status and the annotations carry it, and
// the run ends with success (the router's run that builds the candidate, which a review's record reads only after a success).

const fs = require('node:fs');
const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { CheckError } = require('./changelog-line');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, git, parseTag } = require('./release-git');
const { parseOptions, readJson } = require('./release-args');
const { gather, evaluate, lineOf } = require('./release-check');
const { currentOf } = require('./shipyard-version');
const { parseIds, fleetLoginsOf } = require('./openers');
const { RELEASE_CHECK_WAITS, RELEASE_CHECK_MORE, RELEASE_CHECK_STATUS } = require('./record');

const setStatus = (client, repo, head, status) => client.createStatus(repo, head, { ...status, context: RELEASE_CHECK_STATUS });
const USAGE = 'usage: shipyard release-check [--event <event.json>] [--dir <checkout>] [--tag-prefix <prefix>] [--changelog <path>] [--approvers <org>/<team>] [--product <name>] [--automation-ids <id,id>] [--automation-logins <a,b>] [--fleet-logins <a,b>] [--armed-label <label>] [--area <release_area>] [--default-branch <name>] [--shipyard-sha <commit>] [--no-status] [--status-only]';
const FLAGS = {
  '--event': 'event', '--dir': 'dir', '--tag-prefix': 'tagPrefix', '--changelog': 'changelog', '--approvers': 'approvers', '--product': 'product',
  '--automation-logins': 'automationLogins', '--automation-ids': 'automationIds', '--fleet-logins': 'fleetLogins', '--armed-label': 'armedLabel',
  '--area': 'area', '--default-branch': 'defaultBranch', '--shipyard-sha': 'shipyardSha',
};
const SWITCHES = { '--no-status': 'noStatus', '--status-only': 'statusOnly' };

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

function checkOptions(opts) {
  if (!/^[A-Za-z0-9._-]*$/.test(opts.tagPrefix)) throw new ReleaseError(`--tag-prefix ${JSON.stringify(opts.tagPrefix)} is not a tag prefix`);
  if (/\.\.|^\/|^-|[\r\n]/.test(opts.changelog)) throw new ReleaseError(`--changelog must be a path inside the repo, not ${JSON.stringify(opts.changelog)}`);
  if (opts.approvers && !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(opts.approvers)) throw new ReleaseError('--approvers must be <org>/<team-slug>');
  parseIds(opts.automationIds);
  if (opts.shipyardSha !== undefined && !/^[0-9a-f]{40}$/.test(opts.shipyardSha)) throw new ReleaseError('--shipyard-sha must be a full 40-character commit');
}

// The PR number an event is about, or null with the reason it is not one to check.
function prOfEvent(event) {
  if (!event || typeof event !== 'object') throw new ReleaseError('the event is not a JSON object');
  if (event.pull_request && Number.isInteger(event.pull_request.number)) return { number: event.pull_request.number };
  // Every comment on the PR reruns it, not only /level: the runs for one PR share a queue that
  // keeps only the newest waiting run, so a skipped run could drop a rerun a review asked for.
  if (event.issue && event.issue.pull_request && Number.isInteger(event.issue.number)) return { number: event.issue.number };
  if (event.issue) return { number: null, why: 'the comment is on an issue, not a PR' };
  // A push to main, main-* or a release tag can change rules 2, 5 and 6 for every open candidate.
  if (typeof event.ref === 'string' && event.ref.startsWith('refs/')) return { push: event.ref };
  throw new ReleaseError('not a pull request, review, comment or push event');
}

function render(results) {
  return results.map((c) => `${c.ok ? 'ok  ' : c.pending ? 'WAIT' : 'FAIL'} ${c.n}. ${c.title}\n${c.detail.map((d) => `       ${d}`).join('\n')}`).join('\n');
}

function summaryText(results, head) {
  const rows = results.map((c) => `| ${c.n} | ${c.title} | ${c.ok ? 'Pass' : c.pending ? 'Waits' : 'Fail'} | ${c.detail.map((d) => d.replace(/[|\r\n]/g, ' ')).join('<br>')} |`);
  return `### Release check at \`${head.slice(0, 7)}\`\n\n| # | Rule | Result | Detail |\n|---|---|---|---|\n${rows.join('\n')}\n`;
}

// `success` when every rule passes; `waiting` when the only open rules are waiting ones (the release PR's own approval, rule 9);
// `failure` when any other rule is open.
function stateOf(results) {
  const open = results.filter((c) => !c.ok);
  if (!open.length) return 'success';
  return open.every((c) => c.pending) ? 'waiting' : 'failure';
}

// The status a state is posted as. A wait for the approval is `success`, with `Waits for an approval (9)` as its description:
// every rule the check can judge before the approval passes, and the approval itself is what GitHub's review requirement shows
// as missing, so the check reads as finished and not as still running (#782). It is no pass of rule 9: the check runs again on
// the review and judges rule 9 on the approval, and the record and the gate count this status as waiting once the head has an
// approval (lib/record.js), so `shipyard/release` is never success on it. Once the release PR has an approval that counts and another is
// what is left (an approver drove some change), the words end `from another person`: the record reads that as the approval it names.
// `shipyard/release-check` is not a required check.
const POSTED = { success: 'success', waiting: 'success', failure: 'failure' };

// GitHub cuts a status description at 140 characters. A failed or errored status ends with the Shipyard commit the check ran at
// (` (Shipyard 1a2b3c4)`), so a restart after a Shipyard release can tell a check that ran on the live `v0` from one that ran on an
// older one (#957). The text before the stamp is cut, with `…`, so the stamp stays whole. A `success` description is never stamped:
// lib/record.js reads `Waits for an approval (` at its start and ` from another person` at its end.
const MAX_DESCRIPTION = 140;
const STAMP = /^(?:.*) \(Shipyard ([0-9a-f]{7})\)$/s;

// ` (Shipyard <sha7>)` for a commit, or '' when there is none.
function shipyardStamp(sha) {
  return /^[0-9a-f]{40}$/.test(String(sha)) ? ` (Shipyard ${sha.slice(0, 7)})` : '';
}

// The seven characters of the Shipyard commit a description ends with, or null.
function stampOf(description) {
  const m = STAMP.exec(String(description || ''));
  return m ? m[1] : null;
}

// `text` and then `stamp`, in at most 140 characters; the text gives way, not the stamp.
function fit(text, stamp = '') {
  const room = MAX_DESCRIPTION - stamp.length;
  return `${text.length > room ? `${text.slice(0, room - 1)}…` : text}${stamp}`;
}

function describe(results, stamp = '') {
  const failed = results.filter((c) => !c.ok);
  if (failed.length && stateOf(results) === 'waiting') {
    return fit(`${RELEASE_CHECK_WAITS} (${failed.map((c) => c.n).join(', ')})${failed.some((c) => c.more) ? RELEASE_CHECK_MORE : ''}`);
  }
  return failed.length
    ? fit(`Fails ${failed.length} of ${results.length}: ${failed.map((c) => c.id).join(', ')}`, stamp)
    : fit(`All ${results.length} release checks pass`);
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, {
      dir: '.', tagPrefix: 'v', changelog: 'CHANGELOG.md',
    }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-check.md for the thirteen rules.\n`);
      return 0;
    }
    checkOptions(opts);
    const eventPath = opts.event || env.GITHUB_EVENT_PATH;
    if (!eventPath) throw new ReleaseError('no event: set GITHUB_EVENT_PATH or pass --event');
    const event = readJson(eventPath, 'event');
    const repo = env.GITHUB_REPOSITORY || (event.repository && event.repository.full_name);
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('no repo: set GITHUB_REPOSITORY');

    const target = prOfEvent(event);
    if (target.number === null) {
      say(`Release check skipped: ${target.why}.`);
      return 0;
    }
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });
    // The approver team is read only with APPROVERS_TOKEN: the token release-check.yml makes from the area's release App, for the
    // org with organization Members: read alone, in the caller's `release` environment (the router's check on `main`). The job's own
    // token cannot see a team, and GitHub's 404 would read as "not in the team", so with no APPROVERS_TOKEN the team is never read:
    // each `/level` is listed as one that cannot be checked, and counts for nothing.
    const teamToken = env.APPROVERS_TOKEN;
    const orgGithub = io.orgGithub || (teamToken ? createClient({ token: teamToken, apiUrl: env.GITHUB_API_URL, sleep: io.sleep }) : null);
    const options = {
      tagPrefix: opts.tagPrefix,
      changelog: opts.changelog,
      armedLabel: opts.armedLabel,
      fleetLogins: fleetLoginsOf(opts.fleetLogins),
      automationLogins: list(opts.automationLogins),
      automationIds: parseIds(opts.automationIds),
      approvers: opts.approvers || null,
      product: opts.product || null,
      area: opts.area,
      defaultBranch: opts.defaultBranch,
      warn: (line) => err.write(`${line}\n`),
    };
    const ctx = {
      repo, dir: path.resolve(opts.dir), github, orgGithub, options, opts, env, say, out, err, current: currentOf(io), moved: [],
    };

    if (target.push) {
      const open = (await github.listOpenPulls(repo)).filter((p) => p.base && lineOf(p.base.ref));
      say(`${target.push} moved: checking ${open.length} open PR${open.length === 1 ? '' : 's'} into main or main-<version>.`);
      let worst = 0;
      for (const p of open) worst = Math.max(worst, await checkOne(ctx, p.number));
      reportMoved(ctx);
      return worst;
    }
    const code = await checkOne(ctx, target.number);
    reportMoved(ctx);
    return code;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof CheckError)) throw e;
    return couldNotRun({ out, err, env, io }, e, null);
  }
}

// One PR: read it, run the rules, set its status. Exit code 0, 1 or 2 for this PR.
async function checkOne(ctx, number) {
  const {
    repo, dir, github, orgGithub, options, opts, env, say, out, current,
  } = ctx;
  let status = null;
  try {
    const pr = await github.getPull(repo, number);
    if (!pr.base || !lineOf(pr.base.ref)) {
      say(`Release check skipped: #${pr.number} goes into ${String(pr.base && pr.base.ref).slice(0, 80)}, not main or main-<version>.`);
      return 0;
    }
    if (pr.state !== 'open') {
      say(`Release check skipped: #${pr.number} is ${pr.state}.`);
      return 0;
    }
    const head = String(pr.head && pr.head.sha);
    if (!/^[0-9a-f]{40}$/.test(head)) throw new ReleaseError(`#${pr.number} has no head commit`);
    if (!opts.noStatus) status = { repo, head };

    const started = Date.now();
    const read = await gather({
      dir, repo, pr, github, orgGithub, options, current,
    });
    const results = evaluate(read);
    const state = stateOf(results);
    say(`Release check for #${pr.number} at ${head.slice(0, 7)} (${Date.now() - started} ms):\n${render(results)}`);
    for (const c of results.filter((x) => !x.ok)) out.write(`::${c.pending && state === 'waiting' ? 'notice' : 'error'} title=Release check ${c.n}::${escapeData(`#${pr.number} ${c.title}: ${c.detail.join('; ')}`)}\n`);
    summary(env, summaryText(results, head));
    // A pass, or a wait (a `success` that waits for the approval, which the record reads as no hold), is written only when it still holds. The checkout was fetched before this ran and runs
    // queue apart (one queue per PR, one for pushes), so what a newer run may have read since is read
    // again: the base's tip, the release tags, the candidate's head, title, body, base and state, its reviews and its comments. If
    // any moved, this one writes no pass. A move by a person starts a run that reads it; one by the Actions token starts none, so the
    // move is reported (`moved`) and the router starts the check again.
    let stale = false;
    if (status && state !== 'failure') {
      const sig = (list) => JSON.stringify(list.map((x) => [x.id, x.state, x.updated_at, x.body, x.user && x.user.login, x.commit_id]));
      const [tip, tags, now, reviews, comments] = await Promise.all([
        github.branchTip(repo, pr.base.ref),
        github.listTagNames(repo, options.tagPrefix),
        github.getPull(repo, pr.number),
        github.listPullReviews(repo, pr.number),
        github.listIssueComments(repo, pr.number),
      ]);
      const local = new Set(git(dir, ['tag', '--list']).split('\n').map((t) => t.trim()).filter(Boolean));
      stale = tip !== read.base || tags.some((t) => parseTag(t, options.tagPrefix) && !local.has(t))
        || String(now.head && now.head.sha) !== head || now.title !== pr.title || now.body !== pr.body || now.state !== pr.state
        || String(now.base && now.base.ref) !== pr.base.ref || sig(reviews) !== sig(read.releaseReviews) || sig(comments) !== sig(read.comments);
      if (stale) {
        ctx.moved.push(pr.number);
        say(`#${pr.number}: the base, the release tags or the PR moved while this ran: no pass is written; the run that move started writes the status, and where none came the router starts this check again.`);
      }
    }
    if (status && !stale) {
      await setStatus(github, repo, head, { state: POSTED[state], description: describe(results, shipyardStamp(opts.shipyardSha)), targetUrl: runUrl(env) });
    }
    // A check that waits for an approval did not find a rule broken, so the run ends with success. With `--status-only` a
    // failure is in the status already, and the run ends with success too.
    return state === 'failure' && !opts.statusOnly ? 1 : 0;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof CheckError)) throw e;
    return couldNotRun(ctx, e, status);
  }
}

// The PRs whose status this run did not write because something moved, as the step output `moved` (`7` or `7,9`), empty when none.
// A move by the Actions token (the record's body, the ask's comment) starts no run, so no "run that move started" may come: the
// router's job after the check reads this and starts the check again, a bounded number of times (workflows/router.yml `check-again`).
// A failed write fails the command: a silent one would leave the PR with no status and no one to start another.
function reportMoved(ctx) {
  const file = ctx.env.GITHUB_OUTPUT;
  if (!file || !ctx.moved.length) return;
  fs.appendFileSync(file, `moved=${ctx.moved.join(',')}\n`);
}

// A check that could not run is never a pass: the status says so, when there is a commit to put it on.
async function couldNotRun({
  out, err, env, github, io, opts,
}, e, status) {
  out.write(`::error title=Release check::${escapeData(e.message)}\n`);
  err.write(`shipyard release-check: ${e.message}\n`);
  if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no))/.test(e.message)) err.write(`${USAGE}\n`);
  if (status) {
    const client = github || (io && io.github) || createClient({ token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, sleep: io && io.sleep });
    const text = `Could not run: ${e.message}`;
    try {
      await setStatus(client, status.repo, status.head, {
        state: 'error', description: fit(text, shipyardStamp(opts && opts.shipyardSha)), targetUrl: runUrl(env),
      });
    } catch (e2) {
      err.write(`shipyard release-check: could not set the status either: ${e2.message}\n`);
    }
  }
  return 2;
}

function runUrl(env) {
  if (!env.GITHUB_SERVER_URL || !env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID) return undefined;
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

function summary(env, text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  } catch {
    // the summary is a courtesy; the status and the exit code are the check
  }
}

module.exports = {
  run, USAGE, CONTEXT: RELEASE_CHECK_STATUS, prOfEvent, shipyardStamp, stampOf,
};
