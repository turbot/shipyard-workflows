'use strict';

// `shipyard release-gate --pr <number> --dir <checkout> --results <results.json> [--release-run <run id>] [...]`:
// count the release PR's verdict again, as the record does for a review, and post it on the PR's head as a check run named
// `shipyard/release`, with the area's release App's token (docs/release-gate.md). `main` accepts that name only from that App,
// so only this step can make a release PR pass.
//
// Two tokens, never mixed: GITHUB_TOKEN (the job's, read-only in effect) reads the PR, its reviews, its checks and the release
// run; RELEASE_TOKEN (the App's, made for this repo with `checks: write` alone) posts the one check run. Nothing is read from
// the PR's code but as data: the checkout holds the candidate's files, and this command is run from the published copy.
//
// The verdict is the record's own (`releaseStatus`): success only for SHIP with the head's approval seen and nothing else open;
// in_progress while a step is open or the approval is not there yet; failure for HOLD, and for a PR whose body names no
// release run (nothing then shows what was tested). Exit 0 when the check is posted, whatever it says; 1 when refused (not a
// release PR, or the PR moved while it was read: the record of the new head posts its own); 2 when it could not run.
//
// `--wait-checks <minutes>` (0, the default, waits for nothing): when the one step open is a check still running (the PR is approved at its
// head and the verdict says SHIP, but a check is running), the gate posts that, then looks every minute for up to that many minutes and
// posts the verdict it finds. A look is cheap: the PR's head and the checks and statuses on the commits the count read (3 to 5 requests, not the
// ~8 a PR in the release costs a full count, which the repo's `github.token` allows 1,000 an hour to share). The release is counted in full
// again when one of the checks it waits on has failed, when none of them is still running (one check ending well while others run starts no
// count, so a CI matrix ending job by job is counted twice, not once a job), on a push, and once when the time is up. A check that ends starts no
// workflow of the repo's own, so nothing else would count again (docs/release-gate.md). A check still running when the time is up leaves the
// check in progress, as before.
//
// The repo is GITHUB_REPOSITORY, the workflow's own, for every in-repo caller. turbot/shipyard's `hub-release` workflow gates a hub
// plugin's release from outside it (docs/release-hub.md): it names the repo with `--repo`, and with `--area` and `--kind` the gate
// refuses (exit 1, before the PR is read) a repo whose `release_area` is not the area or whose `main` config is not that kind. Its
// two tokens are then the hub App's, both made for that one repo. The count settings (`--ask-workflow`, `--ignore-checks`,
// `--fleet-logins`, `--armed-label`, `--changelog`) work the same for `--repo`: the central caller passes the ones the plugin's
// router record passes, so the two count the same record.

const { createClient, GitHubError } = require('./github');
const { LintError } = require('./lint-prep');
const { ReleaseError, Refusal, lineOf } = require('./release-git');
const { OldCutRefusal } = require('./release-data');
const { parseOptions, need } = require('./release-args');
const { readRecord, shipyardOf } = require('./record-command');
const { RELEASE_STATUS, releaseStatus, clean } = require('./record');
const { readRecord: readPage } = require('./release-pr');
const { currentOf } = require('./shipyard-version');
const { checkRunFinished } = require('./check-run');
const { KINDS } = require('./config');
const { kindList } = require('./kinds');
const { checkHubRepo } = require('./hub-due');

const USAGE = 'usage: shipyard release-gate --pr <number> --results <results.json> [--release-run <run id>] [--dir <checkout>] [--shipyard-sha <commit>] [--changelog <path>] [--armed-label <label>] [--fleet-logins <a,b>] [--ignore-checks <a,b>] [--ask-workflow <file>] [--gate-workflow <file>] [--repo <owner>/<name>] [--area <release_area>] [--kind <kind>] [--wait-checks <minutes>]';
const FLAGS = {
  '--pr': 'pr', '--dir': 'dir', '--results': 'results', '--release-run': 'releaseRun', '--shipyard-sha': 'shipyardSha', '--changelog': 'changelog',
  '--armed-label': 'armedLabel', '--fleet-logins': 'fleetLogins', '--ignore-checks': 'ignoreChecks', '--ask-workflow': 'askWorkflow', '--gate-workflow': 'gateWorkflow',
  '--repo': 'repo', '--area': 'area', '--kind': 'kind', '--wait-checks': 'waitChecks',
};
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const AREA = /^[a-z0-9][a-z0-9-]{0,62}$/;
// How often the gate looks again while it waits for a check to end (`--wait-checks`), and the longest it may wait.
const POLL_MS = 60 * 1000;
const WAIT_MAX_MINUTES = 60;
// Only the checks and statuses the count waits on, by name (the names the record shows as running): one the record leaves out (an ignored
// one, one outside `tests`, the gate's own run) is no reason to count the release in full again, and each full count costs about 8 requests
// for each PR in it.
// Where each check the count waits on stands now, by its newest run or status: 'going', 'failed' or 'done'. A name the lists no longer show
// is 'done', so the count reads it. A run that ended in anything but success, neutral or skipped is 'failed', as the record reads it.
const PASSED_RUN = new Set(['success', 'neutral', 'skipped']);
function waitedStates({ checkRuns, statuses }, waited) {
  const newest = new Map();
  const keep = (key, order, state) => { if (!newest.has(key) || order > newest.get(key).order) newest.set(key, { order, state }); };
  checkRuns.filter((r) => r && waited.has(clean(r.name, 60))).forEach((r, i) => keep(`run ${clean(r.name, 60)}`, Number(r.id) || -i, !checkRunFinished(r) ? 'going' : PASSED_RUN.has(r.conclusion) ? 'done' : 'failed'));
  // The status API lists the newest first.
  statuses.filter((st) => st && waited.has(clean(st.context, 60))).forEach((st, i) => keep(`status ${clean(st.context, 60)}`, Number(st.id) || -i, st.state === 'pending' ? 'going' : st.state === 'success' ? 'done' : 'failed'));
  return [...newest.values()].map((x) => x.state);
}
const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const ASK_WORKFLOW = /^[A-Za-z0-9_][A-Za-z0-9._-]*\.ya?ml$/;

/**
 * The record's verdict as the check run `shipyard/release` shows it.
 *   failure -> completed, failure;  pending -> in_progress (the check is not met);  success -> completed, success.
 */
function checkOf(verdict) {
  const base = { name: RELEASE_STATUS, title: verdict.description, summary: verdict.description };
  if (verdict.state === 'success') return { ...base, status: 'completed', conclusion: 'success' };
  if (verdict.state === 'failure') return { ...base, status: 'completed', conclusion: 'failure' };
  return { ...base, status: 'in_progress' };
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { dir: '.', changelog: 'CHANGELOG.md' });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-gate.md.\n`);
      return 0;
    }
    const shipyard = shipyardOf(opts.shipyardSha, io.publishedRemote);
    if (opts.askWorkflow !== undefined && !ASK_WORKFLOW.test(opts.askWorkflow)) throw new ReleaseError('--ask-workflow must be the file name of a workflow in .github/workflows (ask.yml)');
    // The gate's own caller, whose run on `main` is no test of a commit the build was made from (a re-ship builds main's tip).
    if (opts.gateWorkflow !== undefined && !ASK_WORKFLOW.test(opts.gateWorkflow)) throw new ReleaseError('--gate-workflow must be the file name of a workflow in .github/workflows (release-gate.yml)');
    if (/\.\.|^\/|^-|[\r\n]/.test(opts.changelog)) throw new ReleaseError(`--changelog must be a path inside the repo, not ${JSON.stringify(opts.changelog)}`);
    const prNumber = Number(need(opts, 'pr', '--pr'));
    if (!Number.isInteger(prNumber) || prNumber < 1) throw new ReleaseError('--pr must be the release PR\'s number');
    if (opts.releaseRun !== undefined && !/^[1-9]\d{0,18}$/.test(opts.releaseRun)) throw new ReleaseError('--release-run must be the id of a workflow run (digits)');
    need(opts, 'results', '--results');
    if (opts.repo !== undefined && !REPO.test(opts.repo)) throw new ReleaseError('--repo must be a repo, as <owner>/<name>');
    if (opts.area !== undefined && !AREA.test(opts.area)) throw new ReleaseError(`--area must be a release area's name, not ${JSON.stringify(opts.area).slice(0, 60)}`);
    if (opts.kind !== undefined && !kindList(opts.kind)) throw new ReleaseError(`--kind must be one of ${KINDS.join(', ')} (or several joined by commas)`);
    const waitChecks = opts.waitChecks === undefined ? 0 : Number(opts.waitChecks);
    if (opts.waitChecks !== undefined && (!/^\d{1,2}$/.test(opts.waitChecks) || waitChecks > WAIT_MAX_MINUTES)) throw new ReleaseError(`--wait-checks must be a whole number of minutes, 0 to ${WAIT_MAX_MINUTES}`);
    const repo = opts.repo || env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('release-gate needs GITHUB_REPOSITORY, as <owner>/<name>, or --repo');
    // Both tokens are needed before anything is read: a gate that can read and not post would leave `main` waiting with no word why.
    const readToken = env.GITHUB_TOKEN || env.GH_TOKEN;
    const gateToken = env.RELEASE_TOKEN;
    if (!readToken) throw new ReleaseError('release-gate needs GITHUB_TOKEN, to read the release PR');
    if (!gateToken) throw new ReleaseError('release-gate needs RELEASE_TOKEN, the release App\'s token, to post the check');
    if (readToken === gateToken) throw new ReleaseError('RELEASE_TOKEN must be the release App\'s token, not the one that reads the PR');
    const api = { apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL };
    const github = io.github || createClient({ token: readToken, ...api, sleep: io.sleep });
    const poster = io.poster || createClient({ token: gateToken, ...api, sleep: io.sleep });
    // A repo of another area, or of another kind, is never gated from here: refused before its PR is read.
    await checkHubRepo({
      github, repo, area: opts.area, kind: opts.kind, warn: (line) => err.write(`Warning: ${line}\n`),
    });

    // An open release PR of the repo, or a Refusal: the PR is read again for a verdict that names no record.
    const openReleasePull = async () => {
      const pull = await github.getPull(repo, prNumber);
      if (pull.state !== 'open' || !/^release\/\d+\.\d+\.\d+$/.test(String(pull.head && pull.head.ref)) || String(pull.head.repo && pull.head.repo.full_name).toLowerCase() !== repo.toLowerCase()
        || !pull.base || lineOf(pull.base.ref) === null) {
        throw new Refusal(`#${prNumber} is not an open release PR of ${repo}`);
      }
      return pull;
    };
    // The count: the PR's head, its link and the verdict, with the record it came from (null when the page names no release run or the
    // cut is too old to read). `unreadRules` is set when this run's own read of the rules failed and the page says no person's approval is
    // needed: see below.
    const count = async () => {
      if (opts.releaseRun === undefined) {
        // The page names no release run, so nothing shows what was tested: not a pass. The PR is still checked to be a release PR.
        const pull = await openReleasePull();
        return {
          head: pull.head.sha,
          url: pull.html_url,
          verdict: { state: 'failure', description: 'HOLD: the release PR names no release run, so nothing shows what was tested' },
          record: null,
          unreadRules: null,
        };
      }
      // The record reads the repo from GITHUB_REPOSITORY: here it is the one gated, `--repo` or the workflow's own.
      try {
        const read = await readRecord({
          opts: { ...opts, fromCandidate: true, review: true }, env: { ...env, GITHUB_REPOSITORY: repo }, github, out, err, shipyard, current: currentOf(io),
        });
        const verdict = releaseStatus(read.record);
        // The gate reads GitHub's rules itself (`releaseApproval: none`): a read that fails counts as a review required, so the verdict waits
        // for an approval. Where the page the record wrote says no person's approval is needed, nobody was asked for one, so this run ends
        // red, below, and says why, never leaving the release pending with nobody told. A release a person has approved at the head passes
        // all the same (the approval row is met), and its run stays green.
        const { approval } = read.record.rows;
        const rules = approval.stillNeeded && approval.stillNeeded.github;
        const page = readPage(read.fresh.body);
        const waited = new Set(read.record.rows.tested.checks.filter((x) => x.result === 'waiting').map((x) => x.name));
        const unreadRules = rules && rules.unread && approval.state !== 'pass' && verdict.state === 'pending' && !(page && page.needsApproval === true) ? rules : null;
        return {
          head: read.head, url: read.fresh.html_url, verdict, record: read.record, unreadRules, shas: read.watched.shas, waited,
        };
      } catch (e) {
        if (!(e instanceof OldCutRefusal)) throw e;
        // A release cut two or more minor versions back is not read, and `main` must not merge it: a success posted before `v0` moved
        // stays on its head unless this check says otherwise, so the check fails and says the release is cut again (docs/release-gate.md).
        const pull = await openReleasePull();
        return {
          head: pull.head.sha,
          url: pull.html_url,
          verdict: {
            state: 'failure',
            description: `HOLD: this release was cut by Shipyard ${String(e.by).slice(0, 80)}, two or more minor versions before this Shipyard ${String(e.current).slice(0, 20)}, so it is not read and is cut again`,
          },
          record: null,
          unreadRules: null,
        };
      }
    };
    // One look while it waits, read from the PR and the checks the count waits on, and never from the release. It says why the release is
    // to be counted in full, or that it is not: the PR moved (closed, or a push), a check waited on failed (the record holds the release
    // for it at once, so the wait is over), or none of them is still going. A check that ends well while others go starts no count, so a
    // CI matrix that ends job by job is counted twice, not once a job.
    const lookAt = async (c) => {
      const pull = await github.getPull(repo, prNumber);
      if (pull.state !== 'open' || pull.head.sha !== c.head) return 'moved';
      const checkRuns = [];
      const statuses = [];
      for (const sha of c.shas) {
        checkRuns.push(...await github.listCheckRuns(repo, sha));
        statuses.push(...await github.listCommitStatuses(repo, sha));
      }
      const states = waitedStates({ checkRuns, statuses }, c.waited);
      return states.includes('failed') ? 'failed' : states.includes('going') ? 'going' : 'idle';
    };
    // The count reads the record, which may judge a check still running (or not failed) where the look reads it as ended (a status that
    // says it waits). One count for that is enough: after it, only a push or the time being up counts again, never one count a minute.
    let spent = false;
    const post = async ({ head, url, verdict }) => {
      if (!/^[0-9a-f]{40}$/.test(String(head))) throw new ReleaseError(`the head of #${prNumber} is not a commit`);
      const check = checkOf(verdict);
      try {
        await poster.createCheckRun(repo, {
          ...check, headSha: head, detailsUrl: url || `https://github.com/${repo.split('/').map(encodeURIComponent).join('/')}/pull/${prNumber}`,
        });
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        throw new ReleaseError(`${RELEASE_STATUS} could not be posted on ${head.slice(0, 7)}: ${e.message}. The release App needs Checks: write on this repo (docs/release-gate.md)`);
      }
      out.write(`Posted ${RELEASE_STATUS} on ${head.slice(0, 7)}: ${check.status === 'completed' ? check.conclusion : check.status}, ${verdict.description}\n`);
    };

    let counted = await count();
    // Waiting for a check to end: only when a check still running is the one step open (the release PR is approved at its head). With the
    // approval still to come, the review that gives it starts the gate again, which counts the check as it then stands.
    const waitsOnCheck = (c) => Boolean(c.record) && c.verdict.state === 'pending' && c.record.rows.tested.waiting.length > 0 && c.record.rows.approval.state === 'pass';
    let posted = null;
    if (waitChecks > 0) {
      const sleep = io.sleep || realSleep;
      for (let looks = Math.floor((waitChecks * 60 * 1000) / POLL_MS); looks > 0 && waitsOnCheck(counted); looks--) {
        // Say so on the PR before the first wait: the check is in progress for a reason a person can read.
        if (!posted) {
          await post(counted);
          posted = counted;
        }
        await sleep(POLL_MS);
        // A full count for a reason above, and once when the time is up.
        const why = looks === 1 ? 'time' : await lookAt(counted);
        if (why === 'going') spent = false;
        if (why !== 'going' && ((why !== 'idle' && why !== 'failed') || !spent)) {
          counted = await count();
          spent = (why === 'idle' || why === 'failed') && waitsOnCheck(counted);
        }
      }
    }
    // A verdict already posted is not posted again.
    if (!posted || posted.head !== counted.head || posted.verdict.state !== counted.verdict.state || posted.verdict.description !== counted.verdict.description) await post(counted);
    const { unreadRules } = counted;
    if (unreadRules) {
      err.write(`shipyard release-gate: the rules GitHub applies to ${clean(unreadRules.branch || 'the release branch', 80)} could not be read, so a review is taken as required and ${RELEASE_STATUS} waits for an approval, `
        + 'but the release PR\'s page says no approval is needed, so nobody has been asked. Run the gate again once GitHub\'s rules can be read, or ask an approver by hand.\n');
      return 2;
    }
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard release-gate: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof LintError || e instanceof GitHubError)) throw e;
    err.write(`shipyard release-gate: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE, checkOf };
