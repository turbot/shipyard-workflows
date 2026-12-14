'use strict';

// What follows a ship: the repo's own `test-shipped.yml` (the distro tests of a CLI) is started on the default branch with the tag as
// their `version` input, and Shipyard waits for each run and reports its result, which the workflow itself never does
// (docs/release-gate.md, "What `test-shipped.yml` reports"). A workflow only passes or fails.
//
//   runAfterShip   starts each workflow, finds the run it started and waits for every run to end, up to a limit. Returns one result per
//                  workflow: `passed`, `failed` (the run ended with anything but success), `timed-out` (the limit came first) or
//                  `not-started` (GitHub refused the start, or no run appeared). Nothing is read from a run but its status. With
//                  `onlyOwn` it names a run only while it is the one run since the start (`run: 0` otherwise).
//   reportComment  the report's comment on the release PR; `reportStateOf` reads one back, only in exactly that shape.
//   resultsOf      the results of a report, checked: they arrive as the one `args` of a dispatch, so every field has a shape.
//   runMisfit      why a run is not one the `after-ship` job could have started for the release, or null: the report reads every
//                  result from such a run (lib/after-ship-report-command.js), never from the dispatch.
//   resultOfRun    what a run came to, read as `runAfterShip` reads it; `newestRun` the newest run of a list that fits.
//   reportText     the words of the reply in the release's Slack thread and of the comment on the release PR.
//
// No file is read and no process is run. The clock and the sleep are the caller's, so a test never waits.

const { GitHubError } = require('./github');
const { latestRunId } = require('./docs-publish');

const WORKFLOW_FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const CONCLUSION = /^[a-z_]{1,30}$/;
const RESULTS = Object.freeze(['passed', 'failed', 'timed-out', 'not-started']);
const DEFAULT_WAIT_MINUTES = 30;
const MAX_WAIT_MINUTES = 180;
// The most workflows the command starts and a report lists (the router passes one, `test-shipped.yml`).
const MAX_WORKFLOWS = 21;
const POLL_MS = 20 * 1000;
// How long GitHub may take to show the run a dispatch started.
const DISCOVER_MS = 5 * 60 * 1000;

const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const oneLine = (value, max = 120) => {
  const text = String(value).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * @param {object} i
 * @param {object} i.github       `createClient`'s answer (`listDispatchedRuns`, `dispatchWorkflow`)
 * @param {string} i.repo         `<owner>/<name>`
 * @param {string} i.ref          the branch the workflows run on (the default branch)
 * @param {string} i.tag          the release tag, their `version` input
 * @param {string[]} i.files      the workflow files, each of `WORKFLOW_FILE`'s shape
 * @param {number} i.waitMs       how long to wait for the runs to end, all together, from the last start
 * @param {boolean} [i.onlyOwn]   name a run only while it is the one run since the start (a repo that sets `announceAfterShip`, whose
 *                                announcement a pass decides): with two or more, none is named (`run: 0`) and the result is what they all came to
 * @param {(line: string) => void} [i.say]
 * @returns {Promise<{workflow: string, result: string, run: number, conclusion?: string, detail?: string}[]>}  in the order of `files`
 */
async function runAfterShip({
  github, repo, ref, tag, files, waitMs, pollMs = POLL_MS, discoverMs = DISCOVER_MS, now = Date.now, sleep = sleepFor, say = () => {}, onlyOwn = false,
}) {
  const results = files.map((workflow) => ({ workflow, result: null, run: 0 }));
  const lines = new Map();
  for (const entry of results) {
    try {
      lines.set(entry.workflow, await latestRunId(github, repo, entry.workflow));
      await github.dispatchWorkflow(repo, entry.workflow, ref, { version: tag });
      say(`Started ${entry.workflow} on ${ref} for ${tag}.\n`);
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      entry.result = 'not-started';
      entry.detail = `GitHub would not start it (${e.status || 'no answer'}): it must exist on ${oneLine(ref, 60)} and take workflow_dispatch with an input version`;
      say(`Could not start ${entry.workflow}: ${entry.detail}\n`);
    }
  }

  const started = now();
  const deadline = started + waitMs;
  for (;;) {
    for (const entry of results.filter((r) => r.result === null)) {
      let runs;
      try {
        runs = await github.listDispatchedRuns(repo, entry.workflow);
      } catch (e) {
        // A read that fails now may answer at the next look: the wait goes on, and the limit still ends it.
        if (!(e instanceof GitHubError)) throw e;
        continue;
      }
      const line = lines.get(entry.workflow);
      const fresh = runs.filter((r) => r && Number.isSafeInteger(r.id) && r.id > line && (!r.head_branch || r.head_branch === ref)).sort((a, b) => a.id - b.id);
      if (onlyOwn && (entry.unnamed || fresh.length > 1)) {
        // More than one run since the line: another release's start in the same minute, or one by hand. Which is this release's
        // cannot be told here, so none is named (`run: 0`), and the report then proves the release only from one whose run name names
        // the tag (lib/after-ship-report-command.js). The wait goes on until every one of them has ended, so the report reads a
        // finished run.
        if (!entry.unnamed) say(`More than one run of ${entry.workflow} started after ${tag}'s start, so none is named as this release's.\n`);
        entry.unnamed = true;
        entry.run = 0;
        if (!fresh.length || fresh.some((r) => r.status !== 'completed')) continue;
        const bad = fresh.find((r) => r.conclusion !== 'success');
        entry.result = bad ? 'failed' : 'passed';
        if (bad) entry.conclusion = CONCLUSION.test(String(bad.conclusion)) ? String(bad.conclusion) : 'failure';
        say(`${entry.workflow} (${fresh.length} runs, none named) ${bad ? `ended ${entry.conclusion}` : 'passed'}.\n`);
        continue;
      }
      const ours = entry.run ? runs.find((r) => r && r.id === entry.run) : fresh[0];
      if (ours) entry.run = ours.id;
      if (!ours) {
        if (now() - started >= discoverMs) {
          entry.result = 'not-started';
          entry.detail = 'no run of it appeared after the start';
        }
        continue;
      }
      if (ours.status !== 'completed') continue;
      if (ours.conclusion === 'success') {
        entry.result = 'passed';
      } else {
        entry.result = 'failed';
        entry.conclusion = CONCLUSION.test(String(ours.conclusion)) ? String(ours.conclusion) : 'failure';
      }
      say(`${entry.workflow} (run ${entry.run}) ${entry.result === 'passed' ? 'passed' : `ended ${entry.conclusion}`}.\n`);
    }
    const open = results.filter((r) => r.result === null);
    if (!open.length) break;
    if (now() + pollMs > deadline) {
      for (const entry of open) {
        entry.result = 'timed-out';
        say(`${entry.workflow} had not ended after ${Math.round(waitMs / 60000)} minutes.\n`);
      }
      break;
    }
    await sleep(pollMs);
  }
  return results;
}

/**
 * The results a report dispatch carries, checked and copied: a list of 1 to 21 `{workflow, result, run, conclusion?}`. Returns the
 * list, or throws a TypeError naming the first thing wrong.
 */
function resultsOf(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_WORKFLOWS) throw new TypeError(`results must list 1 to ${MAX_WORKFLOWS} workflows`);
  return value.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new TypeError(`results[${i}] must be an object`);
    if (typeof r.workflow !== 'string' || !WORKFLOW_FILE.test(r.workflow)) throw new TypeError(`results[${i}].workflow must be a workflow file name`);
    if (!RESULTS.includes(r.result)) throw new TypeError(`results[${i}].result must be one of ${RESULTS.join(', ')}`);
    if (!Number.isSafeInteger(r.run) || r.run < 0) throw new TypeError(`results[${i}].run must be a run id, or 0 for none`);
    const out = { workflow: r.workflow, result: r.result, run: r.run };
    if (r.conclusion !== undefined) {
      if (typeof r.conclusion !== 'string' || !CONCLUSION.test(r.conclusion)) throw new TypeError(`results[${i}].conclusion must be one word of lower-case letters`);
      out.conclusion = r.conclusion;
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// A result read from GitHub
//
// The report never states a result on the dispatch's word (decision: docs/release-gate.md, "What `test-shipped.yml` reports"). A run it
// names, and the run it looks for where a result names none, must be a run the `after-ship` job could have started: a
// `workflow_dispatch` run of this repo (never a fork's), of `.github/workflows/<file>`, on the default branch, made at or after the
// release's commit. `runMisfit` is that one test, for both.

const lower = (s) => String(s || '').toLowerCase();
// A run's workflow file, `.github/workflows/<file>`; GitHub may add `@<ref>`.
const workflowPath = (run) => String((run && run.path) || '').replace(/@.*$/, '');
const sameRepo = (run, repo) => {
  const of = (x) => lower(x && x.full_name);
  return of(run.repository) === lower(repo) && (!run.head_repository || of(run.head_repository) === lower(repo));
};
const shown = (value, max = 60) => JSON.stringify(oneLine(value || '', max));

/**
 * Why `run` is not a run of `workflow` that the `after-ship` job could have started for the release, in words, or null when it is
 * one. `since` is the release commit's date (ISO 8601).
 * @param {object} run  GitHub's run (`getWorkflowRun`, or an entry of `listDispatchedRuns`)
 * @param {{repo: string, workflow: string, defaultBranch: string, since: string}} at
 * @returns {string|null}
 */
function runMisfit(run, {
  repo, workflow, defaultBranch, since,
}) {
  if (!run || typeof run !== 'object') return 'is not a run';
  if (!sameRepo(run, repo)) return `is not a run of ${repo}'s own branches: a fork's run is never reported`;
  if (workflowPath(run) !== `.github/workflows/${workflow}`) return `is a run of ${shown(workflowPath(run) || 'no workflow', 80)}, not of .github/workflows/${workflow}`;
  if (run.event !== 'workflow_dispatch') return `is a ${shown(run.event || 'no')} run, not a workflow_dispatch`;
  if (run.head_branch !== defaultBranch) return `ran on ${shown(run.head_branch || 'no branch')}, not on ${defaultBranch}, the default branch`;
  const made = Date.parse(String(run.created_at || ''));
  if (!Number.isFinite(made)) return 'has no date it was made';
  if (made < Date.parse(since)) return `was made at ${oneLine(run.created_at, 40)}, before the release's commit (${oneLine(since, 40)})`;
  return null;
}

/**
 * What a run came to, read from the run as `runAfterShip` reads it: completed with success is `passed`, completed with anything
 * else `failed` (with its conclusion), and not completed `timed-out`.
 * @returns {{workflow: string, result: string, run: number, conclusion?: string}}
 */
function resultOfRun(workflow, run) {
  if (run.status !== 'completed') return { workflow, result: 'timed-out', run: run.id };
  if (run.conclusion === 'success') return { workflow, result: 'passed', run: run.id };
  return {
    workflow, result: 'failed', run: run.id, conclusion: CONCLUSION.test(String(run.conclusion)) ? String(run.conclusion) : 'failure',
  };
}

// Whether `text` names the release tag as a whole word: `v1.5.0` in `Test v1.5.0` but not in `v1.5.01`, `v1.5.0-rc1` or `xv1.5.0`.
function tagInText(text, tag) {
  const t = String(text || '');
  for (let at = t.indexOf(tag); at !== -1; at = t.indexOf(tag, at + 1)) {
    const before = t.charAt(at - 1);
    const after = t.slice(at + tag.length, at + tag.length + 2);
    if (/[A-Za-z0-9._+-]/.test(before)) continue;
    if (/^[A-Za-z0-9_+-]/.test(after) || /^\.[A-Za-z0-9]/.test(after)) continue;
    return true;
  }
  return false;
}

// The newest of the runs that fit, by id (GitHub numbers runs in the order it makes them), or null for none.
const newestRun = (runs, at) => runs
  .filter((r) => r && Number.isSafeInteger(r.id) && r.id > 0 && !runMisfit(r, at))
  .reduce((top, r) => (!top || r.id > top.id ? r : top), null);

/**
 * The newest run that fits whose own name (its `run-name`, which a repo may make from the `version` input) names `tag` as a whole word,
 * or null. Only such a run can be told to be this release's when the `after-ship` job named none: GitHub does not give a run's inputs,
 * and a run that fits but names no release may be another's.
 */
const tiedRun = (runs, at, tag) => newestRun(runs.filter((r) => r && (tagInText(r.display_title, tag) || tagInText(r.name, tag))), at);

const passedAll = (results) => results.every((r) => r.result === 'passed');

// What proves a release whose test was still running when Shipyard stopped waiting, once it has passed: the report read again, never the
// test again (a new run of it is a new verdict, for Fleet a new canary one).
const LATE_STEP = 'Once that run has ended and passed, run this after-ship-report run again (Re-run all jobs, or dispatch the action again): it reads the run, proves the release with no new test and starts the held announcement.';

// What a result says about the workflow, in words.
function describe(r, { waitMinutes }) {
  switch (r.result) {
    case 'passed': return 'passed';
    case 'failed': return `failed (${(r.conclusion || 'failure').replace(/_/g, ' ')})`;
    case 'timed-out': return `had not finished after ${waitMinutes} minutes, so Shipyard stopped waiting`;
    default: return 'was not started: GitHub refused it, or no run of it appeared';
  }
}

/**
 * The words of a report, as plain lines, one for each workflow, with the run's address where there is a run. The Slack reply and the
 * PR comment are made from these. Every piece is a checked shape (the tag, the workflow names, the conclusion words), never text from
 * outside that needs cleaning.
 * `pending` is the result of a run the `after-ship` job named for this release that was still running (a `timed-out` result with a run),
 * the one run whose later pass proves the release when the report is read again; any other run may be another release's.
 * `page` is true for a repo whose config sets a changelog page: only then does the proved line speak of one.
 * @returns {{ headline: string, lines: string[] }}
 */
function reportText({
  tag, results, repo, serverUrl = 'https://github.com', waitMinutes = DEFAULT_WAIT_MINUTES, liveAfterShip = false, proved = passedAll(results), pending = null, page = false,
}) {
  const bad = results.filter((r) => r.result !== 'passed');
  const n = results.length;
  const headline = passedAll(results)
    ? `The post-release ${n === 1 ? 'check' : 'checks'} of ${tag} passed.`
    : `The post-release ${bad.length === 1 && n === 1 ? 'check' : 'checks'} of ${tag} did not pass: ${bad.length} of ${n}.`;
  const lines = results.map((r) => {
    const link = r.run > 0 ? ` ${serverUrl.replace(/\/+$/, '')}/${repo}/actions/runs/${r.run}` : '';
    return `\`${r.workflow}\` ${describe(r, { waitMinutes })}.${link}`;
  });
  // A repo that sets `announceAfterShip` is announced as live only on a report that proves the release (lib/live-hold.js): the report
  // says which this is. `proved` is a pass of the runs the `after-ship` job named for this release, or of a run a later look (no run
  // was named) finds by the tag in its run name; any other pass found by that look is not tied to the release, so it proves nothing.
  if (liveAfterShip) {
    let live;
    // The post and the page are their own jobs, which run after this report and read it: "follows", never "announced now".
    if (proved) {
      live = `${tag} is proved; the announcement follows: the #releases post and the "Live in" comments.`;
      if (page) live += ' The changelog page is written by the merge run\'s page-proved job: run that job again if the merge run had already ended.';
    }
    else if (pending) live = `${tag} is not live yet: run ${pending.run} of ${pending.workflow} had not ended when Shipyard stopped waiting. ${LATE_STEP}`;
    else if (passedAll(results)) live = `${tag} is not live: the pass is not tied to this release (it was found after Shipyard stopped waiting, or more than one run of the check started at once). Run the router's after-ship job again to prove it.`;
    else live = `${tag} is not live: it is not announced (no #releases post, no "Live in" comments, no page). Run the router's after-ship job again once the check can pass.`;
    lines.push(live);
  }
  return { headline, lines };
}

// ---------------------------------------------------------------------------
// The report's comment on the release PR
//
// Written by the report job (lib/after-ship-report-command.js) and read by the hold (lib/live-hold.js), so both take its shape from
// here: the headline `reportText` makes, a blank line, one `- ` line for each of its lines, a blank line, and the machine state as
// the last line.

const REPORT_MARKER = 'shipyard:after-ship';
const REPORT_HEADLINE = /^The post-release checks? of (\S+) (?:passed|did not pass: \d+ of \d+)\.$/;
const REPORT_STATE = /^<!-- shipyard:after-ship (\{[^\n]*\}) -->$/;
const DIGEST = /^[0-9a-f]{16}$/;

// The comment: the lines for a person, then the state only a machine reads. `>` is escaped so nothing in it can close the comment
// early. `passed` says whether every result passed in a run that is this release's for sure (one the `after-ship` job named, or one a
// later look found whose run name names the tag): a repo that sets
// `announceAfterShip` is announced as live only on a report that says so (lib/live-hold.js). `late` is the id of a named run that was
// still running when the report was made: the report is made again once it has ended, and that proves the release with no new test.
function reportComment({
  headline, lines, tag, digest, passed, late,
}) {
  const state = JSON.stringify({
    v: 1, tag, digest, passed, ...(late > 0 ? { late } : {}),
  }).replace(/>/g, '\\u003e');
  return `${headline}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n<!-- ${REPORT_MARKER} ${state} -->\n`;
}

/**
 * The state of a comment that has exactly the shape `reportComment` writes, or null. The marker counts only as the body's last line,
 * after a headline of the report's own words for the same tag and its `- ` lines: a marker inside other text (a prep note, a quote)
 * is not a report, whoever wrote it.
 * @param {string} body
 * @returns {{v: 1, tag: string, digest: string, passed?: boolean, late?: number}|null}
 */
function reportStateOf(body) {
  const text = String(body || '').replace(/\r\n/g, '\n');
  if (!text.endsWith('\n')) return null;
  const parts = text.slice(0, -1).split('\n\n');
  if (parts.length !== 3) return null;
  const [headline, list, last] = parts;
  const head = REPORT_HEADLINE.exec(headline);
  const m = REPORT_STATE.exec(last);
  if (!head || !m || !list.split('\n').every((l) => /^- [^\n]+$/.test(l))) return null;
  let state;
  try {
    state = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const keys = Object.keys(state);
  if (state.v !== 1 || typeof state.tag !== 'string' || state.tag !== head[1] || typeof state.digest !== 'string' || !DIGEST.test(state.digest)) return null;
  if (keys.some((k) => !['v', 'tag', 'digest', 'passed', 'late'].includes(k))) return null;
  if (state.passed !== undefined && typeof state.passed !== 'boolean') return null;
  if (state.late !== undefined && !(Number.isSafeInteger(state.late) && state.late > 0)) return null;
  return state;
}

module.exports = {
  WORKFLOW_FILE, RELEASE_TAG, RESULTS, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, MAX_WORKFLOWS, runAfterShip, resultsOf, runMisfit, resultOfRun, newestRun, tiedRun,
  passedAll, reportText, REPORT_MARKER, reportComment, reportStateOf, tagInText,
};
