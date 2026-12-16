'use strict';

// The hub's central steps (docs/release-hub.md): a plugin repo holds no key, so turbot/shipyard's `hub-release` workflow gates and
// tags its releases from outside, and learns of an approval and a merge by polling (decision 5 of #18). This file answers the
// two questions that poll and the two central steps ask:
//
//   - which steps are due now in the area's repos (`dueSteps`, run by `shipyard hub-due`): a gate for an approved open release
//     PR whose head the App has not gated since the last thing that could change its verdict, a tag for the newest release
//     PR merged into `main` while its tag, its Release, its Shipped comment or its merge-back is still to make, a branch
//     (#929) for a repo whose cut waits for its release branch: the hub App places `release/<version>`, never the plugin's job,
//     and, with `announce` (`hub-due --announce`, #1000), an announce for the oldest release the hub App tagged and has not
//     announced (`announceDue`), and, with `askChannels` (`hub-due --ask-channels`, #1001), an ask for each open release PR that the
//     Slack ask would accept and the hub App has not asked about (`askDue`);
//   - whether a repo is one the central steps may act on (`checkHubRepo`, run by `shipyard release-gate --repo` and
//     `shipyard tag --repo`): its `release_area` property is the area given, and the config on its `main` has the kind given.
//
// It reads GitHub only and writes nothing.
//
// The branch step is due (`branchDue`) while an unfinished `workflow_dispatch` run of the fixed caller on the repo's default branch
// holds a `release-branch` artifact and its `branch-await / await` job has not finished. That job waits until the ref is at the
// request's commit and ends within a few seconds of it (lib/release-branch.js `awaitBranch`), so "its await job is still going" is
// "its ref is not yet at its commit" read from the run's job list. The poll reads with the Start App's token, which holds no
// `actions` permission (docs/plan.md, the Start App's decision): GitHub lets any token list the runs, jobs and artifacts of a public
// repo, but downloads an artifact only for a token with `actions: read`. So the poll never opens the request: the branch job does,
// with the hub App's read token, through `shipyard release-branch --check --repo` (`findWaitingRun`) before its write token is made,
// and `--place` checks the run, the request and the ref again before it writes. A private repo's runs are not the Start App's to read; GitHub answers 404 and its
// branch step is never due: a person starts it by hand (`step: branch` with the repo).
//
// What the branch look costs: one call a repo a pass (the fixed caller's dispatched runs) while no run of it is going, and three more
// for a repo with an unfinished one (its default branch, the run's jobs, the run's artifacts). For the 4 pilot repos that is 4 calls a
// pass more (about 24 a pass and 96 an hour with the gate and the tag); for all 327 it is 327 a pass more (about 1,980 a pass and
// 7,900 an hour), still under the Start App's 12,500 an hour.
//
// The announce step (#1000) is due for the oldest release PR of a repo merged into `main` in the last 30 days whose tag the hub
// App made, whose GitHub Release is published, and on which the hub bot has written neither its done marker nor its held marker.
// The hub bot is the user of the App's Shipped comment on that PR, so no bot is configured: the App's id (`--app-id`) names it.
// A release that stays undone for a reason of its own (a page refused, so held; a Release still a draft) is passed over, and the
// repo's next, newer release is looked at, so it never holds back a newer one. What it costs: one comment read per merged release
// PR in the window, and three more (the tag's ref, its tag object, the Release) only for a PR not yet announced or held.

const { GitHubError } = require('./github');
const { decodeReleaseData } = require('./release-data');
const { oldCut } = require('./shipyard-version');
const { Refusal } = require('./release-git');
const { workBranchOf } = require('./merge-back');
const { loadReaderConfig } = require('./reader-config');
const { releaseApprovalOf } = require('./drivers');
const { fleetLoginsOf } = require('./openers');
const { gatedCount } = require('./release-gated');
const { reviewRequiredOn } = require('./branch-review');
const { YAML_FILE } = require('./repo-config');
const { PROPERTY } = require('./schedule');
const {
  RELEASE_STATUS, SECOND_APPROVER_WAIT, CHANGES_REQUESTED_WAIT, NONE_PASS, lastReviews, isFleet,
} = require('./record');
const { checkRunFinished } = require('./check-run');
const { pickArtifact } = require('./run-artifact');
const { ARTIFACT } = require('./release-branch');
const { shippedMarker } = require('./tag');
const { readRecord } = require('./release-pr');
const {
  parseState, madeByApp, askHold, stuckMessage,
} = require('./ask');
const { channelFor } = require('./hub-ask');

// A release merged longer ago than this is not looked at: its tag was made, or a person has taken it over (lib/start.js
// `releasePulls` reads the same window).
const RECENT_MERGE_MS = 14 * 24 * 60 * 60 * 1000;
// A release merged longer ago than this is never announced: the announce look reads further back than the tag look, so a catch-up
// that slips past a weekly start still finds the releases it owes (decision 2 of #1000).
const ANNOUNCE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// The branch a hub release PR goes into, the one the central steps act on.
const RELEASE_BASE = 'main';
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;
// The fixed caller whose cut asks for a release branch, and the job of that run that waits for it: workflows/router.yml's
// `branch-await`, which calls release-branch.yml's `await`. GitHub names a called job `<the caller's job> / <its own>`, after any
// outer caller's name.
const ROUTER_FILE = 'shipyard-release.yml';
const ROUTER_PATH = `.github/workflows/${ROUTER_FILE}`;
const AWAIT_JOB = /(?:^|\/ )branch-await \/ await$/;
const RUN_ID = /^[1-9][0-9]{0,18}$/;

const show = (value, max = 80) => {
  const text = JSON.stringify(String(value));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const time = (iso) => {
  const t = Date.parse(String(iso || ''));
  return Number.isFinite(t) ? t : null;
};
const sameRepo = (p, repo) => Boolean(p && p.head && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase());
// A release PR of the repo into `main`, as `shipyard cut` opens it: a `release/X.Y.Z` branch of the same repo.
const isReleasePr = (p, repo) => sameRepo(p, repo) && RELEASE_HEAD.test(String(p.head.ref)) && Boolean(p.base) && p.base.ref === RELEASE_BASE;

// The App's own `shipyard/release` check runs: by the App's id when it is given, else any check run of that name.
const ownGate = (appId) => (r) => Boolean(r) && r.name === RELEASE_STATUS && (appId === null || (r.app && Number(r.app.id) === appId));
// Newest first: a check run's id grows with each one GitHub makes, a re-run included.
const newestFirst = (a, b) => (Number(b.id) || 0) - (Number(a.id) || 0);

// The old cut a PR's body names, as `oldCut` says it, or null: a body with no release data, or data that cannot be decoded, is
// not one (the gate reads it and says what is wrong with it). The payload's shape is not checked: a cut old enough to be held
// may well be of a shape this Shipyard no longer accepts, and its `shipyard` key is all that is read.
function oldCutOf(pr, current) {
  let found;
  try {
    found = decodeReleaseData(pr.body);
  } catch {
    return null;
  }
  if (!found || !found.payload || typeof found.payload !== 'object' || Array.isArray(found.payload)) return null;
  return oldCut({ cutter: found.payload.shipyard, current });
}

// Whether the release branch a PR goes into says no approval is required (`releaseApproval: none`, lib/drivers.js), read only for a
// PR with no approval at its head. A config that cannot be read, or says anything else, is no: the gate then waits for an
// approval, as it always did, which is never looser. A release whose page lists a PR merged past a reviewer's call for a person (lib/release-gated.js)
// still needs one person's approval under none, so it waits for it too, and so does one whose base branch GitHub's own rules require a review
// on (lib/branch-review.js): the gate would otherwise run on every poll for a release that waits for that review. Rules that cannot be read count as
// requiring one, so a failed read never starts a gate that a person's approval has to unblock; `warn` is told which repo's rules could
// not be read, since the poll would otherwise say nothing of a repo it leaves waiting.
async function needsNoApproval({
  github, repo, pr, warn = () => {},
}) {
  if (gatedCount(pr.body) > 0) return false;
  const ref = pr.base && typeof pr.base.ref === 'string' && pr.base.ref ? pr.base.ref : RELEASE_BASE;
  try {
    const loaded = await loadReaderConfig({ github, repo, ref }, { warn: () => {} });
    if (loaded.file === null || releaseApprovalOf(loaded.config, loaded.file) !== 'none') return false;
    return (await reviewRequiredOn({ github, repo, branch: ref, warn: (line) => warn(`${repo}: ${line}`) })) === null;
  } catch {
    return false;
  }
}

/**
 * Whether the gate is due for an open release PR: an `APPROVED` review at its head (or, where the release branch's config says
 * `releaseApproval: none`, none needed), and the App's newest `shipyard/release`
 * there absent, not finished, or finished without success and older than a review at the head or a finished check run at the
 * head that is not the App's own; a gate that waits only for a second approval (`SECOND_APPROVER_WAIT`) is due on the same two things,
 * not on every poll, and so is one that waits on a person's "Request changes" (`CHANGES_REQUESTED_WAIT`), which is also due once that
 * request is dismissed or replaced. A gate that passed is due again when a review of the head came after it (under `releaseApproval:
 * none` a person's "Request changes" holds the release), when it passed under none (`NONE_PASS`) while a person's request stands at the
 * head (one left while the gate read the reviews), or when the PR's release data was cut two or more minor versions before the
 * Shipyard `current` (`oldCut`): the gate then posts a HOLD, so the PR cannot merge. Two reads: the reviews, then (only for an
 * approved head, or one whose release branch needs no approval) the head's check runs; an unapproved head also reads `main`'s config; the release data is read from the PR's own body, with no call.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function gateDue({
  github, repo, pr, appId = null, current = null, warn = () => {},
}) {
  const head = pr.head && pr.head.sha;
  const all = (await github.listPullReviews(repo, pr.number)).filter(Boolean);
  const reviews = all.filter((r) => r.commit_id === head);
  // Is this head worth a look? Any approval at the head, whatever came after it: a review that came later is for the check below to see.
  const approved = reviews.some((r) => String(r.state).toUpperCase() === 'APPROVED');
  if (!approved && !(await needsNoApproval({
    github, repo, pr, warn,
  }))) return { due: false, why: 'no approval of its head' };
  const said = approved ? 'approved' : 'no approval is required (releaseApproval is none)';
  // Whether a person's "Request changes" stands at the head, read as the record reads it: each person's last say is read first, over every
  // commit, and then the ones at the head are kept (lib/record.js `approvalRow`), so a person who requested changes at the head and then approved
  // an older commit has no request standing. Never the fleet's own accounts (an App's bot or one of its user accounts), whose request the record
  // does not count either.
  const fleet = new Set(fleetLoginsOf());
  const standing = [...lastReviews(all).values()].filter((r) => r.commit === head).some((r) => r.state === 'CHANGES_REQUESTED' && !isFleet(r.user, fleet));
  const runs = await github.listCheckRuns(repo, head);
  const own = ownGate(appId);
  const gate = runs.filter(own).sort(newestFirst)[0];
  if (!gate) return { due: true, why: `${said}, and no ${RELEASE_STATUS} at its head` };
  if (!checkRunFinished(gate)) {
    // A gate that waits only for one more approval (the head's approval covers part of the changes) changes with a review of
    // the head, or a check run at the head that finishes (it may fail, which holds), so it is not posted again every poll
    // until one of them comes.
    const since = time(gate.started_at);
    const title = String((gate.output && gate.output.title) || '');
    // A gate that waits on a person's "Request changes" (`releaseApproval: none`) changes when it is dismissed or replaced, which
    // the reviews read here show, or with a newer review or finished check run: not posted again every poll while it stands.
    if (CHANGES_REQUESTED_WAIT.test(title) && standing && since !== null && !reviews.some((r) => time(r.submitted_at) > since)
      && !runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > since)) {
      return { due: false, why: `${RELEASE_STATUS} at its head waits for a request for changes to be dismissed, and nothing there is newer` };
    }
    const waitsForApproval = title.startsWith(SECOND_APPROVER_WAIT);
    if (waitsForApproval && since !== null && !reviews.some((r) => time(r.submitted_at) > since)
      && !runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > since)) {
      return { due: false, why: `${RELEASE_STATUS} at its head waits for a second approval, and nothing there is newer` };
    }
    return { due: true, why: `${said}, and the ${RELEASE_STATUS} at its head is not finished` };
  }
  if (gate.conclusion === 'success') {
    const old = oldCutOf(pr, current);
    if (old) return { due: true, why: `${RELEASE_STATUS} passed at its head, but its release was cut by Shipyard ${old.by}, two or more minor versions before ${old.current}` };
    // A review of the head after the pass can change it: under `releaseApproval: none`, a person's "Request changes" holds the
    // release (#1148). The gate then runs once more, and its newer pass or wait answers the next poll.
    const passed = time(gate.completed_at);
    if (passed !== null && reviews.some((r) => time(r.submitted_at) > passed)) return { due: true, why: `a review of its head came after the ${RELEASE_STATUS} that passed` };
    // A pass under none while a person's request stands at the head: the request came while the gate read the reviews, before its post,
    // so no time shows it is newer. The gate runs once more, and waits on it; a request the gate saw would not have passed.
    const title = String((gate.output && gate.output.title) || '');
    if (standing && NONE_PASS.test(title)) return { due: true, why: `a person's request for changes stands at its head, and the ${RELEASE_STATUS} there passed under releaseApproval: none` };
    return { due: false, why: `${RELEASE_STATUS} passed at its head` };
  }
  const at = time(gate.completed_at);
  if (at === null) return { due: true, why: `${RELEASE_STATUS} at its head has no time it finished` };
  // A HOLD does not end the gating of a head: a second approval (rule 9) or a check run again changes the verdict.
  if (reviews.some((r) => time(r.submitted_at) > at)) return { due: true, why: `a review of its head came after the ${RELEASE_STATUS} that did not pass` };
  if (runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > at)) {
    return { due: true, why: `a check run at its head finished after the ${RELEASE_STATUS} that did not pass` };
  }
  return { due: false, why: `${RELEASE_STATUS} did not pass at its head, and nothing there is newer` };
}

// The work branch the cut recorded, read as the merge-back reads it (lib/merge-back.js `workBranchOf`, which walks down from the
// head to the cut commit). A cut that recorded none, or one out of reach, is no branch: a person's to do.
async function workBranchOfHead(github, repo, pr, tag) {
  try {
    return { branch: await workBranchOf(github, repo, pr.head.sha, tag) };
  } catch (e) {
    if (e instanceof Refusal) return { branch: null };
    throw e;
  }
}

/**
 * Whether the tag is due for a release PR merged into `main`: its tag is not made, or the tag is made and the work branch the cut
 * recorded does not hold the merge commit and no merge-back PR of it is in `open` (the repo's open PRs, already read). The central
 * tag makes the tag, the Release, the Shipped comment and the merge-back in that order and stops at the first that fails, so a
 * merge-back that is missing means a later run still has work. At most three reads: the tag, the head commit, the comparison.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function tagDue({
  github, repo, pr, open, tagPrefix = 'v',
}) {
  const tag = `${tagPrefix}${RELEASE_HEAD.exec(pr.head.ref)[1]}`;
  if (!(await github.getTagRef(repo, tag))) return { due: true, why: `${tag} is not tagged` };
  const { branch: into } = await workBranchOfHead(github, repo, pr, tag);
  if (!into) return { due: false, why: `${tag} is tagged, and the cut recorded no work branch to merge it back into: that is a person's to do` };
  const openBack = (open || []).find((p) => p && p.head && p.base && p.head.ref === RELEASE_BASE && p.base.ref === into && sameRepo(p, repo));
  if (openBack) return { due: false, why: `${tag} is tagged, and its merge-back #${openBack.number} is open` };
  const status = await github.compareStatus(repo, pr.merge_commit_sha, into);
  if (status === 'ahead' || status === 'identical') return { due: false, why: `${tag} is tagged, and ${into} holds it` };
  return { due: true, why: `${tag} is tagged, but ${into} does not hold it and no merge-back PR is open` };
}

// The hub bot's markers on a release PR: the done marker the announce step writes once the page, the post and the "Live in"
// comments are all done, and the held marker it writes when the page is refused or the release data cannot be read (a refusal no later poll can clear).
const announcedMarker = (tag) => `<!-- shipyard:hub-announced ${tag} -->`;
const heldMarker = (tag) => `<!-- shipyard:hub-announce-held ${tag} -->`;
// A tagger email GitHub gives an account: `<id>+<login>@users.noreply.github.com`.
const NOREPLY = /^([1-9][0-9]{0,15})\+[^@\s]+@users\.noreply\.github\.com$/i;
const bodyOf = (c) => String((c && c.body) || '');

/**
 * The hub bot of a release: the user of the first comment on the release PR that holds the tag's Shipped marker, was made by the
 * App `appId` (`performed_via_github_app.id`) and is by a Bot account with an id. Null when there is none: a Shipped comment of
 * any other account or App does not make one.
 * @returns {object|null}
 */
function hubBotOf(comments, tag, appId) {
  const marker = shippedMarker(tag);
  const app = Number(appId);
  const found = (comments || []).find((c) => c && bodyOf(c).includes(marker)
    && c.performed_via_github_app && Number(c.performed_via_github_app.id) === app
    && c.user && c.user.type === 'Bot' && Number.isSafeInteger(Number(c.user.id)) && Number(c.user.id) > 0);
  return found ? found.user : null;
}

/**
 * Why one merged release PR is not due to be announced, or null when it is. The comments first; the tag's ref and object only for
 * a PR that passed the comment checks; the Release only for one that passed the tag checks.
 */
async function notAnnounceDue({
  github, repo, pr, appId, tagPrefix,
}) {
  const tag = `${tagPrefix}${RELEASE_HEAD.exec(pr.head.ref)[1]}`;
  const comments = await github.listIssueComments(repo, pr.number);
  const bot = hubBotOf(comments, tag, appId);
  if (!bot) return { tag, why: `${tag} has no Shipped comment of the hub App` };
  const own = comments.filter((c) => c && c.user && Number(c.user.id) === Number(bot.id));
  if (own.some((c) => bodyOf(c).includes(announcedMarker(tag)))) return { tag, why: `${tag} is announced` };
  if (own.some((c) => bodyOf(c).includes(heldMarker(tag)))) return { tag, why: `${tag} is held` };
  const ref = await github.getTagRef(repo, tag);
  if (!ref) return { tag, why: `${tag} is not tagged` };
  if (ref.type !== 'tag') return { tag, why: `${tag} is not an annotated tag` };
  const object = await github.getTagObject(repo, ref.sha);
  const email = object.tagger && object.tagger.email;
  const by = NOREPLY.exec(String(email || ''));
  if (!by || Number(by[1]) !== Number(bot.id)) return { tag, why: `${tag} was not tagged by the hub App` };
  if (!(await github.getPublishedRelease(repo, tag))) return { tag, why: `${tag} has no published GitHub Release` };
  return null;
}

/**
 * Whether the announce step is due for a repo, and for which release PR: over `merged` (its release PRs merged within
 * `ANNOUNCE_WINDOW_MS`), oldest first, the first whose tag's Shipped comment is the hub App's (`hubBotOf`), on which that bot has
 * written neither its done nor its held marker, whose tag is an annotated tag the bot made (its tagger email is the bot's noreply
 * address), and whose GitHub Release is published. Any other PR is passed over, and the next, newer one is looked at.
 * @returns {Promise<{due: boolean, why: string, pr?: object}>}
 */
async function announceDue({
  github, repo, merged, appId, tagPrefix = 'v',
}) {
  const oldestFirst = (merged || [])
    .filter((p) => isReleasePr(p, repo) && time(p.merged_at) !== null)
    .sort((a, b) => time(a.merged_at) - time(b.merged_at) || a.number - b.number);
  for (const pr of oldestFirst) {
    const not = await notAnnounceDue({
      github, repo, pr, appId, tagPrefix,
    });
    if (!not) {
      const tag = `${tagPrefix}${RELEASE_HEAD.exec(pr.head.ref)[1]}`;
      return { due: true, pr, why: `${tag} was tagged by the hub App, its Release is published, and it is not announced` };
    }
  }
  return { due: false, why: 'no release the hub App tagged is still to announce' };
}

/**
 * Whether the Slack ask is due for an open release PR: what `shipyard ask` would not refuse or find nothing to do about, read from the
 * list's own PR and as few more calls as it takes, the cheapest first, so that a PR the ask would turn away is never started. A draft
 * (a release PR is a draft until its record says SHIP), a body with no record, a record that says HOLD, a record with no results of the
 * release run or one read for another commit than the head are not asked about. No call after those but the comments (the hub App's
 * note, which holds the ask back for good, or a claim with no thread, which holds it for an hour and then once more: lib/ask.js `askHold`,
 * lib/ask-command.js "The hub's claim"), then, unless the record
 * already says a person's approval is needed, the config (for nearly every PR, to learn whether the release branch says
 * `releaseApproval: none`) and, under none, the branch's rules (`needsNoApproval`, as the ask reads them), then the head's
 * check runs: a `shipyard/release` that passed there says an approval already counts, which is the ask's "nothing to ask". What the
 * ask still turns away after these (a prep file with no `report.ask`, an ask posted in another channel) it says, and ends green.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function askDue({
  github, repo, pr, appId, warn = () => {}, now = Date.now(),
}) {
  if (pr.draft === true) return { due: false, why: 'it is a draft: a release PR is asked about once its record says SHIP' };
  const record = readRecord(pr.body);
  if (!record) return { due: false, why: 'it has no control record yet' };
  if (record.recommendation !== 'SHIP') return { due: false, why: `its record says ${record.recommendation}` };
  if (!record.tested && !record.evidence) return { due: false, why: 'its record has no results from the release run yet' };
  const head = String((pr.head && pr.head.sha) || '');
  if (!head || !head.startsWith(record.head)) return { due: false, why: 'its record was read for another commit than its head' };
  const comments = await github.listIssueComments(repo, pr.number);
  const notes = comments.filter((c) => madeByApp(c, appId)).map((c) => ({ id: c.id, state: parseState(c.body) })).filter((n) => n.state);
  const hold = askHold(notes, now);
  if (hold.kind === 'asked') return { due: false, why: 'the hub App has asked about it' };
  if (hold.kind === 'claim') return { due: false, why: 'the hub App is asking about it: its claim is less than an hour old' };
  if (hold.kind === 'stuck') {
    warn(stuckMessage(repo, pr.number, hold.note.state));
    return { due: false, why: 'the hub App asked twice and neither ask has a Slack thread: a person looks in the channel' };
  }
  if (!record.needsApproval && await needsNoApproval({
    github, repo, pr, warn,
  })) return { due: false, why: 'its release branch says releaseApproval: none, and no person\'s approval is still needed' };
  const gate = (await github.listCheckRuns(repo, head)).filter(ownGate(appId)).sort(newestFirst)[0];
  if (gate && checkRunFinished(gate) && gate.conclusion === 'success') return { due: false, why: `${RELEASE_STATUS} passed at its head: an approval already counts` };
  return { due: true, why: hold.again ? 'its record says SHIP at its head, and the hub App\'s claim over an hour ago has no Slack thread: it is asked once more' : 'its record says SHIP at its head, and the hub App has not asked about it' };
}

// A run of the repo's own branches: both the repo it ran in and the repo its commit came from are the repo.
const runOfRepo = (r, repo) => [r.repository, r.head_repository].every((x) => Boolean(x) && String(x.full_name).toLowerCase() === repo.toLowerCase());

/**
 * Whether the branch step is due for a repo: the newest unfinished `workflow_dispatch` run of the fixed caller on its default branch
 * whose `branch-await / await` job has not finished and which holds a `release-branch` artifact (the header says why that is the ref
 * not yet placed). One read while no run is going; a workflow GitHub does not find (404) has no run waiting.
 * @returns {Promise<{due: boolean, why: string, run?: string}>}
 */
async function branchDue({ github, repo }) {
  let runs;
  try {
    runs = await github.listDispatchedRuns(repo, ROUTER_FILE);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return { due: false, why: `${repo} has no ${ROUTER_FILE} this token can read` };
    throw e;
  }
  const going = (runs || [])
    .filter((r) => r && r.status !== 'completed' && r.event === 'workflow_dispatch' && String(r.path || '').replace(/@.*$/, '') === ROUTER_PATH
      && runOfRepo(r, repo) && RUN_ID.test(String(r.id)))
    .sort((a, b) => Number(b.id) - Number(a.id));
  if (!going.length) return { due: false, why: `no run of ${ROUTER_FILE} is going` };
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new GitHubError(`${repo} could not be read`, 404);
  for (const run of going.filter((r) => r.head_branch === defaultBranch)) {
    const waiting = (await github.listRunJobs(repo, run.id)).find((j) => j && AWAIT_JOB.test(String(j.name)) && j.status !== 'completed');
    if (!waiting) continue;
    if (pickArtifact(await github.listRunArtifacts(repo, run.id), ARTIFACT).state !== 'picked') continue;
    return { due: true, why: `run ${run.id} on ${defaultBranch} waits for its release branch`, run: String(run.id) };
  }
  return { due: false, why: `no run of ${ROUTER_FILE} on ${defaultBranch} waits for its release branch` };
}

/**
 * Every step due in the area's repos, in the order of the repo names: `[{ repo, pr, step: 'gate' | 'tag' | 'announce' | 'ask', why }]`,
 * and `{ repo, step: 'branch', why }` (no PR) for a repo whose cut waits for its release branch. The announce step is looked for
 * only with `announce` and `appId` both given, and the ask only with `appId` and `askChannels` (the caller's channel map, from
 * `parseAskChannels`) both given, for a repo that has a channel there: one for each open release PR that `askDue` finds due. A repo whose `release_area` is not `area` is never read past the org's property
 * list. A repo that cannot be read is named in `failed` and the others are still read; the announce, ask and branch looks are each read
 * on their own, so a failure there (`step: 'announce'`, `'ask'` or `'branch'` in `failed`) leaves the repo's gate and tag found.
 * Writes nothing.
 */
async function dueSteps({
  github, org, area, appId = null, tagPrefix = 'v', now = Date.now(), property = PROPERTY, announce = false, askChannels = null, current = null, warn = () => {},
}) {
  const repos = (await github.listOrgPropertyValues(org))
    .filter((r) => r.properties[property] === area)
    .map((r) => r.repo)
    .sort();
  const due = [];
  const failed = [];
  for (const repo of repos) {
    // The repo's merged release PRs, as the tag look read them: the announce look reads the same list, and skips a repo whose
    // read failed (already a `failed` entry).
    let closed = null;
    let readable = null; // the repo's open PRs, once the gate and tag looks have read it whole
    try {
      const open = await github.listOpenPulls(repo);
      for (const pr of open.filter((p) => isReleasePr(p, repo)).sort((a, b) => a.number - b.number)) {
        const d = await gateDue({
          github, repo, pr, appId, current, warn,
        });
        if (d.due) due.push({ repo, pr: pr.number, step: 'gate', why: d.why });
      }
      closed = (await github.listRecentClosedPulls(repo)).filter((p) => isReleasePr(p, repo) && time(p.merged_at) !== null);
      const merged = closed
        .filter((p) => time(p.merged_at) >= now - RECENT_MERGE_MS)
        .sort((a, b) => time(b.merged_at) - time(a.merged_at))[0];
      if (merged) {
        const d = await tagDue({
          github, repo, pr: merged, open, tagPrefix,
        });
        if (d.due) due.push({ repo, pr: merged.number, step: 'tag', why: d.why });
      }
      readable = open;
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      failed.push({ repo, error: e.message });
    }
    if (announce && appId !== null && appId !== undefined && closed) {
      try {
        const d = await announceDue({
          github, repo, merged: closed.filter((p) => time(p.merged_at) >= now - ANNOUNCE_WINDOW_MS), appId, tagPrefix,
        });
        if (d.due) due.push({ repo, pr: d.pr.number, step: 'announce', why: d.why });
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        failed.push({ repo, step: 'announce', error: e.message });
      }
    }
    // The ask look reads the comments, the config and the check runs of an open release PR that has its record, which the gate and
    // tag looks never do, and it is read on its own: a failure of it leaves the repo's gate and tag found. Only for a repo that has a
    // channel in the caller's map, so a repo with none costs no call.
    if (askChannels && askChannels.length && appId !== null && appId !== undefined && readable && channelFor(askChannels, repo)) {
      try {
        for (const pr of readable.filter((p) => isReleasePr(p, repo)).sort((a, b) => a.number - b.number)) {
          const d = await askDue({
            github, repo, pr, appId, warn, now,
          });
          if (d.due) due.push({ repo, pr: pr.number, step: 'ask', why: d.why });
        }
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        failed.push({ repo, step: 'ask', error: e.message });
      }
    }
    try {
      const d = await branchDue({ github, repo });
      if (d.due) due.push({ repo, step: 'branch', why: d.why });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      failed.push({ repo, step: 'branch', error: e.message });
    }
  }
  return { repos, due, failed };
}

/**
 * Refuses a repo the central steps may not act on: its `release_area` property is not `area`, or the config on its `main` is not
 * `.github/shipyard.yml` with `kind: <kind>` (`kind` may be several, joined by commas: `plugin,mod`). Each check runs only when its value is given. Returns the repo's facts
 * (`{ defaultBranch, area }`, from lib/github.js `repoFacts`, with the `kind` its config says when the kind was checked too) when the area was checked, else null.
 * @throws {Refusal}
 */
async function checkHubRepo({
  github, repo, area, kind, warn = () => {},
}) {
  let facts = null;
  if (area !== undefined && area !== null) {
    facts = await github.repoFacts(repo);
    if (!facts) throw new Refusal(`${repo} is not a repo this token can read`);
    if (facts.area !== area) {
      throw new Refusal(`${repo}'s release_area is ${facts.area === null ? 'not set' : show(facts.area, 60)}, not ${show(area, 60)}: the central steps act only on the repos of their area`);
    }
  }
  if (kind !== undefined && kind !== null) {
    let loaded;
    try {
      loaded = await loadReaderConfig({ github, repo, ref: RELEASE_BASE }, { warn });
    } catch (e) {
      if (e instanceof GitHubError) throw e;
      throw new Refusal(`the config on ${RELEASE_BASE} of ${repo} cannot be read (${String(e.message).slice(0, 200)}), so its kind is not known`);
    }
    const found = loaded.file === YAML_FILE && loaded.config && typeof loaded.config.kind === 'string' ? loaded.config.kind : null;
    const kinds = String(kind).split(',');
    if (found === null || !kinds.includes(found)) {
      throw new Refusal(`${RELEASE_BASE} of ${repo} ${found === null ? `has no ${YAML_FILE} that names a kind` : `says kind: ${show(found, 40)}`}, not kind: ${kinds.join(' or ')}: the central steps act only on ${kinds.length > 1 ? 'those kinds' : 'that kind'}`);
    }
    // The kind the repo turned out to be, for a step that differs by kind (a mod has no changelog page).
    // The hub a mod is listed on rides with it (`hub-announce --output refresh`).
    const hub = found === 'mod' && typeof loaded.config.hub === 'string' ? loaded.config.hub : null;
    if (facts) facts = { ...facts, kind: found, hub };
  }
  return facts;
}

module.exports = {
  dueSteps, gateDue, tagDue, branchDue, announceDue, askDue, hubBotOf, announcedMarker, heldMarker, checkHubRepo, isReleasePr,
  RECENT_MERGE_MS, ANNOUNCE_WINDOW_MS, RELEASE_BASE, AWAIT_JOB,
};
