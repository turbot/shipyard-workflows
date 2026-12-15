'use strict';

// The merge-back after a release is tagged: the release branch (`main`, `main-<x.y>`) is merged into
// the work branch the candidate was cut from, so the new tag's commit is in that branch's history and
// the next range has a start. One PR does it, merged with a merge commit once the checks the work
// branch requires (its rulesets and its classic protection) have passed on the PR; no other check on
// the head commit counts. A squash or a rebase would leave the tag's commit out of the work branch, so
// neither is ever asked for.
//
// Reads GitHub only, like the tag: no checkout, nothing from the repo is run. The reads use the job's
// token and the writes (the PR, its merge) the release App's. The checks are read with the App's token
// too: the job's own token holds no `checks` or `statuses` permission, and a caller grants only what it
// already did.

const { GitHubError, isTransient } = require('./github');
const { checkRunFinished } = require('./check-run');
const {
  Refusal, lineOf, WORK_BRANCH_TRAILER, isBranchName,
} = require('./release-git');
const { show, short } = require('./tag');

const SETTLED_OK = new Set(['success', 'neutral', 'skipped']);
// More rounds than this of GitHub saying "no" with every check green is a rule, not a race.
const BLOCKED_ROUNDS = 6;

const trailerPattern = new RegExp(`^${WORK_BRANCH_TRAILER}:[ \\t]*(.*?)[ \\t]*$`);

// How far down the candidate's first-parent line from its head to look for the cut commit. The cut
// commit is the first of the candidate, with any fix merged into the candidate (and, for a release
// recorded before the record stopped committing, its evidence commits) on top of it: a handful. The
// release PR's own commit list is no help, for it holds every commit of the work branch since the
// last release and GitHub lists at most 250 of them.
const MAX_WALK = 50;

// The work branch the cut recorded: the `Release-From` trailer of the cut commit, `chore(release): <tag>`,
// found by walking the first-parent line down from the PR's head. A commit with any other subject
// (a merged fix, an older record's evidence commit) is not the cut and its trailers are not read.
async function workBranchOf(github, repo, headSha, tag) {
  let sha = headSha;
  for (let step = 0; step < MAX_WALK && /^[0-9a-f]{40}$/.test(String(sha)); step++) {
    const commit = await github.getCommit(repo, sha);
    const lines = String(commit.message).replace(/\r\n?/g, '\n').split('\n');
    if (lines[0].trim() === `chore(release): ${tag}`) {
      for (const line of lines.slice(1)) {
        const m = trailerPattern.exec(line);
        if (m && m[1]) return m[1];
      }
      throw new Refusal(`the cut commit of ${tag} records no work branch (a Release-From line), so there is nowhere to merge it back to. Merge the release branch into the work branch it was cut from by hand, with a merge commit (never a squash or a rebase), so that ${tag}'s commit is in its history`);
    }
    sha = commit.parents[0];
  }
  throw new Refusal(`the cut commit of ${tag} is not in the ${MAX_WALK} commits below the release PR's head, so its work branch is not known. Merge the release branch into the work branch it was cut from by hand, with a merge commit (never a squash or a rebase), so that ${tag}'s commit is in its history`);
}

// A work branch is never a branch that releases, and never a candidate branch.
function checkWorkBranch(branch, release) {
  if (!isBranchName(branch) || branch.startsWith('release/')) {
    throw new Refusal(`the work branch the cut recorded, ${show(branch, 60)}, is not a branch name: merge ${release.base} back by hand`);
  }
  if (lineOf(branch) !== null) {
    throw new Refusal(`${release.tag} was cut from ${branch}, which is a release branch and no work branch: merge ${release.base} into the work branch that should have it by hand, with a merge commit`);
  }
}

// What a commit's checks say: names of the failed and the pending ones. The PR's head is the release
// branch's tip, the commit the push to `main` ran on, so its check runs include the ship and tag jobs of
// the workflow run this step is in (never done while this step waits): those are skipped, by the run id
// in their link. With `only` (the names the work branch requires), every other check is left out, and
// `missing` names each required check that has not reported at all.
const ownRunLink = (runId) => `/actions/runs/${runId}/`;
function checksOf(runs, statuses, { ownRun = null, only = null } = {}) {
  const failed = [];
  const pending = [];
  const reported = new Set();
  for (const r of runs) {
    const name = String(r.name || 'a check');
    // The run this step is in cannot finish while it waits, so a check of it is neither waited for nor missed.
    if (ownRun && String(r.details_url || '').includes(ownRunLink(ownRun))) { reported.add(name); continue; }
    if (only && !only.has(name)) continue;
    reported.add(name);
    if (!checkRunFinished(r)) pending.push(name);
    else if (!SETTLED_OK.has(r.conclusion)) failed.push(name);
  }
  const seen = new Set();
  for (const s of statuses) {
    const name = String(s.context || 'a status');
    if (seen.has(name)) continue; // newest first: the older answers of a context are replaced
    seen.add(name);
    if (only && !only.has(name)) continue;
    reported.add(name);
    if (s.state === 'pending') pending.push(name);
    else if (s.state !== 'success') failed.push(name);
  }
  const missing = only ? [...only].filter((n) => !reported.has(n)) : [];
  return { failed, pending, missing };
}

const names = (list) => list.slice(0, 5).map((n) => show(n, 60)).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');

function mergePrBody({ release, into }) {
  return [
    `Merges \`${release.base}\` back into \`${into}\` after ${release.tag} (release PR #${release.number}), so the tag's commit is in \`${into}\`'s history and the next release's range has a start.`,
    '',
    'Opened by Shipyard after the tag. **Merge it with a merge commit**, never a squash or a rebase: either would leave the tag\'s commit out of the branch.',
    '',
    'Changelog: The merge-back of a release into its work branch; it holds the release\'s own files and no change.',
    '',
    `<!-- shipyard:merge-back ${release.tag} -->`,
    '',
  ].join('\n');
}

// The open merge-back PRs of this repo: from the release branch into the work branch, lowest number first.
const openMergeBacks = async (client, repo, release, into) => (await client.listOpenPulls(repo)).filter((p) => p && p.head && p.base
  && p.head.ref === release.base && p.base.ref === into
  && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase()).sort((a, b) => a.number - b.number);

// The open merge-back PR to use: the lowest-numbered, so two runs that find several agree on one.
const findOpen = async (github, repo, release, into) => (await openMergeBacks(github, repo, release, into))[0];

// After this run opened `mine`, looks again. Another run may have opened one at the same moment (both looked, both found none),
// and two PRs for one release would each want merging. The lowest-numbered open one is kept, whichever run opened it: a run whose
// PR is not that one closes its own unmerged, with a comment that names the kept PR, and goes on with the kept one. The look is
// the writer's, which opened the PR and so sees it at once; `mine` counts even when the list lags.
async function keepLowest({
  writer, repo, release, into, mine,
}) {
  const open = await openMergeBacks(writer, repo, release, into);
  const kept = Math.min(mine, ...open.map((p) => p.number));
  if (kept === mine) return { number: mine, duplicate: null };
  await writer.createIssueComment(repo, mine, `Closed without merging: #${kept} is the merge-back of \`${release.base}\` into \`${into}\` after ${release.tag}, opened by another run at the same moment, and it is the one that is merged. This one holds the same commits, so nothing is lost.`);
  await writer.setPullState(repo, mine, 'closed');
  return { number: kept, duplicate: mine };
}

// The tag's commit is in the work branch when the branch is at it or ahead of it.
const contains = async (github, repo, release, into) => {
  const status = await github.compareStatus(repo, release.sha, into);
  return status === 'ahead' || status === 'identical';
};

// GitHub's answer when auto-merge is asked for a PR that can merge now: it merges at once instead.
const CAN_MERGE_NOW = /\b(clean|unstable) status\b/i;

// The auto-merge mode's end, once the PR is open: merged now where GitHub says it can merge, else auto-merge with a merge commit, and
// never a wait. Auto-merge that GitHub refuses (a repo that does not allow it) leaves the PR open with a warning: it is not a failure,
// for a person can merge it. The PR is read with the
// writer's token, which opened it and so sees it at once.
async function settleByAutoMerge({ writer, repo, number, opened, where }) {
  const pr = await writer.getPull(repo, number);
  if (pr.merged_at) return { action: 'merged', number, opened };
  if (pr.state === 'closed') {
    throw new Refusal(`${where} was closed without merging: the tag's commit is not in the work branch. Reopen it, or open the merge-back again by running this job again`);
  }
  // Auto-merge already on (a run before this one turned it on): nothing is asked twice.
  if (pr.auto_merge) return { action: 'auto-merge', number, opened };
  const sha = pr.head && pr.head.sha;
  const mergeNow = async () => {
    try {
      await writer.mergePull(repo, number, { method: 'merge', sha });
      return { action: 'merged', number, opened };
    } catch (e) {
      if (!(e instanceof GitHubError) || (e.status !== 405 && e.status !== 409)) throw e;
      return null;
    }
  };
  if (pr.mergeable_state === 'clean') {
    const done = await mergeNow();
    if (done) return done;
  }
  try {
    await writer.enablePullAutoMerge(pr, 'merge');
    return { action: 'auto-merge', number, opened };
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    if (CAN_MERGE_NOW.test(e.message)) {
      const done = await mergeNow();
      if (done) return done;
    }
    const why = /auto[- ]?merge is not allowed/i.test(e.message)
      ? 'the repo does not allow auto-merge (its allow_auto_merge setting is off)'
      : `GitHub would not turn on auto-merge (${String(e.message).replace(/[\r\n]+/g, ' ').slice(0, 200)})`;
    return {
      action: 'left-open', number, opened, warning: `${where} stays open: ${why}. A person merges it with a merge commit (never a squash or a rebase) once its checks pass`,
    };
  }
}

// The time limit passed while a read was still failing: the PR stays open, and the read that failed is named.
const unknownRefusal = (where, waitMs, failure) => new Refusal(`${where} did not merge in ${Math.round(waitMs / 60000)} minutes, for GitHub could not be read to know its checks passed (${failure}). It stays open: when its checks pass, merge it with a merge commit, or run this job again`);

// A duplicate this run closed is named in the result, so the line it prints says so.
const withDuplicate = (result, duplicate) => (duplicate ? { ...result, duplicate } : result);

/**
 * Opens the merge-back PR (or finds the open one) and merges it once the work branch's required checks pass.
 * Returns `{ action, number }`: `already` (the tag's commit is in the branch, nothing done), or `merged`. When another run opened a
 * merge-back PR at the same moment, the lower-numbered one is kept and this run closes its own, naming it in `duplicate`.
 * A PR that cannot merge is left open and throws a Refusal that says what to do.
 *
 * With `auto` (the hub's central tag, docs/release-hub.md) it waits for nothing: once the PR is open it is merged at once where
 * GitHub says it can merge, else auto-merge is turned on with a merge commit (`auto-merge`), and where GitHub refuses auto-merge
 * the PR is left open (`left-open`, with a `warning` to show). Without it, the waiting mode, as every other area runs it.
 */
async function mergeBack({
  github, writer, repo, release, into, ownRun = null, waitMs = 20 * 60000, pollMs = 20000, graceMs = 60000,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), auto = false,
}) {
  const { base, tag } = release;
  if ((await github.branchTip(repo, into)) === null) {
    throw new Refusal(`${into}, the work branch ${tag} was cut from, is gone: merge ${base} into the branch that holds that work now, by hand, with a merge commit`);
  }
  if (await contains(github, repo, release, into)) return { action: 'already', number: null };

  let pr = await findOpen(github, repo, release, into);
  let opened = false;
  let duplicate = null;
  if (!pr) {
    try {
      const made = await writer.createPull(repo, {
        title: `Merge ${base} back into ${into} after ${tag}`, body: mergePrBody({ release, into }), head: base, base: into,
      });
      pr = { number: made.number };
      opened = true;
      const kept = await keepLowest({
        writer, repo, release, into, mine: made.number,
      });
      if (kept.duplicate) {
        pr = { number: kept.number };
        opened = false;
        ({ duplicate } = kept);
      }
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 422) throw e;
      // A second run opened it between the read and the write, or there is nothing left to merge.
      pr = await findOpen(github, repo, release, into);
      if (!pr) {
        if (await contains(github, repo, release, into)) return { action: 'already', number: null };
        throw e;
      }
    }
  }
  const { number } = pr;
  const where = `#${number} (${base} into ${into})`;
  if (auto) {
    return withDuplicate(await settleByAutoMerge({
      writer, repo, number, opened, where,
    }), duplicate);
  }
  // What GitHub itself would ask of a person's merge into the work branch. Any other check on the head
  // commit (the production deploy's, which ran before the tag) is not this PR's, and is left out. Read once the wait begins.
  let required = null;

  const startedAt = now();
  let blocked = 0;
  // A read of the wait that still fails after the client's own tries (a 500, 502, 503, 504, a timeout or a dropped connection) is
  // "not known yet": the PR is never merged on a read that failed, the wait goes on and looks again after the poll, and at the
  // time limit the failed read is named. Any other failure (a 4xx, a body that is not JSON) is real and thrown. A write is never
  // caught here: a merge that fails is sent once, as it always was.
  let unknown = '';
  const readOrWait = async (what, read) => {
    try {
      return { value: await read() };
    } catch (e) {
      if (!isTransient(e)) throw e;
      unknown = `reading ${what}: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}`;
      return null;
    }
  };
  // One poll of waiting after a read that failed, or the refusal when the time limit leaves no room for another.
  const waitForUnknown = async () => {
    if (now() + pollMs > startedAt + waitMs) throw unknownRefusal(where, waitMs, unknown);
    await sleep(pollMs);
  };
  for (;;) {
    unknown = '';
    let got;
    try {
      got = await readOrWait('the PR', () => github.getPull(repo, number));
    } catch (e) {
      // The job's token can fail to see a PR the release App's token opened a second ago. Within the grace
      // that is a race, so look again (the kept PR of a race this run lost is as new); later, or on a PR found already open, a 404 is real and thrown.
      if (!(e instanceof GitHubError) || e.status !== 404 || !(opened || duplicate) || now() - startedAt >= graceMs) throw e;
      await sleep(pollMs);
      continue;
    }
    if (!got) {
      await waitForUnknown();
      continue;
    }
    const current = got.value;
    if (current.merged_at) return withDuplicate({ action: 'merged', number, opened }, duplicate);
    if (current.state === 'closed') {
      throw new Refusal(`${where} was closed without merging: ${tag}'s commit is not in ${into}. Reopen it, or open the merge-back again by running this job again`);
    }
    if (current.mergeable === false) {
      throw new Refusal(`${where} has a conflict and stays open. Merge ${into} into a branch made from ${base}, settle the conflict there, merge that branch into ${into} with a merge commit (never a squash or a rebase), and close #${number}`);
    }
    const sha = current.head && current.head.sha;
    // The checks the PR needs, and what they say: all read before any is judged, so one read that failed leaves every one unknown.
    const read = await readOrWait('its checks', async () => {
      if (!required) required = new Set(await writer.listRequiredChecks(repo, into));
      return checksOf(await writer.listCheckRuns(repo, sha), await writer.listCommitStatuses(repo, sha), { ownRun, only: required });
    });
    if (!read) {
      await waitForUnknown();
      continue;
    }
    const checks = read.value;
    if (checks.failed.length) {
      throw new Refusal(`${names(checks.failed)} failed on ${where}, which stays open. Fix it there or run the check again, then merge it with a merge commit, or run this job again`);
    }
    // A required check has not reported until its workflow has started on the PR: that is waited for,
    // never taken as passed. A branch that requires none has nothing to wait for but GitHub's own word.
    const waiting = [...checks.pending, ...checks.missing];
    const settled = !waiting.length;
    let reason = [
      checks.pending.length ? `${names(checks.pending)} still running` : '',
      checks.missing.length ? `waiting for ${names(checks.missing)} to report` : '',
    ].filter(Boolean).join(', ');
    if (settled) {
      try {
        await writer.mergePull(repo, number, { method: 'merge', sha });
        return withDuplicate({ action: 'merged', number, opened }, duplicate);
      } catch (e) {
        if (!(e instanceof GitHubError) || (e.status !== 405 && e.status !== 409)) throw e;
        if (e.status === 405) blocked += 1;
        reason = e.status === 405 ? 'GitHub would not merge it' : `its head moved to a newer commit than ${short(sha)}`;
        if (blocked >= BLOCKED_ROUNDS) {
          throw new Refusal(`GitHub would not merge ${where} though its checks pass: a required review or a branch rule is missing. It stays open: approve it and merge it with a merge commit, or run this job again`);
        }
      }
    }
    if (now() + pollMs > startedAt + waitMs) {
      throw new Refusal(`${where} did not merge in ${Math.round(waitMs / 60000)} minutes (${reason}). It stays open: when its checks pass, merge it with a merge commit, or run this job again`);
    }
    await sleep(pollMs);
  }
}

module.exports = {
  workBranchOf, checkWorkBranch, checksOf, mergeBack,
};
