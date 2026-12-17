'use strict';

// The release PR's decision table and Evidence fold: what was tested, who asked for, made and reviewed each change,
// who approved the release, and that the build tested is the build that ships. Pure: no network, no files, no git.
// `record-command.js` reads GitHub and the checkout and hands the answers in. The recommendation is HOLD (the page
// says "❌ No: do not approve") when any test, staging step or check did not pass, or the build tested is not the
// build that ships. A change no one else reviewed is never a HOLD: the fix is an approval of the release PR, which is
// the approvers' to give, and the page asks for it in every repo.

const { whoCanFinish } = require('./approver-cover');
const { barredOf } = require('./drivers');
const { clean, hasSecret } = require('./clean');
const {
  TOP_START, TOP_END, PUBLISHED_START, PUBLISHED_END, MERGE_START, MERGE_END, withAnnounce, hasNotes, renderTop, published, oneLine, andList, cap, sentence, cell,
} = require('./changelog');
const { ReleaseError, Refusal } = require('./release-git');
const { checkRunFinished } = require('./check-run');
const { deployRows, checkFirstRows } = require('./deploy-rows');
const { changeLabelsOf, checkFirstOf } = require('./prep-format');
const { approvalRuleWords } = require('./drivers');
const { whoCanChange } = require('./branch-review');
const { withGated } = require('./release-gated');
const { withBehind } = require('./release-behind');

const RESULTS_FORMAT = 1;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const STATUSES = new Set(['pass', 'fail', 'skip']);
const START = '<!-- shipyard:record:start -->';
const END = '<!-- shipyard:record:end -->';
const MARKER = /^<!-- shipyard:release-pr (\S+) -->/;
const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required']);
// A skipped check is neither: it is shown as `skip` and does not turn the verdict (a skipped job did not fail).
const PASSED_CONCLUSIONS = new Set(['success', 'neutral']);
const SKIPPED_CONCLUSIONS = new Set(['skipped']);
// Workflow runs that do not test the commit, and what the record says of each: Dependabot's update jobs
// (event `dynamic`), scheduled runs, and runs another workflow's run started (event `workflow_run`: a caller's
// `ask.yml` runs on one, on the default branch's tip, which is often the release's source commit). Every other event (push, pull_request, the record's own
// workflow_dispatch, and the rest) is judged, save a run of the repo's two fixed workflow files (`FIXED_WORKFLOW_PATHS`, below). GitHub starts other things as `dynamic` runs too, CodeQL's
// default setup among them (path `dynamic/github-code-scanning/codeql`), and that one tests the commit: a
// `dynamic` run is left out unless its workflow path names a service other than Dependabot.
const NOT_JUDGED_REASON = {
  dynamic: 'a Dependabot update job (event `dynamic`), which does not test the commit',
  schedule: 'a scheduled run (event `schedule`), which does not test the commit',
  workflow_run: 'a run another workflow\'s run started (event `workflow_run`), which does not test the commit',
  // A run of the repo's ask workflow the record started by `workflow_dispatch` (`--ask-workflow`): it posts to Slack and tests nothing.
  ask: 'a run of the repo\'s ask workflow (`--ask-workflow`), which does not test the commit',
  // A run of the repo's release gate (`--gate-workflow`, docs/release-gate.md): it posts `shipyard/release` and tests nothing.
  gate: 'a run of the repo\'s release gate workflow (`--gate-workflow`), which does not test the commit',
};
// A run of one of the repo's two fixed workflow files (`shipyard-pr.yml`, `shipyard-release.yml`): the record runs inside the
// release file and would wait for its own run, and the PR file posts `shipyard/changelog-line`, read as the status it is.
// Only these exact paths: another file, even one named like them (`shipyard-docs.yml`), is judged.
const FIXED_WORKFLOW_PATHS = new Set(['.github/workflows/shipyard-pr.yml', '.github/workflows/shipyard-release.yml']);
NOT_JUDGED_REASON.fixed = 'a run of one of the repo\'s two fixed Shipyard workflow files, which does not test the commit';
const SUPERSEDED_REASON = 'a later attempt of the same job ran';
// A skipped job the repo does not name as a test (its `tests` in shipyard.yml): a job that runs only when something
// else happens, such as one that files an issue when the release fails. It is left out, never counted as a skipped test.
const NOT_A_TEST_REASON = 'not a test';
// The commit status the record sets on the release PR's head, from the verdict it writes into the body.
// GitHub allows 139 characters and a trailing one it cuts; the record keeps under 140.
const RELEASE_STATUS = 'shipyard/release';
// What the status says while a second approval is the one step open (`releaseStatus`); the hub's poll reads it (lib/hub-due.js).
const SECOND_APPROVER_NEEDED = 'a second approver is needed';
const SECOND_APPROVER_WAIT = `SHIP, but a step is open: ${SECOND_APPROVER_NEEDED}`;
// The status of a release that needs no approval (`releaseApproval: none`) but waits on a person's "Request changes" at its head.
const CHANGES_REQUESTED_WAIT = / requested changes at [0-9a-f]{7}$/;
// The status of a pass under `releaseApproval: none`, with or without a person's approval: the hub's poll reads it (lib/hub-due.js), as a
// request for changes that came while the gate read the reviews still holds such a release.
const NONE_PASS = /\(releaseApproval is none\), nothing else is open$/;
const STATUS_MAX = 139;
// The commit status the record sets on the head once it has started the repo's ask for it, so a second record run on the same head starts no second.
// It is no test of the commit either, and is left out of the checks like `shipyard/release`.
const ASK_STATUS = 'shipyard/ask';
// The release check's status (lib/release-check-command.js). While the release PR's own approval is the one rule open (rule 9), it
// is `success` with the description `Waits for an approval (9)`, so GitHub shows the check as finished and the review as what is
// left (#782). It is no pass of rule 9: the record is what asks for that approval, so before it the status is left out, and once
// the head has an approval it is a check still running until the check's run after the approval says otherwise (docs/release-record.md);
// but a wait whose words end `from another person`, or one while a change lacks an independent approval, is that approval, not a check running.
// A release check from before #782 posts `pending` for the same wait, read the same way. Any other `failure` or `success` is
// counted like any check.
// The check posts `shipyard/release-check` only. The unprefixed status it once posted beside it is no longer read (#847), so a head
// with only that one has no release check, and the record leaves it out of the checks. A re-run keeps the Shipyard of its first run, so a head can hold several answers under
// the new name: `releaseCheckAnswer` picks the one.
const RELEASE_CHECK_STATUS = 'shipyard/release-check';
const isReleaseCheckStatus = (st) => Boolean(st) && st.context === RELEASE_CHECK_STATUS;
// The status the check's own name carries without its `shipyard/` prefix is the one an earlier Shipyard posted beside it. It answers
// nothing now, and a head that still holds a failure under it (set by a run before this release, after which only the prefixed one is
// set) must not stay held by it, so the record leaves it out of the checks. It is spelled from the prefixed name, never typed again.
const UNPREFIXED_STATUS = RELEASE_CHECK_STATUS.slice(RELEASE_CHECK_STATUS.indexOf('/') + 1);
const RELEASE_CHECK_WAITS = 'Waits for an approval';
// What its words end with while the release PR has an approval that counts and the check waits for one more, from a person who
// did not drive the changes that approval does not cover: `Waits for an approval (9) from another person`. The record reads the
// wait as that approval, never as a check still running, even for a change it cannot see (a fix merged after the cut).
const RELEASE_CHECK_MORE = ' from another person';
const releaseCheckWaits = (st) => isReleaseCheckStatus(st)
  && (st.state === 'pending' || (st.state === 'success' && String(st.description || '').startsWith(`${RELEASE_CHECK_WAITS} (`)));
const releaseCheckMore = (st) => releaseCheckWaits(st) && st.state === 'success' && String(st.description).endsWith(RELEASE_CHECK_MORE);
// The one answer among the release check statuses of a head (any other context is ignored): the one on the newest commit (`order`,
// when the statuses come from several), then the one set last (`created_at`). Null when there is none.
function releaseCheckAnswer(statuses) {
  let best = null;
  const set = (st) => String(st.created_at || '');
  for (const st of (statuses || []).filter(isReleaseCheckStatus)) {
    if (!best) { best = st; continue; }
    const newer = (st.order || 0) !== (best.order || 0) ? (st.order || 0) > (best.order || 0) : set(st) > set(best);
    if (newer) best = st;
  }
  return best;
}
const notJudgedReason = (run) => {
  if (run.askRun === true) return NOT_JUDGED_REASON.ask;
  if (run.gateRun === true) return NOT_JUDGED_REASON.gate;
  if (FIXED_WORKFLOW_PATHS.has(String(run.workflowPath || ''))) return NOT_JUDGED_REASON.fixed;
  if (run.event === 'dynamic' && /^dynamic\//.test(String(run.workflowPath || '')) && !/^dynamic\/dependabot\//.test(run.workflowPath)) return null;
  return NOT_JUDGED_REASON[run.event] || null;
};

// ---------------------------------------------------------------------------
// The build and test results the release job writes (results.json)

const isCount = (v) => Number.isInteger(v) && v >= 0;

// A name is kept in the evidence files as well as the PR, so a secret is masked where it is read.
function readName(value, where) {
  if (typeof value !== 'string' || !value.trim()) throw new ReleaseError(`results: ${where} must be a name`);
  return hasSecret(value) ? '(redacted)' : value.trim();
}

// A link that holds a secret (a token in its query) is refused, never echoed or kept.
function readUrl(value, where) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^https:\/\/[^\s()<>|`\\]{1,300}$/.test(value)) {
    throw new ReleaseError(`results: ${where} must be an https link with no spaces or brackets`);
  }
  if (hasSecret(value)) throw new ReleaseError(`results: ${where} holds what looks like a secret; leave it out of the link`);
  return value;
}

/**
 * Checks the results file and returns it as the record keeps it: only the fields below, so a
 * log, a header or an environment a job wrote into it never reaches the PR or the evidence.
 *
 *   { format: 1,
 *     build:   { digest: "sha256:<64 hex>", source: "<40 hex commit>" },
 *     tests:   [{ name, status: "pass"|"fail"|"skip", passed?, failed?, skipped?, url? }],
 *     staging: { digest: "sha256:<64 hex>", steps: [{ name, status, url? }] },
 *     skipReasons?: { "<job name>": "<why it was skipped>" } }
 *
 * `skipReasons` is what each test job that was skipped by design says of it (its `skip-reason` output, which
 * the release job copies here): the page shows it beside the skip.
 */
function readResults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ReleaseError('results: the file must be a JSON object');
  if (raw.format !== RESULTS_FORMAT) throw new ReleaseError(`results: format must be ${RESULTS_FORMAT}`);
  const b = raw.build;
  if (!b || typeof b !== 'object' || !DIGEST.test(String(b.digest)) || !COMMIT.test(String(b.source))) {
    throw new ReleaseError('results: build needs a digest (sha256:<64 hex digits>) and the source commit (40 hex digits)');
  }
  if (!Array.isArray(raw.tests)) throw new ReleaseError('results: tests must be a list');
  const tests = raw.tests.map((t, i) => {
    if (!t || typeof t !== 'object') throw new ReleaseError(`results: tests[${i}] must be an object`);
    if (!STATUSES.has(t.status)) throw new ReleaseError(`results: tests[${i}].status must be pass, fail or skip`);
    const test = { name: readName(t.name, `tests[${i}].name`), status: t.status };
    for (const k of ['passed', 'failed', 'skipped']) {
      if (t[k] === undefined) continue;
      if (!isCount(t[k])) throw new ReleaseError(`results: tests[${i}].${k} must be a whole number, 0 or more`);
      test[k] = t[k];
    }
    const url = readUrl(t.url, `tests[${i}].url`);
    if (url) test.url = url;
    return test;
  });
  const s = raw.staging;
  if (!s || typeof s !== 'object' || !DIGEST.test(String(s.digest)) || !Array.isArray(s.steps)) {
    throw new ReleaseError('results: staging needs the digest it ran (sha256:<64 hex digits>) and a list of steps');
  }
  const steps = s.steps.map((t, i) => {
    if (!t || typeof t !== 'object') throw new ReleaseError(`results: staging.steps[${i}] must be an object`);
    if (!STATUSES.has(t.status)) throw new ReleaseError(`results: staging.steps[${i}].status must be pass, fail or skip`);
    const step = { name: readName(t.name, `staging.steps[${i}].name`), status: t.status };
    const url = readUrl(t.url, `staging.steps[${i}].url`);
    if (url) step.url = url;
    return step;
  });
  const skipReasons = readSkipReasons(raw.skipReasons);
  return {
    format: RESULTS_FORMAT, build: { digest: b.digest, source: b.source }, tests, staging: { digest: s.digest, steps }, ...(skipReasons ? { skipReasons } : {}),
  };
}

// `skipReasons` of the results file: job name to one line of why it was skipped, or null when there are none. A reason
// that looks like a secret is kept as `(redacted)`, as a name is.
const SKIP_REASONS_MAX = 50;
function readSkipReasons(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ReleaseError('results: skipReasons must be an object of job name to reason');
  const entries = Object.entries(raw);
  if (entries.length > SKIP_REASONS_MAX) throw new ReleaseError(`results: skipReasons names ${entries.length} jobs, more than ${SKIP_REASONS_MAX}`);
  const out = {};
  for (const [job, reason] of entries) {
    const name = readName(job, 'skipReasons: a job name');
    if (typeof reason !== 'string') throw new ReleaseError(`results: skipReasons of ${JSON.stringify(clean(job, 60))} must be a line of text`);
    const line = reason.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    out[name] = hasSecret(line) ? '(redacted)' : line;
  }
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------------------
// The template diff and the prod plan: files a repo's own build step writes

// `report.templateDiff` and `report.prodPlan` in the repo's `.github/shipyard.yml` switch each on. The build step
// writes each beside results.json, in the release run's `results` artifact, where it stays: the page shows its summary
// and links the release run. A candidate recorded before the record stopped committing holds it in its evidence folder.
const REPORT_FILES = [
  { key: 'templateDiff', title: 'Template diff', word: 'template diff', name: 'template-diff.txt' },
  { key: 'prodPlan', title: 'Production plan', word: 'production plan', name: 'prod-plan.txt' },
];
// The most changes of a production plan the page names, one line each.
const PLAN_MAX_LINES = 10;
const REPORT_MAX_BYTES = 5 * 1024 * 1024;

// The file's text as the record reads it: whole, never edited. One that is too big, or holds what looks like a
// secret, is refused (exit 2) rather than shown on the page, which is read for years. `where` names the file.
function readReportText(text, where) {
  if (typeof text !== 'string') throw new ReleaseError(`${where} must be text`);
  if (Buffer.byteLength(text) > REPORT_MAX_BYTES) throw new ReleaseError(`${where} is over ${REPORT_MAX_BYTES / (1024 * 1024)} MB: write a shorter one, and link the full output from its first line`);
  if (hasSecret(text)) throw new ReleaseError(`${where} holds what looks like a secret; leave it out of the file`);
  return text;
}

// One row for each setting that is on. `text` is the file's content, null when the build step wrote none.
// A file that is missing or blank is a failed row, which holds the release: a record never shows an empty section.
// The production plan's row also has `plan`, its one-line answer for the page: its first line says "No change" (or
// "No changes"), or each line after it that starts with `-` or `*` names one change; with none, the first line does.
// `folder` is the evidence folder the files were read from, for a record read from committed evidence; null names the file alone.
function reportRows(entries, folder = null) {
  return (entries || []).map(({ key, title, word, name, text }) => {
    const file = folder ? `${folder}/${name}` : name;
    const lines = text === null || text === undefined ? [] : text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const first = lines[0] || null;
    const problem = text === null || text === undefined
      ? `the ${word} file "${clean(file, 160)}" is missing`
      : first ? null : `the ${word} file "${clean(file, 160)}" is empty`;
    const row = {
      key, title, word, plain: `the ${word}`, name, file, state: problem ? 'fail' : 'pass', problem, summary: first ? clean(first, 200) : '',
    };
    if (key === 'prodPlan' && !problem) {
      const listed = lines.slice(1).filter((l) => /^[-*]\s+\S/.test(l)).map((l) => clean(l.replace(/^[-*]\s+/, ''), 160));
      // A plan that adds, changes and destroys nothing is no change too, however its tool words it.
      const none = /^no changes?\b/i.test(first) || /^plan: 0 to add, 0 to change, 0 to destroy\b/i.test(first);
      const all = listed.length ? listed : [clean(first, 160)];
      // Past the lines the page shows, the warning says how many more there are, so the list never reads as whole.
      const shown = all.length > PLAN_MAX_LINES ? [...all.slice(0, PLAN_MAX_LINES - 1), `and ${all.length - PLAN_MAX_LINES + 1} more, in the plan file`] : all;
      // The page quotes each line word for word in a code span, where an HTML code would show as text: the raw line,
      // on one line and with no backtick to end the span (readReportText refused a file with a secret in it).
      const raw = (l) => l.replace(/^[-*]\s+/, '').replace(/[`\r\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const words = lines.slice(1).filter((l) => /^[-*]\s+\S/.test(l)).map(raw);
      row.plan = none ? { changes: [], all: [] } : { changes: shown, all: words.length ? words : [raw(first)] };
    }
    return row;
  });
}

// ---------------------------------------------------------------------------
// People

const loginKey = (login) => String(login || '').toLowerCase();

// The fleet's own reviews never count: a bot account, or a login the repo names.
function isFleet(user, fleetLogins) {
  if (!user || !user.login) return true;
  return user.type === 'Bot' || /\[bot\]$/i.test(user.login) || fleetLogins.has(loginKey(user.login));
}

// Each reviewer's last say counts: a dismissal clears it, a comment decides nothing.
function lastReviews(reviews) {
  const last = new Map();
  for (const r of reviews) {
    const login = r && r.user && r.user.login;
    if (!login) continue;
    const state = String(r.state || '').toUpperCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') last.set(loginKey(login), { login, state, user: r.user, commit: r.commit_id || null });
    else if (state === 'DISMISSED') last.delete(loginKey(login));
  }
  return last;
}

const approvalsOf = (reviews) => [...lastReviews(reviews).values()].filter((r) => r.state === 'APPROVED');

// ---------------------------------------------------------------------------
// The rows

// Check 9, as the release check reads it: a change is approved at its own PR, of the last commit the
// PR had when it merged (`headsByPr`; with none known, no approval of it counts), or on the release
// PR at `head` by a person who did not drive that change. A commit with no PR is a change nobody reviewed: only an approval
// of the release PR at `head` covers it, from a person who did not write it (`writersBySha`, lib/commit-writers.js, by full sha).
// With `releaseApproval: requester` (the release branch's config, lib/drivers.js) only the people who wrote a change (`writersByPr`, its
// author and its commits' writers as GitHub answers them now) are barred from covering it, and a change whose writers were not
// read, or not known in full (`unsure`), bars every driver; each line still lists every driver (`drivers`, who asked for it, which the
// page names) beside who is barred (`barred`). Where any change it speaks of is `unsure`, a line says "drive" or "ask for", as with
// the setting off, so a person who only asked for a change is never said to have written it (`writeWords`).
// With `releaseApproval: none` (`noApproval`) no change needs an approval: none is failing, and only a commit with no PR made after
// the repo joined Shipyard, which went around the branch's rules, is still named (`uncoverable`), as the release check fails it.
function changesRow({
  facts, reviewsByPr, driversByPr, headsByPr = new Map(), releaseReviews = [], head = null, fleetLogins, writersBySha = new Map(),
  requesterMayApprove = false, writersByPr = new Map(), noApproval = false,
}) {
  const may = requesterMayApprove === true && noApproval !== true;
  const none = noApproval === true;
  const lines = [];
  const failing = [];
  const failingDrivers = new Set();
  const unsure = [];
  const releaseApprovals = approvalsOf(releaseReviews).filter((a) => !isFleet(a.user, fleetLogins) && Boolean(head) && a.commit === head);
  for (const pr of facts.prs) {
    const approvals = approvalsOf(reviewsByPr.get(pr.number) || []).filter((a) => !isFleet(a.user, fleetLogins));
    const drivers = driversByPr.get(pr.number) || new Set();
    const writers = writersByPr.get(pr.number);
    const barred = barredOf({ drivers, writers }, may);
    if (may && !(writers && writers.complete === true)) unsure.push(pr.number);
    const merged = headsByPr.get(pr.number) || null;
    const own = approvals.filter((a) => !barred.has(loginKey(a.login)) && Boolean(merged) && a.commit === merged);
    const independent = own.length ? own : releaseApprovals.filter((a) => !barred.has(loginKey(a.login)));
    const changesRequested = [...lastReviews(reviewsByPr.get(pr.number) || []).values()].filter((r) => r.state === 'CHANGES_REQUESTED');
    const review = changesRequested.length
      ? `changes requested by ${changesRequested.map((r) => clean(r.login)).join(', ')}`
      : approvals.length ? `approved by ${approvals.map((a) => clean(a.login)).join(', ')}` : 'no approval';
    const issues = (pr.issues || []).length ? pr.issues.map((n) => `#${n}`).join(', ') : 'none';
    lines.push({
      pr: pr.number,
      title: clean(plainTitle(pr.title), 80),
      issues,
      review,
      author: pr.author ? String(pr.author) : null,
      drivers: [...drivers].map(loginKey).sort(),
      barred: [...barred].map(loginKey).sort(),
      approvedBy: approvals.map((a) => a.login),
      changesRequestedBy: changesRequested.map((r) => r.login),
      independentBy: independent.map((a) => a.login),
    });
    if (!independent.length && !none) {
      failing.push(pr.number);
      // The risk row names the people whose approval does not cover the change: the fleet is not one of them.
      for (const d of barred) if (!/\[bot\]$/i.test(d) && !fleetLogins.has(d)) failingDrivers.add(d);
    }
  }
  const failingCommits = [];
  const uncoverable = [];
  const unattributed = (facts.unattributed || []).map((u) => {
    const writers = writersBySha.get(String(u.sha)) || null;
    const drivers = writers ? writers.drivers : new Set();
    // A commit made after the repo joined Shipyard went around the branch's rules: no approval covers it (the release check fails it).
    const afterJoin = Boolean(writers && writers.afterJoin);
    const independent = afterJoin ? [] : releaseApprovals.filter((a) => !drivers.has(loginKey(a.login)));
    const sha = String(u.sha).slice(0, 7);
    if (afterJoin) uncoverable.push(sha);
    else if (!independent.length && !none) {
      failingCommits.push(sha);
      for (const d of drivers) if (!/\[bot\]$/i.test(d) && !fleetLogins.has(d)) failingDrivers.add(d);
    }
    return {
      sha,
      subject: clean(u.subject, 80),
      writers: writers ? { author: writers.author, authorName: writers.authorName, committer: writers.committer } : null,
      afterJoin,
      drivers: [...drivers].map(loginKey).sort(),
      barred: [...drivers].map(loginKey).sort(),
      independentBy: independent.map((a) => a.login),
    };
  });
  return {
    lines, unattributed, failing, failingCommits, uncoverable, drivers: [...failingDrivers].sort(), requesterMayApprove: may, unsure, noApproval: none,
  };
}

// A PR's title as the audit table shows it: without its conventional-commit prefix and its closing reference.
// "feat(tag): attach the files. Closes #143" is "Attach the files".
function plainTitle(title) {
  const t = String(title || '').trim()
    .replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '')
    .replace(/\s*\(#\d+\)$/, '')
    .replace(/[.\s]*\b(?:closes|fixes|resolves|refs)\s+#\d+(?:\s*,\s*#\d+)*\.?$/i, '')
    .replace(/\.$/, '');
  return cap(t || String(title || ''));
}

// Whether the record may say "write" of the changes `prs` (PR numbers; every failing one when not given): only with the setting on
// and every writer of each known (`changesRow`'s `unsure`). Otherwise their drivers are barred too, and the words are the setting's off.
function writeWords(changes, prs = changes.failing) {
  const unsure = new Set(changes.unsure || []);
  return changes.requesterMayApprove === true && prs.every((pr) => !unsure.has(pr));
}

// What was found, for the row and its section: never the rule.
function independentRow(changes) {
  const drive = writeWords(changes) ? 'write' : 'drive';
  const total = changes.lines.length;
  const lacking = changes.failing.length;
  const failingCommits = changes.failingCommits || [];
  const problems = [
    ...changes.failing.map((n) => `#${n} has no approval from a person who did not ${writeWords(changes, [n]) ? 'write' : 'drive'} it`),
    ...failingCommits.map((sha) => `commit ${sha} has no pull request, and no approval of the release PR from a person who did not write it`),
    ...(changes.uncoverable || []).map((sha) => `commit ${sha} has no pull request and was made after the repo joined Shipyard, so no approval covers it`),
  ];
  let found;
  if (changes.noApproval === true) {
    return { state: problems.length ? 'fail' : 'pass', problems, found: problems.length ? problems.join('; ') : `no approval is required (releaseApproval: none), ${total} of ${total}` };
  }
  if (!problems.length) found = `every change has an approval from a person who did not ${drive} it, ${total} of ${total}`;
  else if (lacking === total && total > 0) found = `no PR has an approval from a person who did not ${drive} it, ${total} of ${total}`;
  else if (lacking) found = `${lacking} of ${total} PRs have no approval from a person who did not ${drive} them`;
  else found = '';
  if ((changes.uncoverable || []).length) {
    const n = changes.uncoverable.length;
    found += `${found ? '; ' : ''}${n} commit${n === 1 ? ' has' : 's have'} no pull request and ${n === 1 ? 'was' : 'were'} made after the repo joined Shipyard, so no approval covers ${n === 1 ? 'it' : 'them'}`;
  }
  if (failingCommits.length) {
    const n = failingCommits.length;
    found += `${found ? '; ' : ''}${n} commit${n === 1 ? ' has' : 's have'} no pull request and no approval of the release PR from a person who did not write ${n === 1 ? 'it' : 'them'}`;
  } else if (changes.unattributed.length && !problems.length) {
    const n = changes.unattributed.length;
    found += `; ${n} commit${n === 1 ? '' : 's'} with no pull request ${n === 1 ? 'has' : 'have'} an approval of the release PR from a person who did not write ${n === 1 ? 'it' : 'them'}`;
  }
  return { state: problems.length ? 'fail' : 'pass', problems, found };
}

// The repo's approvers who did not drive the changes: a team counts, as it may hold another person.
function otherApprovers(changes, approvers) {
  const named = new Set(changes.drivers.map(loginKey));
  return approvers.map((a) => String(a).replace(/^@/, '')).filter((a) => a.includes('/') || !named.has(loginKey(a)));
}

// A person as the page names them: their GitHub profile name, else their login. `names` maps a lowercase login to
// the profile name `record-command.js` read; a bot is its login with `(bot)`.
function nameOf(login, names, fleetLogins = new Set()) {
  const key = loginKey(login);
  const bot = /\[bot\]$/i.test(String(login)) || fleetLogins.has(key);
  const shown = clean((names && names.get(key)) || String(login).replace(/\[bot\]$/i, ''), 60);
  return bot ? `${shown} (bot)` : shown;
}

// Who asked for each change, as the record reads it: its drivers but its author, people only. With none, its
// human author asked for it.
function askersOf(line, fleetLogins) {
  const human = (l) => !/\[bot\]$/i.test(l) && !fleetLogins.has(loginKey(l));
  const asked = line.drivers.filter((d) => human(d) && d !== loginKey(line.author));
  if (asked.length) return asked;
  return line.author && human(line.author) ? [loginKey(line.author)] : [];
}

// A test run or staging step of the results with status `skip`: with the reason its job gave (`skipReasons`) it is a skip
// by design, shown as "skipped: <reason>" and holding nothing, as a skipped check is; with none it holds the release.
function skipItem(name, reasons) {
  const reason = skipReasonOf(reasons, name);
  return reason ? { name: clean(name, 40), state: 'skip', reason: clean(reason, 60) } : { name: clean(name, 40), state: 'skip', holds: true };
}

// How weak an answer is, for the weaker of two answers to one test: a failure, then a skip that holds the release (a
// test run's), then a check still running, then a skip that does not hold, then a pass. A wait never hides a hold.
const weakness = (x) => (x.state === 'fail' ? 0 : x.state === 'skip' && x.holds ? 1 : x.state === 'waiting' ? 2 : x.state === 'skip' ? 3 : 4);

// The key two names of one test share: the repo's name for it (its `tests` in shipyard.yml), case not counted. A name
// the repo's list does not hold, or no list, is its own key.
const testKey = (name, tests) => String(testNameOf(name, tests) || name).toLowerCase();

// Each test of the results with its one answer, and the checks on the commit that are not one of them. A commit check
// that is the same test as a results test (the repo's name for both) is folded into it, so a test is counted once. When
// the two disagree the weaker answer stands and keeps its reason; a skip holds only if the skip that stands came from a
// results test with no reason in `skipReasons`, never a check, which does not. `answers` has one item for each of `results.tests`, in order.
function foldTests({ results, checks, tests }) {
  const answers = results ? results.tests.map((t) => (t.status === 'fail' || t.failed > 0
    ? { name: clean(t.name, 40), state: 'fail' }
    : t.status === 'skip' ? skipItem(t.name, results.skipReasons) : { name: clean(t.name, 40), state: 'pass' })) : [];
  const keys = results ? results.tests.map((t) => testKey(t.name, tests)) : [];
  const rest = [];
  for (const c of checks) {
    const at = keys.indexOf(c.key);
    if (at === -1) {
      rest.push(c);
      continue;
    }
    const mine = answers[at];
    if (weakness({ state: c.result }) < weakness(mine)) {
      answers[at] = { name: mine.name, state: c.result, ...(c.reason ? { reason: c.reason } : {}) };
    } else if (c.result === mine.state && c.reason && !mine.reason) {
      answers[at] = { ...mine, reason: c.reason };
    }
  }
  return { answers, rest };
}

// Every check the page counts: each test (a test run and the check on the commit that is the same test, once), each
// staging step, each other check on the commits and each report file, as `{ name, state: 'pass'|'fail'|'waiting'|'skip',
// holds? }`. A skipped check never passed, so it is `skip`, never `pass` (#158); a skipped test run or staging step
// with no reason in `skipReasons` holds the release (testedRow names it), a skipped check or one with a reason does not.
function checkItems({ results, tested, report, tests = null }) {
  const { answers, rest } = foldTests({ results, checks: tested.checks, tests });
  const items = [...answers];
  if (results) {
    for (const st of results.staging.steps) items.push(st.status === 'skip' ? skipItem(st.name, results.skipReasons) : { name: clean(st.name, 40), state: st.status === 'pass' ? 'pass' : 'fail' });
  }
  for (const c of rest) items.push({ name: c.name, state: c.result, ...(c.reason ? { reason: c.reason } : {}) });
  for (const r of report) items.push({ name: r.plain, state: r.state });
  return items;
}

// Names for a decision row, two at most, so the row stays one short line: "a, b and 2 more".
// The same for a choice: "a or b", "a, b or 1 more".
const someOr = (names) => (names.length > 2 ? `${names.slice(0, 2).join(', ')} or ${names.length - 2} more` : names.join(' or '));
const someNames = (names) => (names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : andList(names));

// A plan line in a code span, word for word: a backtick in it would end the span, so it is left out.
const codeSpan = (text) => `\`${String(text).replace(/`/g, '')}\``;

// The steps of the results that failed, each named once: the tests, then the staging steps.
function failedStepsOf(results) {
  const names = [
    ...results.tests.filter((t) => t.status === 'fail' || t.failed > 0).map((t) => clean(t.name, 40)),
    ...results.staging.steps.filter((s) => s.status === 'fail').map((s) => clean(s.name, 40)),
  ];
  return [...new Set(names)];
}

// The Checks row of the decision table. `testFailed` is `{ steps }` when the candidate test's run did not succeed and its results were
// read: the row says the release test failed and names each failed step, and never takes the run for a pass because its steps say so.
function checksCell({
  hold, items, results, sameBuildFails, unexplained = [], testFailed = null,
}) {
  const total = items.length;
  if (!results) return '❌ the test results are missing';
  // A failed run comes before the build check: a deploy that failed leaves a build the tests did not see, and the failed step is the cause.
  if (testFailed) {
    return testFailed.steps.length
      ? `❌ the release test failed: ${andList(testFailed.steps)}`
      : '❌ the release test failed, though no step in its results is marked as failed';
  }
  if (sameBuildFails) return '❌ the build tested is not the build that would go live';
  const notPassed = items.filter((x) => x.state === 'fail' || (x.state === 'skip' && x.holds));
  if (hold && notPassed.length) return `❌ ${notPassed.length} of ${total} did not pass: ${someNames(notPassed.map((x) => (x.state === 'skip' ? `${x.name} (skipped)` : x.name)))}`;
  // A reason no check stands for (no test run or no staging step at all) is said in its own words.
  if (hold) return `❌ ${unexplained.length ? cap(unexplained[0]) : 'a check did not pass'}`;
  const waiting = items.filter((x) => x.state === 'waiting');
  if (waiting.length) return `⏳ ${waiting.length} of ${total} still running: ${someNames(waiting.map((x) => x.name))}`;
  if (!total) return '⏳ No checks were found';
  const skipped = items.filter((x) => x.state === 'skip');
  const passed = items.filter((x) => x.state === 'pass').length;
  // One skipped test says why, when its job gave a reason; several are named, and the Checks table gives each reason.
  if (skipped.length === 1 && skipped[0].reason) return `✅ ${passed} of ${total} passed, on the build that goes live. ${cap(skipped[0].name)} skipped: ${skipped[0].reason}`;
  if (skipped.length) return `✅ ${passed} of ${total} passed, on the build that goes live. ${cap(someNames(skipped.map((x) => x.name)))} skipped`;
  return `✅ ${total} of ${total} passed, on the build that goes live`;
}

// The Production setup row, when the repo turns the production plan on: no change, each change word for word (three
// at most), or the file missing. Never a second alert box.
function planCell(row) {
  if (row.problem) return '❌ the plan file is missing';
  const all = row.plan.all || row.plan.changes;
  if (!all.length) return '✅ No change';
  const shown = all.slice(0, 3).map(codeSpan).join(', ');
  return `⚠ ${all.length} change${all.length === 1 ? '' : 's'}: ${shown}${all.length > 3 ? ` and ${all.length - 3} more` : ''}`;
}

// What must still happen before the merge: the failed or running checks, the release PR's approval, and who can give the
// independent approval a change still lacks (rule 9 of the release check, so in every repo, whatever `askSecondApprover`
// says): for a commit with no PR, an approval of the page from a person who did not write it.
function stillNeeded({
  hold, waiting, approval, changes, approvers, labels, names, fleetLogins, coverWait = false,
}) {
  const n = (l) => nameOf(l, names, fleetLogins);
  const parts = [];
  if (hold) parts.push('the failed check passes');
  else if (waiting) parts.push('the checks finish');
  if (!approval.current.length && !approval.notRequired) parts.push('1 approval');
  // Under `none` (whether or not a person's approval is still needed), a person's "Request changes" at the head still holds the
  // release until it is dismissed or replaced. Only `none` sets `changesRequested`.
  const requested = approval.changesRequested || [];
  if (requested.length) {
    parts.push(`the ${requested.length === 1 ? 'request' : 'requests'} for changes from ${someNames(requested.map(n))} ${requested.length === 1 ? 'is' : 'are'} dismissed, or replaced by an approval`);
  }
  // A commit with no PR that no approval of the release PR covers yet is one more thing the cover must reach: an approver who
  // did not write it.
  const failingCommits = changes.failingCommits || [];
  if (changes.failing.length || failingCommits.length) {
    const other = otherApprovers(changes, approvers).map((a) => (a.includes('/') ? `someone in ${clean(a, 60)}` : n(a)));
    const drivers = changes.drivers.map(n);
    const total = changes.lines.length;
    const prWhat = !changes.failing.length ? ''
      : changes.failing.length === total && total > 1
        ? `all ${total} changes`
        : someNames([...new Set(changes.failing.map((pr) => labels.get(pr) || 'an internal change'))]);
    const commitWhat = failingCommits.length ? someNames(failingCommits.map((sha) => `commit ${sha}`)) : '';
    // With `releaseApproval: requester`, only the people who wrote a change are barred: what an approver must not have done is write it.
    // Where a change's writers are not known in full (`unsure`) its drivers are barred too, beside the writers known: ask for or write it.
    const may = writeWords(changes);
    const either = !may && changes.requesterMayApprove === true;
    const didNot = may
      ? `write ${[prWhat, commitWhat].filter(Boolean).join(' or ')}`
      : [prWhat && `${either ? 'ask for or write' : 'ask for'} ${prWhat}`, commitWhat && `write ${commitWhat}`].filter(Boolean).join(' or ');
    // After an approval that covers only part, what is left is the changes that approver drove.
    const more = approval.current.length > 0;
    if (!changes.failing.length && !more && !changes.drivers.length) {
      // Only commits whose writers GitHub links to no account: any approval covers them, so the person's review is what is left to say.
      parts.push(`a person to review ${commitWhat} by hand`);
    } else if (other.length) {
      parts.push(`${more ? '1 more approval, from ' : ''}${someOr(other)}, who did not ${didNot}`);
    } else {
      // No listed approver can finish it alone: a smallest set of listed logins who between them did not ask for each change.
      const failing = new Set(changes.failing);
      const commits = new Set(failingCommits);
      const logins = approvers.map((a) => loginKey(String(a).replace(/^@/, '')));
      const { together } = whoCanFinish({
        needing: [
          ...changes.lines.filter((l) => failing.has(l.pr)).map((l) => new Set(l.barred || l.drivers)),
          ...changes.unattributed.filter((u) => commits.has(u.sha)).map((u) => new Set(u.drivers)),
        ],
        approvers: logins,
      });
      const verb = may ? 'wrote' : (prWhat && commitWhat) || either ? 'asked for or wrote' : prWhat ? 'asked for' : 'wrote';
      const whatAll = [prWhat, commitWhat].filter(Boolean).join(' and ');
      const whoDrove = prWhat && !may ? `the people who ${either ? 'asked for or wrote' : 'asked for'} them` : `the people who wrote ${failingCommits.length + changes.failing.length === 1 ? 'it' : 'them'}`;
      if (together) parts.push(`${more ? 'approvals from ' : ''}${andList(together.map(n))} together, as each ${verb} some of ${whatAll}`);
      else parts.push(`${more ? '1 more approval, from ' : ''}1 approver other than ${drivers.length ? someNames(drivers) : whoDrove}, who did not ${didNot}`);
    }
  }
  // The release check waits for one more approval for a change the record cannot see (a fix merged after the cut).
  else if (coverWait) parts.push(`1 more approval, from someone who did not ${changes.requesterMayApprove ? 'write' : 'ask for'} the changes merged since the cut`);
  // A commit with no PR made after the repo joined Shipyard: no approval covers it, and the release check fails it.
  for (const sha of changes.uncoverable || []) parts.push(`commit ${sha} cannot be approved: it came by no pull request after the repo joined Shipyard`);
  if (!parts.length) return '✅ Nothing';
  return `⏳ ${parts.map((p, i) => (i === 0 ? cap(p) : `Then ${p}`)).join('. ')}`;
}

// Why a release under `releaseApproval: none` still needs one person's approval (`approval.stillNeeded`, from `approvalRow`): it holds PRs the
// fleet merged past a reviewer's call for a person, whose approval was the backstop for them (lib/release-gated.js), GitHub's own
// rules on the branch the release PR goes into require a review (which Shipyard's setting cannot lift) or cannot be read, and/or the release
// check waits for an approval, which the record follows so that the page and the ask never leave a release parked with nobody asked.
function noneNeed(approval) {
  const { gated, github, file, check } = approval.stillNeeded;
  const why = [];
  if (gated) why.push(`this release holds ${gated === 1 ? '1 PR' : `${gated} PRs`} that merged past a reviewer's call for a person, so one person must read ${gated === 1 ? 'it' : 'them'} and approve`);
  if (github) {
    const where = clean(github.branch || 'the release branch', 80);
    why.push(github.unread
      ? `the rules GitHub applies to ${where} could not be read, so a review of a PR into it is taken as required and the PR waits for one`
      : `GitHub requires ${github.count === 1 ? 'a review' : `${github.count} approving reviews`} of a PR into ${where} (a branch rule ${whoCanChange(github)}), so the PR waits for ${github.count === 1 ? 'one' : 'them'}`);
  }
  // The release check's own read of the rules answered otherwise than the record's, or it found a rule broken that waits for a person: it
  // waits for an approval, and the record follows it where it has no other reason, so the page and the ask say a person is needed.
  if (check && !gated && !github) why.push("the release check waits for a person's approval, so the PR waits for one");
  else if (check) why.push("the release check waits for a person's approval too");
  return `releaseApproval is none in ${clean(file || 'the config', 80)} on the release branch, but ${why.join(', and ')}`;
}

// The row for a release whose rule that approves releases is not the one the candidate sets. Three rules are in play: `judged`, the one
// the release branch's config sets, which judges this release (the Approved by row); `candidate`, the one the release's own config sets,
// which later releases will use once it is on the release branch; and `previous`, the one at the previous release. The facts' own
// `approvalRule` (lib/facts.js: the range's start and the commit the cut read) stands in for a rule the record could not read. Where
// the candidate's differs from the one that judges this release, the release is judged by the old rule and the row says which rule
// the next ones use. Where they agree but the rule moved since the previous release (a change that reached the release branch another
// way, as a PR straight into `main`), this is the first release under it, and the row says so. Either way the row says "judged by", never
// "approved under": under `none` the Approved by row below it can still wait for a person (GitHub requires a review), and "approved" above
// "No one yet" contradicts it. A first release has no last release to compare with, so its row names the start of its range instead.
// Nothing for a rule that is not one of the three.
function approvalRuleRows(change, judged, candidate, previous, first = false) {
  const now = approvalRuleWords(candidate) ? candidate : change && change.to;
  const before = approvalRuleWords(previous) ? previous : change && change.from;
  const words = approvalRuleWords(now);
  if (!words || !approvalRuleWords(judged)) return [];
  if (judged !== now) return [['Approval rule', `⚠ ${words} (the rule was ${judged}; this release is judged by it)`]];
  if (approvalRuleWords(before) && before !== judged) {
    return [['Approval rule', `⚠ The rule that approves releases changed from ${before} to ${judged} since ${first ? "this release's range started" : 'the last release'}, and this release is judged by the new one`]];
  }
  return [];
}

// The decision table at the top of the page: its header row, the decision, in this order of precedence (do not
// approve, not yet, approve again, approved, yes), then Checks, Production setup, During the deploy and A person's step
// (when the prep file's report sets them), Check first (when a format-4 prep sets one), Approved by and Still needed.
function decisionOf({
  hold, items, results, sameBuildFails, report, approval, names, fleetLogins, changes, approvers, labels, unexplained = [], testFailed = null,
  prepReport = null, coverWait = false, checkFirst = null, approvalRule = null, judgedRule = null, candidateRule = null, previousRule = null, firstRelease = false,
}) {
  const n = (l) => nameOf(l, names, fleetLogins);
  const waiting = !hold && items.some((x) => x.state === 'waiting');
  const needed = stillNeeded({
    hold, waiting, approval, changes, approvers, labels, names, fleetLogins, coverWait,
  });
  let header;
  if (hold) header = '❌ No: do not approve';
  else if (waiting) header = '⏳ Not yet: checks still running';
  else if (approval.notRequired && needed === '✅ Nothing') header = '✅ Ready to merge: no approval is required';
  else if (!approval.current.length && approval.stale.length && !approval.notRequired) header = `🔁 Approve again: the page changed after ${andList(approval.stale.map(n))} approved`;
  else if (approval.current.length && needed === '✅ Nothing') header = '✅ Approved: ready to merge';
  else header = '✅ Yes';
  const plan = report.find((r) => r.key === 'prodPlan');
  const approvedBy = approval.notRequired ? `➖ Not required: releaseApproval is none in ${clean(approval.file || 'the config', 80)} on the release branch${approval.current.length ? ` (approved by ${andList(approval.current.map(n))})` : ''}`
    : approval.current.length ? `✅ ${andList(approval.current.map(n))}`
    : approval.stale.length ? `🔁 ${andList(approval.stale.map(n))}, on an earlier version` : '⏳ No one yet';
  // Under `releaseApproval: none` a release that holds PRs merged past a reviewer's call for a person still needs one person's approval: said here.
  const approved = approval.stillNeeded ? `${approvedBy}. ${noneNeed(approval)}` : approvedBy;
  const rows = [
    ['Checks', checksCell({
      hold, items, results, sameBuildFails, unexplained, testFailed,
    })],
    ...(plan ? [['Production setup', planCell(plan)]] : []),
    ...deployRows({ report: prepReport, names }),
    ...checkFirstRows(checkFirst),
    ...approvalRuleRows(approvalRule, judgedRule, candidateRule, previousRule, firstRelease),
    ['Approved by', approved],
    ['Still needed', needed],
  ];
  return { header, rows };
}

// Checks come from more than one commit, each item tagged with the order of its commit (`order`,
// oldest first). For each name, the newest commit that has a run of it that was not skipped decides,
// and every run of that name on that commit is graded on its own: a pass never hides a failure
// beside it, and a skipped run never replaces one. A name with only skipped runs is graded as is.
function resolve(items, nameOf, skipped) {
  const byName = new Map();
  for (const item of items) {
    const name = nameOf(item);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(item);
  }
  const out = [];
  for (const group of byName.values()) {
    const real = group.filter((x) => !skipped(x));
    const pool = real.length ? real : group;
    const newest = Math.max(...pool.map((x) => x.order || 0));
    out.push(...pool.filter((x) => (x.order || 0) === newest));
  }
  return out;
}

// A later attempt of a job replaces an earlier one, as GitHub counts a required check. Among the
// check runs of one name made by one workflow file (`workflowPath`) on one commit, the run that
// started last decides (then the highest id), and every run of the workflow run it belongs to is
// still graded, so a pass never hides a failure beside it. The others are returned as `superseded`.
// A run with no known workflow run or file (another app's, or one the list does not hold), and a
// group where any run has no readable `started_at`, is left as it is: judged, never replaced.
function supersede(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.workflowRunId == null || !run.workflowPath) continue;
    const key = JSON.stringify([run.name, run.workflowPath]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const superseded = new Set();
  for (const group of groups.values()) {
    if (new Set(group.map((r) => r.workflowRunId)).size < 2) continue;
    const started = (r) => (typeof r.started_at === 'string' ? Date.parse(r.started_at) : NaN);
    if (group.some((r) => Number.isNaN(started(r)))) continue;
    const idOf = (r) => (Number.isFinite(Number(r.id)) ? Number(r.id) : 0);
    const decider = group.reduce((x, y) => (started(y) > started(x) || (started(y) === started(x) && idOf(y) > idOf(x)) ? y : x));
    for (const r of group) if (r.workflowRunId !== decider.workflowRunId) superseded.add(r);
  }
  return { kept: runs.filter((r) => !superseded.has(r)), superseded };
}

// The workflow run an Actions check run belongs to, or null when it is not known: a check run of
// another app, or one whose run the list does not hold. A run with no known workflow run is judged.
// The run is found by the id in the check run's link, then by its check suite.
function workflowRunOf(run, workflowRuns) {
  if (run.app && run.app.slug && run.app.slug !== 'github-actions') return null;
  const m = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(String(run.details_url || ''));
  const suite = run.check_suite && run.check_suite.id;
  const found = workflowRuns.find((w) => (m && String(w.id) === m[1]) || (suite != null && w.check_suite_id === suite));
  return found || null;
}

// The checks of the one release run that made the candidate. A release started again on the same
// commit (refused, cancelled, or a step failed) leaves the earlier run's check runs on it, and a
// skipped job that calls a reusable workflow keeps the caller's name (`cut`, not `cut / cut`), so
// no name can match them with the later run's. They are told apart by their workflow run: every
// check run of the release run's own workflow file that belongs to another workflow run is left
// out. Check runs of other workflow files (the repo's tests, the runs the record dispatches) and of
// other apps are not the release workflow's and stay. When no check run of the release run is
// listed, there is no workflow file to match, and every run is kept.
function onlyReleaseRun(runs, releaseRun) {
  const id = String(releaseRun);
  const own = runs.find((r) => r.workflowRunId != null && String(r.workflowRunId) === id && r.workflowPath);
  if (!own) return runs;
  return runs.filter((r) => r.workflowPath !== own.workflowPath || String(r.workflowRunId) === id);
}

// The repo's name for the test a check run belongs to: the entry of its `tests` (shipyard.yml) that is the check's
// name, or the job of a reusable workflow that entry calls (`billing proof` for `billing proof / billing proof`).
// Null when the repo names no such test; with no `tests` at all, every check is its own test.
function testNameOf(name, tests) {
  if (!tests) return name;
  const key = String(name).toLowerCase();
  return tests.find((t) => key === t.toLowerCase() || key.startsWith(`${t.toLowerCase()} / `)) || null;
}

// The reason a skipped test's job gave (`skipReasons` in the results), by the repo's name for it or the check's own.
function skipReasonOf(reasons, ...names) {
  if (!reasons) return null;
  const byKey = new Map(Object.entries(reasons).map(([k, v]) => [k.toLowerCase(), v]));
  for (const n of names) if (n && byKey.has(String(n).toLowerCase())) return byKey.get(String(n).toLowerCase());
  return null;
}

// With `results` null (a record read from evidence the candidate does not hold), the row is a fail
// that says why; the checks are still read. `tests` is the repo's list of the jobs that are tests (shipyard.yml), or
// null: with it, a skipped job it does not name is left out as not a test, and a skipped test goes by the repo's name.
function testedRow({
  results, evidenceMissing = null, runFailed = null, checkRuns, statuses, ignoreChecks, tests = null, approvalWaiting = false,
}) {
  const problems = [];
  const waiting = [];
  const failedTest = (t) => t.status === 'fail' || t.failed > 0;
  if (!results) {
    problems.push(clean(evidenceMissing || 'no test or staging results were recorded', 300));
  } else {
    // A test run that did not succeed holds the release whatever its results say, and comes first: the page says the run failed.
    if (runFailed) problems.push(clean(runFailed, 300));
    if (!results.tests.length) problems.push('no test results were recorded');
    for (const t of results.tests) {
      if (failedTest(t)) problems.push(`test run "${clean(t.name, 60)}" did not pass`);
      else if (t.status === 'skip' && !skipReasonOf(results.skipReasons, t.name)) problems.push(`test run "${clean(t.name, 60)}" was skipped`);
    }
    if (!results.staging.steps.length) problems.push('no staging steps were recorded');
    for (const s of results.staging.steps) {
      if (s.status === 'fail') problems.push(`staging step "${clean(s.name, 60)}" failed`);
      else if (s.status === 'skip' && !skipReasonOf(results.skipReasons, s.name)) problems.push(`staging step "${clean(s.name, 60)}" was skipped`);
    }
  }
  const checks = [];
  const notJudged = [];
  // `key` is the check's test, by the raw names (`testKey`): the cleaned name shown on the page can differ from the results' own.
  const add = (name, result, reason = null, key = testKey(name, tests)) => {
    checks.push({ name: clean(name, 60), key, result, ...(reason ? { reason: clean(reason, 60) } : {}) });
    if (result === 'fail') problems.push(`check "${clean(name, 60)}" did not pass`);
    if (result === 'waiting') waiting.push(`check "${clean(name, 60)}" is still running`);
  };
  const notJudgedRun = (run, reason) => notJudged.push({
    name: clean(run.name, 60), event: run.event, result: !checkRunFinished(run) ? 'running' : clean(run.conclusion || 'none', 30), reason,
  });
  // Runs that do not test the commit are set aside first, so a scheduled run never replaces a push run. The release gate's own
  // check run `shipyard/release` (docs/release-gate.md) is the verdict, never a test of the commit, as the status of that name is not.
  const onCommit = resolve(checkRuns, (r) => r.name, (r) => r.conclusion === 'skipped').filter((r) => !ignoreChecks.has(r.name) && r.name !== RELEASE_STATUS);
  const { kept, superseded } = supersede(onCommit.filter((r) => !notJudgedReason(r)));
  for (const run of onCommit) {
    const reason = notJudgedReason(run);
    if (reason) notJudgedRun(run, reason);
    else if (superseded.has(run)) notJudgedRun(run, SUPERSEDED_REASON);
  }
  for (const run of kept) {
    // A check still running that the repo does not name as a test (a code review bot's run, say) is not waited on, as a skipped
    // one is not read: it is left out as not a test, and once it ends in failure it is judged like any other check. With no
    // `tests`, or an empty list, every check is a test and every running one is waited for: an empty list names no test, so it
    // cannot say which checks are not.
    if (tests && tests.length > 0 && !checkRunFinished(run) && !testNameOf(run.name, tests)) {
      notJudgedRun(run, NOT_A_TEST_REASON);
      continue;
    }
    if (checkRunFinished(run) && SKIPPED_CONCLUSIONS.has(run.conclusion)) {
      // A skipped job is a skipped test only when the repo names it as one; any other is left out, as not a test.
      const test = testNameOf(run.name, tests);
      if (!test) notJudgedRun(run, NOT_A_TEST_REASON);
      else add(test, 'skip', skipReasonOf(results && results.skipReasons, test, run.name), testKey(run.name, tests));
      continue;
    }
    add(run.name, !checkRunFinished(run) ? 'waiting' : FAILED_CONCLUSIONS.has(run.conclusion) ? 'fail' : PASSED_CONCLUSIONS.has(run.conclusion) ? 'pass' : 'fail');
  }
  // The status API reports the same way a check run does: a state, by context. The release check is one answer, the newest under its
  // name; the older ones are left out.
  const answer = releaseCheckAnswer(statuses);
  let coverWait = false;
  for (const st of resolve(statuses.filter((x) => !isReleaseCheckStatus(x) || x === answer), (x) => x.context, () => false)) {
    // The record's own verdict is no test of the commit: judging it would make each run answer to the last.
    if (ignoreChecks.has(st.context) || st.context === RELEASE_STATUS || st.context === ASK_STATUS || st.context === UNPREFIXED_STATUS) continue;
    // The check waits for the very approval this record asks for: leaving it in would hold the PR a draft that nobody can approve.
    // So it does when an approval of the head covers only some changes: the one more approval it waits for is the Still needed
    // row's, and the status `shipyard/release` holds on it (`releaseStatus`), so it is no check still running either.
    // Once the head has an approval that covers every change, a check that still waits for one is waiting on something (an
    // approval the check does not count, or a run not yet made), so it is a check still running: the record never says SHIP
    // over a rule still open, and never takes the check's green from before the approval as a pass of rule 9.
    const waits = releaseCheckWaits(st);
    // The check's own words say the head's approval is there and one more is what it waits for: that is the approval, so the
    // record holds `shipyard/release` on it (`coverWait`) and the page names it, for a change it cannot see as well as for one it can.
    if (waits && !approvalWaiting && releaseCheckMore(st)) coverWait = true;
    if (waits && (approvalWaiting || releaseCheckMore(st))) continue;
    // A release check that failed says which rules, in the words of its status (`Fails 1 of 11: own-dependencies`), so the page names what
    // holds the release back and not only that a check did not pass.
    const named = isReleaseCheckStatus(st) && st.state !== 'success' && st.state !== 'pending' && st.description ? String(st.description) : null;
    add(st.context, waits || st.state === 'pending' ? 'waiting' : st.state === 'success' ? 'pass' : 'fail', named);
  }
  return { state: problems.length ? 'fail' : waiting.length ? 'waiting' : 'pass', problems, waiting, checks, notJudged, coverWait, runFailed: results && runFailed ? clean(runFailed, 300) : null };
}

// The release PR's own approval. With `releaseApproval: none` (`required` false) it is met with or without one (`notRequired`), and
// `file` names the release branch's config that says so; but a person's "Request changes" at the head (their last say there, until
// it is dismissed or they approve) is never read as a pass: the row waits on it (`changesRequested`, their logins).
// With `none`, three things still need one person's approval, so `required` is true and the row says why (`stillNeeded`): `gated`, how many PRs
// the release holds that merged past a reviewer's call for a person (lib/release-gated.js), `github`, the review GitHub's own rules on
// the base branch require (`{ count, branch }`, or null), and `check`, the release check's own wait for an approval (its read of the rules
// answered otherwise than this record's). A request for changes at the head holds that row too (`changesRequested`).
// `independent` and `requester` read no request for changes here: their approval of the head is what the row waits on.
function approvalRow({
  releaseReviews, head, fleetLogins, required = true, file = null, gated = 0, github = null, check = false,
}) {
  const said = [...lastReviews(releaseReviews || []).values()].filter((r) => !isFleet(r.user, fleetLogins));
  const approvals = said.filter((r) => r.state === 'APPROVED');
  const current = approvals.filter((a) => a.commit === head);
  const stale = approvals.filter((a) => a.commit !== head);
  const row = { state: current.length || required === false ? 'pass' : 'waiting', current: current.map((a) => a.login), stale: stale.map((a) => a.login) };
  const none = required === false || gated > 0 || Boolean(github) || check;
  if (!none) return row;
  // Under `none`, whether or not a person's approval is still needed, a person's request for changes at the head holds the row: an
  // approval from someone else beside it never makes it a pass.
  const changesRequested = said.filter((r) => r.state === 'CHANGES_REQUESTED' && Boolean(head) && r.commit === head).map((r) => r.login);
  const state = changesRequested.length ? 'waiting' : row.state;
  if (required === false) return { ...row, state, notRequired: true, file, changesRequested };
  return { ...row, state, changesRequested, stillNeeded: { gated, github, file, check } };
}

/**
 * @param {object} i
 * @param {object} i.facts, i.prep, i.results (checked; null when a record is read from evidence the
 *   candidate does not hold, `i.evidenceMissing` then says why and is the one reason shown for the tests). `i.runFailed`, with results,
 *   is the reason a candidate test's run did not succeed: the release is held on it and the page names the steps that failed.
 * @param {Map<number, object[]>} i.reviewsByPr   each change's reviews, as the API lists them
 * @param {Map<number, Set<string>>} i.driversByPr  lowercase logins that drove each change
 * @param {Map<number, string>} i.headsByPr      each change's last head commit before it merged
 * @param {Map<string, object>} [i.writersBySha]  who wrote each commit with no PR, by full sha (lib/commit-writers.js)
 * @param {object[]} i.releaseReviews  the release PR's reviews
 * @param {object[]} i.checkRuns       check runs on the build's source and the candidate's head, each with `order` (oldest commit 0)
 * @param {object[]} i.statuses        commit statuses on the same commits, tagged the same way
 * @param {{ ok: boolean, detail: string }} i.sameBuild
 * @param {object[]} [i.report]   one entry for each of `report.templateDiff` and `report.prodPlan` that is on: `{ key, title, word, name, text }`, `text` null when the file is missing
 * @param {string} i.head, i.tag
 * @param {string|null} [i.releaseRun]  the id of the release run whose `results` artifact the results came from; the page links
 *   it and names it in a marker, which a review reads back (lib/release-run.js). It may name a run whose results could not be read (`results` null)
 * @param {string|null} [i.evidencePath]  the evidence folder the results were read from, for a candidate recorded before
 *   the record stopped committing (`--from-evidence`); null otherwise
 * @param {{ repoUrl: string, cutCommit: string, changelog: string, dataDigest?: string }} i.links  where the Evidence fold's Files fact points: the repo's page, the commit `shipyard cut` made, the changelog's path, and, for a release whose data is in the PR's body, the `Release-Data` digest the cut commit names
 * @param {{ sha: string, version: string|null, unread?: boolean }} [i.shipyard]  the Shipyard code that ran the record: the commit of the published workflow (the job's `job_workflow_sha`) and the release tag that names it, null when none does
 * @param {string|null} [i.configFile]  the config file the record read, named where a line says where a setting is set
 * @param {'independent'|'requester'|'none'} [i.releaseApproval]  the release branch's `releaseApproval` (lib/drivers.js), never the
 *   candidate's: `requester`, a person who only asked for a change may approve it; `none`, no approval is required (independent when unset)
 * @param {string|null} [i.releaseApprovalFile]  the release branch's config file that sets it, which the page names
 * @param {string|null} [i.previousApproval]  the rule the previous release's config sets (the Approval rule row says when the release branch's moved since)
 * @param {string|null} [i.candidateApproval]  the rule (`independent`, `requester` or `none`) the release's own config sets, which the Approval rule row compares with `releaseApproval`, the release branch's
 * @param {{ count: number, branch: string, sources?: string[], unread?: boolean }|null} [i.githubReview]  with `releaseApproval: none`, the review GitHub's own rules on the base branch require (lib/branch-review.js; `unread` when the rules could not be read, a review then taken as required); the release PR then needs a person's approval, and the page says why
 * @param {Map<number, { logins: Set<string>, complete: boolean }>} [i.writersByPr]  with `releaseApproval: requester`, who wrote each
 *   change (lib/drivers.js `writersOfPull`), read live: the people whose approval does not cover it. A change with none bars every driver
 * @param {string[]} [i.approvers]  the repo's approvers (the area's team on shipyard.yml): whether the independent review line names another approver
 * @param {Map<string, string>} [i.names]  each person's GitHub profile name, by lowercase login
 * @param {number} [i.prNumber]  the release PR's number, for the link to its Checks tab
 * @param {string[]|null} [i.tests]  the repo's `tests` (shipyard.yml): the jobs that are tests, so a skipped or still running job it does not name is left out; null counts every job
 * @param {{ releaseBody: string, releaseNotes: string }} [i.published]  the CHANGELOG section and the release notes at the head
 */
function buildRecord(i) {
  const fleetLogins = new Set((i.fleetLogins || []).map(loginKey));
  const ignoreChecks = new Set(i.ignoreChecks || []);
  const names = i.names || new Map();
  const rule = i.releaseApproval === 'requester' || i.releaseApproval === 'none' ? i.releaseApproval : 'independent';
  const ruleFile = rule !== 'independent' && typeof i.releaseApprovalFile === 'string' ? i.releaseApprovalFile : null;
  const changes = changesRow({
    facts: i.facts, reviewsByPr: i.reviewsByPr, driversByPr: i.driversByPr, headsByPr: i.headsByPr, releaseReviews: i.releaseReviews, head: i.head, fleetLogins,
    writersBySha: i.writersBySha instanceof Map ? i.writersBySha : new Map(), requesterMayApprove: rule === 'requester',
    writersByPr: i.writersByPr instanceof Map ? i.writersByPr : new Map(), noApproval: rule === 'none',
  });
  const independent = independentRow(changes);
  // `releaseApproval: none` still needs one person's approval of a release that holds a PR merged past a reviewer's call for a person, and
  // where GitHub's rules on the base branch require a review (`i.githubReview`, as `reviewRequiredOn` in lib/branch-review.js reads it).
  const heldForPerson = rule === 'none' && Array.isArray(i.gated) ? i.gated.length : 0;
  const githubReview = rule === 'none' && i.githubReview && Number.isInteger(i.githubReview.count) && i.githubReview.count > 0 ? i.githubReview : null;
  // The release check's own wait for an approval (`Waits for an approval (9)`) is a need too, so the record alone decides whether a person
  // must approve and the ask and the gate follow the page: a check whose read of the rules failed where the record's did not parks nothing
  // with nobody told. A re-run of the check with good reads posts a pass, and the need is gone.
  const checkWaits = rule === 'none' && releaseCheckWaits(releaseCheckAnswer(i.statuses || []));
  const approval = approvalRow({
    releaseReviews: i.releaseReviews, head: i.head, fleetLogins, required: rule !== 'none' || heldForPerson > 0 || githubReview !== null || checkWaits, file: ruleFile,
    gated: heldForPerson, github: githubReview, check: checkWaits,
  });
  const tested = testedRow({
    results: i.results, evidenceMissing: i.evidenceMissing, runFailed: i.runFailed || null, checkRuns: i.checkRuns, statuses: i.statuses || [], ignoreChecks, tests: i.tests || null,
    approvalWaiting: approval.state === 'waiting' || changes.failing.length > 0 || changes.failingCommits.length > 0,
  });
  const sameBuild = { state: i.sameBuild.ok ? 'pass' : 'fail', detail: i.sameBuild.detail };
  // A first release (lib/first-release.js) has no release tag before it: its range starts at a ref.
  const previous = { tag: i.facts.range.from, commit: i.facts.range.fromCommit, ...(i.facts.firstRelease ? { first: true } : {}) };
  const report = reportRows(i.report, i.evidencePath || null);
  const reasons = [
    ...tested.problems,
    ...report.filter((r) => r.problem).map((r) => r.problem),
    ...(sameBuild.state === 'fail' && i.results ? [`the build tested is not the build that ships: ${clean(sameBuild.detail, 200)}`] : []),
  ];
  const recommendation = reasons.length ? 'HOLD' : 'SHIP';
  const items = checkItems({ results: i.results, tested, report, tests: i.tests || null });
  // What the Checks table of the Evidence fold shows: each test's one answer, and the checks on the commit that are no test's.
  const folded = foldTests({ results: i.results, checks: tested.checks, tests: i.tests || null });
  // Each change's label, by PR, for the Still needed row.
  const labels = new Map();
  for (const c of changeLabelsOf(i.prep)) for (const pr of c.covers) if (!labels.has(pr)) labels.set(pr, oneLine(c.label));
  const decision = decisionOf({
    hold: recommendation === 'HOLD', items, results: i.results, sameBuildFails: sameBuild.state === 'fail' && Boolean(i.results), report, approval, names, fleetLogins,
    changes, approvers: i.approvers || [], labels,
    unexplained: i.results ? tested.problems.filter((x) => /^no (test results|staging steps) were recorded$/.test(x)) : [],
    testFailed: i.results && tested.runFailed ? { steps: failedStepsOf(i.results) } : null,
    prepReport: i.prep.report, coverWait: tested.coverWait === true, checkFirst: checkFirstOf(i.prep), approvalRule: i.facts.approvalRule,
    judgedRule: rule, candidateRule: i.candidateApproval, previousRule: i.previousApproval, firstRelease: Boolean(i.facts.firstRelease),
  });
  return {
    recommendation,
    reasons,
    decision,
    items,
    top: renderTop({
      facts: i.facts, prep: i.prep, tag: i.tag, status: { decision },
    }),
    level: { bump: i.prep.level.bump, reasons: i.prep.level.reasons.map(oneLine), ...(i.facts.firstRelease ? { first: oneLine(i.facts.firstRelease.version) } : {}), ...(i.facts.profile === 'light' ? { light: true } : {}) },
    askSecondApprover: i.facts.askSecondApprover === true,
    // Who may approve the release, by the release branch's config (rule 9, `releaseApproval`): never the facts', which the candidate
    // made. The Evidence fold names a rule other than the default.
    releaseApproval: rule,
    // The release branch's config file that sets it, for that line.
    releaseApprovalFile: ruleFile,
    prNumber: Number.isInteger(i.prNumber) ? i.prNumber : null,
    // `{ releaseBody, releaseNotes }` as the head holds them, for the first fold; null leaves the cut's.
    published: i.published && typeof i.published.releaseBody === 'string' ? { releaseBody: i.published.releaseBody, releaseNotes: String(i.published.releaseNotes || '') } : null,
    links: i.links || null,
    shipyard: i.shipyard && /^[0-9a-f]{40}$/.test(i.shipyard.sha) ? { sha: i.shipyard.sha, version: i.shipyard.version || null, unread: i.shipyard.unread === true } : null,
    tag: i.tag,
    head: i.head,
    names,
    fleetLogins,
    approvers: i.approvers || [],
    folded,
    // Whether the repo calls announce.yml at the head (null: not read), for the Announce step of what happens on merge.
    announces: typeof i.announces === 'boolean' ? i.announces : null,
    // The site repo the product's changelog page goes to (null: none, or not read), for the same step.
    announcePage: typeof i.announcePage === 'string' ? i.announcePage : null,
    // The config file the record read the repo's settings from (`.github/shipyard.yml`; null: none), so a line that names where a setting is set names the right file.
    configFile: typeof i.configFile === 'string' ? i.configFile : null,
    // The PRs of the range that merged past a reviewer's call for a person (lib/release-gated.js), listed above the top.
    gated: Array.isArray(i.gated) ? i.gated : [],
    // Where the base branch lacks the last release (lib/release-behind.js): the one line above the top that says why the Files tab shows more; null for none.
    behind: i.behind && typeof i.behind === 'object' ? i.behind : null,
    rows: {
      changes, tested, independent, approval, sameBuild, previous, report,
    },
    results: i.results,
    releaseRun: i.releaseRun && RUN_ID.test(String(i.releaseRun)) ? String(i.releaseRun) : null,
    evidencePath: i.evidencePath || null,
  };
}

// ---------------------------------------------------------------------------
// The status

// A status description is plain text: the entities `clean` wrote for a table cell are turned back, and a backtick,
// which only marks code in the body, is left out.
const UNCLEANED = new Map([...'\\|`<>[]*_~#&'].map((c) => [`&#${c.charCodeAt(0)};`, c]));
const unclean = (text) => String(text).replace(/&#\d+;/g, (m) => UNCLEANED.get(m) || m);
const oneLineStatus = (text) => {
  const flat = unclean(text).replace(/`/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > STATUS_MAX ? `${flat.slice(0, STATUS_MAX - 1).trimEnd()}…` : flat;
};

/**
 * The verdict as the commit status `shipyard/release` shows it, from the same record the body shows:
 *   failure  HOLD, the description names the first reason;
 *   pending  SHIP, but a step is still open: a check still running, a second approver (in every repo once an approval of the head leaves a change uncovered; before any
 *            approval only where the repo's `askSecondApprover` is on: the page's Still needed row names who may give it in every repo), or a commit with no pull
 *            request, which a person who did not write it must review by hand and then approve; and, with every other step done, the
 *            approval itself: no person's approval of the release PR at this head is recorded yet ("SHIP: waiting
 *            for 1 approval"), as when a push came after it;
 *   success  SHIP, the release PR approved at this head by the record's own reading, and nothing else open.
 * The description is one line under 140 characters.
 */
function releaseStatus(record) {
  const { rows } = record;
  if (record.recommendation === 'HOLD') {
    return { state: 'failure', description: oneLineStatus(`HOLD: ${record.reasons[0]}`) };
  }
  const open = (why) => ({ state: 'pending', description: oneLineStatus(`SHIP, but a step is open: ${why}`) });
  if (rows.tested.waiting.length) return open(rows.tested.waiting[0]);
  // Rule 9 is read in every repo: once an approval of the head is there, a change it does not cover is a second approval still
  // to come (the release check waits for it, and says so), and the release does not ship before it. `askSecondApprover` only
  // makes the status wait for it before any approval too.
  // The release check says it waits for one more approval for a change the record cannot see (a fix merged after the cut).
  if (rows.tested.coverWait) return open(`${SECOND_APPROVER_NEEDED}, the release check waits for an approval of a change merged since the cut`);
  if (rows.changes.failing.length && (record.askSecondApprover || rows.approval.state === 'pass')) {
    return open(`${SECOND_APPROVER_NEEDED}, #${rows.changes.failing[0]} has no approval from a person who did not ${writeWords(rows.changes, [rows.changes.failing[0]]) ? 'write' : 'drive'} it`);
  }
  // A commit with no PR is a change nobody reviewed: once an approval of the head is there, one from a person who did not write it
  // is still to come when that approval's giver wrote it (the release check waits for it too).
  if ((rows.changes.failingCommits || []).length && rows.approval.state === 'pass') {
    return open(`${SECOND_APPROVER_NEEDED}, commit ${rows.changes.failingCommits[0]} has no approval from a person who did not write it`);
  }
  // A commit with no PR has no review to show, and the cut's facts never change, so nothing but a person could clear it: their
  // approval of the release PR at this head, from a person who did not write it, is the review (without it the status would stay pending for good).
  // One made after the repo joined Shipyard has no route to an approval: the release check fails it, and so the record holds.
  if ((rows.changes.uncoverable || []).length) {
    return open(`commit ${rows.changes.uncoverable[0]} came by no pull request after the repo joined Shipyard, so no approval covers it`);
  }
  // Under `none`, a person's "Request changes" at the head is still a step open: never a pass, whether or not the release still
  // needs a person's approval (`stillNeeded`) and whoever else approved.
  if ((rows.approval.changesRequested || []).length) {
    return open(`${rows.approval.changesRequested.map((l) => clean(l, 40)).join(', ')} requested changes at ${record.head.slice(0, 7)}`);
  }
  // (Under `none` no commit needs a review of its own: what is still open there is the release PR's one approval, which the check below says.)
  if (rows.changes.unattributed.length && rows.approval.state !== 'pass' && !rows.changes.noApproval) {
    return open(`a person must review commit ${rows.changes.unattributed[0].sha} by hand, as it has no pull request, and approve`);
  }
  // The record's own reading of the approval, at the head the page was written for, is part of the gate: GitHub's
  // count of reviews alone would let an auto-merge land at the approval, before the review run has recorded it.
  if (rows.approval.state !== 'pass') return { state: 'pending', description: oneLineStatus('SHIP: waiting for 1 approval') };
  if (rows.approval.notRequired) return { state: 'success', description: oneLineStatus('SHIP: no approval is required (releaseApproval is none), nothing else is open') };
  // Under `none` where a person's approval is still needed (`stillNeeded`), the pass says the rule too, so the hub's poll knows a request
  // for changes at the head holds it (`NONE_PASS`).
  if (rows.approval.stillNeeded) return { state: 'success', description: oneLineStatus(`SHIP: approved at ${record.head.slice(0, 7)} (releaseApproval is none), nothing else is open`) };
  return { state: 'success', description: oneLineStatus(`SHIP: approved at ${record.head.slice(0, 7)}, nothing else is open`) };
}

// ---------------------------------------------------------------------------
// The text

const list = (items) => items.map((x) => `- ${x}`).join('\n');

// A path in a link: each part encoded, and the brackets a link ends at as well.
const urlPath = (p) => p.split('/').map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

// The release run the results came from, as a link: its `results` artifact holds the files the page sums up.
function releaseRunLink(record, label = 'release run') {
  const l = record.links;
  if (!record.releaseRun || !l) return '';
  return `[${clean(label, 100)}](${l.repoUrl}/actions/runs/${record.releaseRun})`;
}

const ICON = {
  pass: '✅', fail: '❌', waiting: '⏳', skip: '⏭',
};
// Why a check that never ran is shown as skipped: GitHub gives no reason, and a skip is never a pass.
const SKIP_REASON = 'it did not run, so it never passed';

// The runs left out, counted by reason in plain words: "2 scheduled, 1 Dependabot, 2 that are not tests". No run's name,
// no event word and no code span; a reason with no words of its own here is said in its own. Scheduled runs first, then
// Dependabot's, then the jobs that are not tests (a run another workflow's run started is one), then the rest in the order they came.
function leftOutCounts(notJudged) {
  const kinds = [
    [NOT_JUDGED_REASON.schedule, () => 'scheduled'],
    [NOT_JUDGED_REASON.dynamic, () => 'Dependabot'],
    [NOT_A_TEST_REASON, (n) => `that ${n === 1 ? 'is' : 'are'} not ${n === 1 ? 'a test' : 'tests'}`],
    [SUPERSEDED_REASON, () => 'replaced by a later attempt'],
  ];
  const counts = new Map();
  // A run another workflow's run started is counted with the jobs that are not tests: a reader needs no event word.
  for (const x of notJudged) {
    const reason = x.reason === NOT_JUDGED_REASON.workflow_run || x.reason === NOT_JUDGED_REASON.ask || x.reason === NOT_JUDGED_REASON.gate || x.reason === NOT_JUDGED_REASON.fixed ? NOT_A_TEST_REASON : x.reason;
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  const known = kinds.filter(([reason]) => counts.has(reason));
  const parts = known.map(([reason, words]) => `${counts.get(reason)} ${words(counts.get(reason))}`);
  for (const [reason, n] of counts) if (!kinds.some(([r]) => r === reason)) parts.push(`${n} ${oneLine(reason).replace(/`/g, '')}`);
  return parts.join(', ');
}

// The Checks table of the Evidence fold: a row for each test, with its one answer, and one for the staging steps, a row for the other checks on
// the commit (named only when they failed, wait or were skipped), a row for the report files and one for the runs left
// out. Never a paragraph.
function checksTable(record) {
  const r = record.results;
  const rows = [];
  const link = (url, label = 'log') => (url ? `[${label}](${url})` : '');
  if (r) {
    // Each test has one answer: the results' own, or the weaker one of the check on the commit that is the same test.
    r.tests.forEach((t, at) => {
      const item = record.folded.answers[at];
      const failed = t.status === 'fail' || t.failed > 0;
      const counts = ['passed', 'failed', 'skipped'].filter((k) => t[k] !== undefined && (k !== 'skipped' || t[k] > 0)).map((k) => `${t[k]} ${k}`).join(', ');
      let result;
      if (item.state === 'skip') result = `⏭ skipped: ${item.reason || SKIP_REASON}`;
      else if (item.state === 'waiting') result = '⏳ still running';
      else if (item.state === 'fail' && !failed) result = `❌ did not pass${item.reason ? `: ${item.reason}` : ''}`;
      else result = `${failed ? '❌' : '✅'} ${counts || (failed ? 'failed' : 'passed')}`;
      rows.push([`Test: ${clean(t.name, 60)}`, result, link(t.url)]);
    });
    const steps = r.staging.steps;
    if (steps.length) {
      const passed = steps.filter((x) => x.status === 'pass').length;
      const bad = steps.filter((x) => x.status !== 'pass');
      const result = bad.length
        ? `${bad.some((x) => x.status === 'fail') ? '❌' : '⏭'} ${passed} of ${steps.length} passed: ${bad.map((x) => `${clean(x.name, 40)} ${x.status === 'skip' ? `skipped${skipReasonOf(r.skipReasons, x.name) ? `: ${clean(skipReasonOf(r.skipReasons, x.name), 60)}` : ''}` : 'failed'}`).join(', ')}`
        : `✅ ${steps.length} of ${steps.length} passed`;
      const url = (steps.find((x) => x.url) || {}).url;
      rows.push([`Staging: ${steps.map((x) => clean(x.name, 40)).join(', ')}`, result, link(url)]);
    }
    // A run that did not succeed is a row of its own: its steps may all say pass or skip, and the run is still a failure.
    if (record.rows.tested.runFailed) rows.unshift(['Release test', `❌ ${cap(record.rows.tested.runFailed)}`, '']);
  } else {
    rows.push(['Test results', `❌ ${cap(record.rows.tested.problems[0] || 'no test results were recorded')}`, '']);
  }
  const { notJudged } = record.rows.tested;
  // The checks on the commit that are not a test above: a test is shown once, with its one answer.
  const onCommit = record.folded.rest;
  const checksTab = record.links && record.prNumber ? `[Checks tab](${record.links.repoUrl}/pull/${record.prNumber}/checks)` : '';
  if (onCommit.length) {
    const passed = onCommit.filter((c) => c.result === 'pass').length;
    const named = ['fail', 'waiting', 'skip'].flatMap((state) => onCommit.filter((c) => c.result === state).map((c) => `${c.name} ${{ fail: 'did not pass', waiting: 'still running', skip: 'skipped' }[state]}${c.reason ? `: ${c.reason}` : ''}`));
    const icon = onCommit.some((c) => c.result === 'fail') ? '❌' : onCommit.some((c) => c.result === 'waiting') ? '⏳' : '✅';
    rows.push(['Checks on this commit', `${icon} ${passed} of ${onCommit.length} passed${named.length ? `: ${named.join(', ')}` : ''}`, checksTab]);
  } else {
    rows.push(['Checks on this commit', 'none were found', checksTab]);
  }
  if (record.rows.report.length) {
    const what = record.rows.report.map((x) => x.word).join(' and ');
    const bad = record.rows.report.filter((x) => x.problem);
    const result = bad.length ? `❌ ${bad.map((x) => x.problem).join('; ')}` : `✅ ${record.rows.report.length === 1 ? 'written' : 'both written'}`;
    // The files stay in the release run's `results` artifact; the row links the run.
    rows.push([cap(what), result, record.rows.report.some((x) => !x.problem) ? releaseRunLink(record) : '']);
  }
  if (notJudged.length) {
    rows.push(['Left out', `${notJudged.length} run${notJudged.length === 1 ? ' that does' : 's that do'} not test this commit: ${leftOutCounts(notJudged)}`, '']);
  }
  // testedRow cleaned each name and result; the reasons are the record's own text.
  return ['| What | Result | Proof |', '|:--|:--|:--|', ...rows.map(([w, res, proof]) => `| ${cell(w)} | ${cell(res)} | ${proof} |`)].join('\n');
}

// The Evidence fold, which proves what the top states and never says it again: the read-at line, then a table of
// each change, the Checks table, a This release table of facts, and (written by the cut, after this block) what
// happens on merge. No fold inside. The full build digest is kept in a marker for the tag step's "Shipped" comment.
function renderRecord(record, { recordedAt } = {}) {
  const { rows, names, fleetLogins } = record;
  const { changes } = rows;
  const n = (l) => nameOf(l, names, fleetLogins);
  const sha7 = (sha) => `\`${String(sha).slice(0, 7)}\``;
  // Who wrote a commit with no PR: the author's GitHub account (as the page names people), else the name git holds.
  const writerOf = (u) => {
    const w = u.writers;
    if (!w) return 'not known';
    const who = w.author ? n(w.author) : w.authorName ? `${clean(w.authorName, 60)} (no GitHub account)` : 'not known';
    return w.committer ? `${who}, committed by ${n(w.committer)}` : who;
  };
  const reviewedBy = (line) => {
    if (line.changesRequestedBy.length) return `${andList(line.changesRequestedBy.map(n))} asked for changes`;
    if (!line.independentBy.length) return 'no one else';
    return andList(line.independentBy.map(n));
  };
  const each = [
    '| PR | Issue | Asked for by | Made by | Reviewed by |',
    '|:--|:--|:--|:--|:--|',
    ...changes.lines.map((l) => {
      const askers = askersOf(l, fleetLogins);
      return `| #${l.pr} | ${l.issues} | ${askers.length ? cell(andList(askers.map(n))) : 'no one named'} | ${l.author ? cell(n(l.author)) : 'not known'} | ${cell(reviewedBy(l))} |`;
    }),
    // A commit with no PR: who wrote it, and who approved it on this page (a person who did not write it covers it).
    ...changes.unattributed.map((u) => `| commit \`${u.sha}\` | none | no one named | ${cell(writerOf(u))} | ${u.afterJoin ? 'no pull request, made after the repo joined Shipyard: no approval covers it' : u.independentBy && u.independentBy.length ? cell(`${andList(u.independentBy.map(n))}, on this page`) : 'no pull request: a person who did not write it reviews it by hand and approves this page'} |`),
  ].join('\n');

  const r = record.results;
  const facts = [];
  facts.push(['Same build', rows.sameBuild.state === 'pass' && r
    ? `Tests and staging ran on one build, \`${r.build.digest.slice(0, 19)}\`, made from ${sha7(r.build.source)}. Since then only the release notes, changelog and evidence changed`
    : `No. ${clean(rows.sameBuild.detail, 300)}`]);
  facts.push(['Version', record.level.light
    ? `Light release: the version is the day and the day's count, so no level is chosen`
    : record.level.first
    ? `First release, ${record.level.first}, set by firstRelease in ${record.configFile || '.github/shipyard.yml'}. The prep run's level, ${record.level.bump}, moves nothing`
    : `${cap(record.level.bump)}: ${record.level.reasons[0]}`]);
  const p = rows.previous;
  // The rule 9 setting a repo picks for itself, named where an auditor reads who asked for each change and who reviewed it.
  if (record.releaseApproval === 'none') {
    facts.push(['Approval', rows.approval.stillNeeded
      ? `One person's approval was needed: ${noneNeed(rows.approval)}`
      : `Not required: releaseApproval is none in ${record.releaseApprovalFile || 'the config'} on the release branch, so this release needed no person's approval, of the release PR or of any change`]);
  }
  if (record.releaseApproval === 'requester') {
    facts.push(['Independent approval', `Whoever asked for a change (filed its issue or armed it) may approve it: releaseApproval is requester in ${record.releaseApprovalFile || 'the config'} on the release branch. A person who wrote a change (opened its PR, or wrote or committed one of its commits) still cannot approve it, within the limits in docs/how-we-release.md ("What the key cannot see")`]);
  }
  facts.push(['Last release', p.first ? `None: this is the repo's first release, and its range starts at \`${clean(p.tag, 80)}\` (${sha7(p.commit)})` : `\`${clean(p.tag, 80)}\`, at ${sha7(p.commit)}`]);
  for (const x of rows.report) {
    if (x.key === 'prodPlan') facts.push(['Production plan', "Deploy production reads its plan from this PR's plan commit, never from this page. A plan commit pushed after an approval makes the page ask for the approval again"]);
    // A missing file is the Checks table's to say, once.
    if (x.key === 'templateDiff' && !x.problem) facts.push(['Template diff', x.summary]);
  }
  // The code that made this record. Callers call Shipyard at `@v0`, which moves with each release, so the
  // commit and the release it is are what say which code it was.
  if (record.shipyard) {
    const { sha, version, unread } = record.shipyard;
    // A tag list that could not be read is said so: it does not say no tag names the commit.
    facts.push(['Shipyard', version ? `${clean(version, 40)} (${sha.slice(0, 7)})` : `${sha.slice(0, 7)} (${unread ? 'release tag not read' : 'no release tag names it'})`]);
  }
  const l = record.links;
  const at = (sha, kind, path, label = path) => (l ? `[${clean(label, 100)}](${l.repoUrl}/${kind}/${sha}/${urlPath(path)})` : `\`${path}\``);
  // Where the results were read from: the release run's `results` artifact, or, for a candidate recorded before the record
  // stopped committing, the evidence folder its head holds. Nothing is committed for the page.
  if (r && record.releaseRun) facts.push(['Results', `From the \`results\` artifact of ${l ? releaseRunLink(record, `release run ${record.releaseRun}`) : `release run ${record.releaseRun}`}`]);
  else if (r && record.evidencePath) facts.push(['Results', `From the evidence in \`${clean(record.evidencePath, 160)}/\` at ${sha7(record.head)}, committed before the record stopped committing`]);
  // A release whose data is in the PR's body (`links.dataDigest`): the CHANGELOG at the cut commit, and the words that the rest
  // is kept here, pinned by the digest the cut commit names. An older release links its files under `releases/<tag>/`.
  const kept = l && l.dataDigest
    ? `${record.level.light ? 'the facts are' : 'the facts, the prep file and the notes are'} kept in this PR's body, pinned by the cut commit's \`Release-Data\` digest \`${String(l.dataDigest).replace(/^sha256:/, '').slice(0, 7)}\``
    : null;
  if (l) {
    facts.push(['Files', kept && record.level.light
      ? `At the cut commit ${sha7(l.cutCommit)}, ${kept}`
      : kept
      ? `${at(l.cutCommit, 'blob', l.changelog, 'CHANGELOG.md')} at the cut commit ${sha7(l.cutCommit)}; ${kept}`
      : record.level.light
      ? `${at(l.cutCommit, 'blob', `releases/${record.tag}/facts.json`, 'facts.json')} at the cut commit ${sha7(l.cutCommit)}`
      : `${at(l.cutCommit, 'blob', l.changelog, 'CHANGELOG.md')}, ${at(l.cutCommit, 'blob', `releases/${record.tag}/facts.json`, 'facts.json')} and ${at(l.cutCommit, 'blob', `releases/${record.tag}/prep.json`, 'prep.json')} at the cut commit ${sha7(l.cutCommit)}`]);
  }
  const factTable = ['| Fact | Value |', '|:--|:--|', ...facts.map(([k, v]) => `| ${k} | ${v.replace(/\n/g, ' ').replace(/(?<!\\)\|/g, '\\|')} |`)].join('\n');

  return [
    START,
    ...(r ? [`<!-- shipyard:build ${r.build.digest} -->`] : []),
    ...(record.releaseRun ? [releaseRunMarker(record.releaseRun)] : []),
    `Read from GitHub${recordedAt ? ` at ${recordedAt.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}).*$/, '$1 $2 UTC')}` : ''}, for commit ${sha7(record.head)}. Run \`shipyard record\` again after a review or a check changes.`,
    '',
    '#### Each change',
    '',
    each,
    '',
    '#### Checks',
    '',
    checksTable(record),
    '',
    '#### This release',
    '',
    factTable,
    END,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// The body

// The release run a record names (`<!-- shipyard:release-run <id> -->`, inside its block): the run whose `results` it was
// read from, or, when a review could not read them (an API error, a failed download), the run it could not read. A review reads it back
// to read the same results (lib/release-run.js). Null for a record that names none
// (one read from committed evidence, or written before the record named its run), or a body with no record block.
const RUN_ID = /^[1-9]\d{0,18}$/;
const releaseRunMarker = (id) => `<!-- shipyard:release-run ${id} -->`;
function releaseRunOf(body) {
  const text = String(body || '').replace(/\r\n?/g, '\n');
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s === -1 || e < s || s !== text.lastIndexOf(START) || e !== text.lastIndexOf(END)) return null;
  const found = [...text.slice(s, e).matchAll(/^<!-- shipyard:release-run (\S+) -->$/gm)].map((m) => m[1]);
  return found.length === 1 && RUN_ID.test(found[0]) ? found[0] : null;
}

// The tag the release PR was cut for, from its body's marker.
function tagOf(body) {
  const m = MARKER.exec(String(body || '').replace(/\r\n?/g, '\n'));
  return m ? m[1] : null;
}

// Puts `inner` between a pair of markers `shipyard cut` wrote. A body without the pair (or with
// it twice) is not one this layout's cut wrote.
function fill(text, start, end, inner, { keep = true } = {}) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a === -1 || b === -1 || b < a || a !== text.lastIndexOf(start) || b !== text.lastIndexOf(end)) {
    throw new Refusal(`the PR body has no ${start} ... ${end} block, once: it is not a body the current \`shipyard cut\` wrote, so cut again`);
  }
  return keep ? `${text.slice(0, a + start.length)}\n${inner}\n${text.slice(b)}` : `${text.slice(0, a)}${inner}${text.slice(b + end.length)}`;
}

// The new body: the top, and the audit record, each in the place the cut left for it. A record already there is
// replaced, never added to; nothing else in the body moves.
function applyRecord(body, record, opts) {
  let text = String(body || '').replace(/\r\n?/g, '\n');
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  const twice = (marker) => text.indexOf(marker) !== text.lastIndexOf(marker);
  if ((s === -1) !== (e === -1) || e < s || twice(START) || twice(END)) {
    throw new Refusal('the PR body has a broken audit-record block: the start and end markers must be there once each, start first. Put back the block the cut wrote, or cut again');
  }
  text = fill(text, TOP_START, TOP_END, record.top);
  // The PRs merged past a reviewer's call for a person, straight before the top; none leaves the body as it was.
  text = withGated(text, record.gated, TOP_START);
  // The base's lag behind the last release, first of all: why the Files tab shows more than this release changes.
  text = withBehind(text, record.behind, TOP_START);
  // What gets published, as the head holds it: a CHANGELOG section or release notes edited after the cut show here.
  if (record.published) text = fill(text, PUBLISHED_START, PUBLISHED_END, published({ tag: record.tag, ...record.published, page: record.announcePage, announces: record.announces === true }));
  // What happens on merge: its Announce step, as the head's workflows and release notes say. A body cut before this block
  // existed has none, and a record that read neither the workflows nor the notes has nothing to say: both are left as they are.
  const m = [text.indexOf(MERGE_START), text.indexOf(MERGE_END)];
  const oneBlock = m[0] !== -1 && m[1] > m[0] && m[0] === text.lastIndexOf(MERGE_START) && m[1] === text.lastIndexOf(MERGE_END);
  if (oneBlock && record.announces !== null && record.published) {
    const block = text.slice(m[0] + MERGE_START.length, m[1]).replace(/^\n|\n$/g, '');
    const announce = record.announces ? { notes: hasNotes(record.published.releaseNotes), page: record.announcePage } : null;
    text = fill(text, MERGE_START, MERGE_END, withAnnounce(block, announce));
  }
  text = fill(text, START, END, renderRecord(record, opts), { keep: false });
  return text;
}

// ---------------------------------------------------------------------------
// The notes for the release manager: a comment on the release PR, never part of its body

const notesMarker = (tag) => `<!-- shipyard:manager-notes ${tag} -->`;

// The comment's text, or null when the prep file has no notes.
function managerNotesComment(tag, notes) {
  const items = (notes || []).map((x) => `- ${oneLine(x)}`);
  if (!items.length) return null;
  return [notesMarker(tag), '**Notes for the release manager**', '', ...items, ''].join('\n');
}

module.exports = {
  RESULTS_FORMAT, START, END, RELEASE_STATUS, SECOND_APPROVER_WAIT, CHANGES_REQUESTED_WAIT, NONE_PASS, RELEASE_CHECK_STATUS, RELEASE_CHECK_WAITS, RELEASE_CHECK_MORE, isReleaseCheckStatus, releaseCheckAnswer, releaseCheckWaits, releaseStatus, REPORT_FILES, readReportText, readResults, buildRecord, renderRecord, decisionOf, applyRecord, tagOf, isFleet, lastReviews,
  clean, unclean, workflowRunOf, onlyReleaseRun, managerNotesComment, notesMarker, plainTitle, nameOf, changesRow, approvalRow, hasSecret, releaseRunOf, releaseRunMarker,
};
