'use strict';

// What follows a ship: the repo's own `afterShip` workflows (the distro tests of a CLI) are started on the default branch with the tag as
// their `version` input, and Shipyard waits for each run and reports its result, which the workflow itself never does
// (docs/release-gate.md, "What `afterShip` reports"). A workflow only passes or fails.
//
//   runAfterShip   starts each workflow, finds the run it started and waits for every run to end, up to a limit. Returns one result per
//                  workflow: `passed`, `failed` (the run ended with anything but success), `timed-out` (the limit came first) or
//                  `not-started` (GitHub refused the start, or no run appeared). Nothing is read from a run but its status.
//   resultsOf      the results of a report, checked: they arrive as the one `args` of a dispatch, so every field has a shape.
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
// The 20 workflows the file's `afterShip` may list, and the repo's `test-shipped.yml` beside them.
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
 * @param {(line: string) => void} [i.say]
 * @returns {Promise<{workflow: string, result: string, run: number, conclusion?: string, detail?: string}[]>}  in the order of `files`
 */
async function runAfterShip({
  github, repo, ref, tag, files, waitMs, pollMs = POLL_MS, discoverMs = DISCOVER_MS, now = Date.now, sleep = sleepFor, say = () => {},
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
      const ours = entry.run
        ? runs.find((r) => r && r.id === entry.run)
        : runs.filter((r) => r && Number.isSafeInteger(r.id) && r.id > line && (!r.head_branch || r.head_branch === ref)).sort((a, b) => a.id - b.id)[0];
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

const passedAll = (results) => results.every((r) => r.result === 'passed');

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
 * @returns {{ headline: string, lines: string[] }}
 */
function reportText({
  tag, results, repo, serverUrl = 'https://github.com', waitMinutes = DEFAULT_WAIT_MINUTES,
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
  return { headline, lines };
}

module.exports = {
  WORKFLOW_FILE, RELEASE_TAG, RESULTS, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, MAX_WORKFLOWS, runAfterShip, resultsOf, passedAll, reportText,
};
