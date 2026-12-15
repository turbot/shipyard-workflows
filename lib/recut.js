'use strict';

// The new cut of a release PR cut two or more minor versions back (#828, #1025). Such a release is not read, so no new prep can be
// applied to it: its PR is closed and the repo's start files a prep job for the work branch in its place. `/prepare-again`
// (lib/prepare-again-command.js) does it for a request, and the hourly start (lib/schedule-recut.js) for a PR nobody asked about.
// This file is the steps both run:
//
//   - `readOldCut`: the verified read of a release PR's cutter, in three answers that are never null;
//   - `recutPlan`: what the new cut does, worked out before anything is written; a Refusal names why none can start;
//   - `recutWouldStart`: whether the start would file its job, decided with nothing written (a dry run), so a caller can check before
//     it touches the PR;
//   - `recut`: closes the PR, closes the PR's own stale prep jobs, starts the work branch, and opens the PR again when no job was filed.
//
// What differs between callers (the words on the stale jobs, the comment after a start and after one that did not start, and whether
// one is posted at all) is passed in. The `::error` line and the exit code are the caller's.

const { GitHubError } = require('./github');
const {
  ReleaseError, Refusal, lineOf, isBranchName, git,
} = require('./release-git');
const {
  readReleaseInputs, commitsFromGitHub, trailerValues, OldCutRefusal, ReleaseDataRefusal,
} = require('./release-data');
const { tagOf } = require('./record');
const { profileOf } = require('./light');
const { RELEASE } = require('./fleet-labels');
const { parseJob } = require('./prep-job');
const { CheckError } = require('./changelog-line');
const { notShippedOf } = require('./changelog-line-command');
const { startOf } = require('./start-config');
const { YAML_FILE } = require('./repo-config');
const { runStart, closeJob } = require('./start');
const { BOT_LOGIN, shown } = require('./prepare-again');

// An issue the repo's own Actions filed: the only prep job a PR's `/prepare-again` request is trusted to have made.
const byActions = (issue) => Boolean(issue && issue.user && issue.user.login === BOT_LOGIN);

// The commit to read the repo's settings at: the tip of its default branch, as the start reads them, else the checkout's HEAD.
function settingsRev(dir, branch) {
  if (branch) {
    for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
      if (git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true })) return ref;
    }
  }
  return 'HEAD';
}

/**
 * The verified read of a release PR's release data: the one read `/prepare-again` makes. It answers one of three, never null:
 * `{ kind: 'old', by, current, cut }` for a release cut two or more minor versions back, `{ kind: 'read', inputs }` for one this
 * Shipyard reads (`inputs` is what `readReleaseInputs` returned), and `{ kind: 'unverified', reason }` for release data that does
 * not verify against its cut commit (no cut commit, or a body that does not match it). Any other refusal or error is thrown.
 * @param {{github: object, repo: string, pull: object, current: string|null}} opts  `pull` is the PR as GitHub gives it
 */
async function readOldCut({
  github, repo, pull, current,
}) {
  const tag = tagOf(pull.body);
  try {
    const inputs = await readReleaseInputs({
      body: pull.body, tag, headSha: pull.head && pull.head.sha, getCommit: commitsFromGitHub(github, repo), prNumber: pull.number, readFolderFile: async () => null, current,
    });
    return { kind: 'read', inputs };
  } catch (e) {
    if (e instanceof OldCutRefusal) return { kind: 'old', by: e.by, current: e.current, cut: e.cut };
    if (e instanceof ReleaseDataRefusal) return { kind: 'unverified', reason: e.message };
    throw e;
  }
}

// What a new cut of a release cut two or more minor versions back does, worked out before anything is written: the repo's start
// settings, the work branch the new cut starts from, and this PR's earlier prep jobs, which no cut that far back can take. A
// Refusal names why a new cut cannot be started, and leaves the PR as it is.
async function recutPlan({
  github, repo, number, old, tag, dir,
}) {
  const cutMessage = old.cut.message;
  if (trailerValues(cutMessage, 'Release-Patch').length) throw new Refusal(`${tag} is a patch: its report is the fixes it picks, and a patch is not prepared again`);
  if (trailerValues(cutMessage, 'Release-Reship').length) throw new Refusal(`${tag} is a re-ship, which ships the report that merged, and is not prepared again`);
  const defaultBranch = await github.defaultBranch(repo);
  let loaded;
  try {
    loaded = await startOf({
      dir, rev: settingsRev(dir, defaultBranch), repo, area: () => github.releaseArea(repo), defaultBranch: async () => defaultBranch, warn: () => {},
    });
  } catch (e) {
    if (e instanceof GitHubError || !(e instanceof ReleaseError || e instanceof CheckError)) throw e;
    throw new Refusal(`${tag} was cut by Shipyard ${old.by}, and a new cut cannot start: the repo's start settings could not be read: ${e.message}`);
  }
  const { start, config, file } = loaded;
  if (!start) throw new Refusal(`${tag} was cut by Shipyard ${old.by}, and a new cut cannot start: the repo has no start setting`);
  if (profileOf(config) === 'light') throw new Refusal(`${tag} was cut by Shipyard ${old.by}, and this repo cuts a light release at once, with no prep job: cut the release again`);
  const froms = trailerValues(cutMessage, 'Release-From');
  let branch = froms.length === 1 && isBranchName(froms[0]) && lineOf(froms[0]) === null ? froms[0] : null;
  // A cut that names no work branch (an old one) starts the repo's only branch.
  if (!branch && !froms.length && start.branches.length === 1) branch = start.branches[0].name;
  if (!branch) throw new Refusal(`the cut commit of ${tag} names no single work branch (Release-From) that the repo starts: cut the release again`);
  if (!start.branches.some((b) => b.name === branch)) throw new Refusal(`${tag} was cut from ${shown(branch, 60)}, which the repo no longer starts a release from: cut the release again`);
  // Its earlier prep jobs, filed by the repo's Actions for this PR: a new cut is skipped while one stays open for the branch.
  const stale = (await github.listOpenIssuesByLabel(repo, RELEASE))
    .filter(byActions).map((i) => ({ number: i.number, job: parseJob(i.body) }))
    .filter((j) => j.job && j.job.prepareAgain && j.job.prepareAgain.pr === number).map((j) => j.number);
  return {
    old, tag, branch, start, config, file, notShipped: notShippedOf(config, file || YAML_FILE), stale,
  };
}

// The arguments `runStart` takes for a plan's branch: the same for the check and for the real start, so they decide alike.
const startArgs = ({
  dir, repo, github, jobsGithub, plan, number, dryRun,
}) => ({
  dir, repo, github, jobsGithub, jobsRepo: repo, start: plan.start, notShipped: plan.notShipped, config: plan.config, configFile: plan.file, select: { branch: plan.branch }, exceptPull: number, dryRun,
});

/**
 * Whether the start would file its prep job for this plan, decided with nothing written. The real `recut` closes the PR and this PR's
 * own stale `/prepare-again` jobs before it starts, so this check leaves the PR (`exceptPull`) and those jobs (`plan.stale`) out as
 * well: it says what the start will see once they are closed. Any other open prep job for the branch still makes it say no.
 * @returns {Promise<{start: true}|{start: false, result: object|undefined}>}
 */
async function recutWouldStart({
  plan, github, repo, dir, number,
}) {
  const stale = new Set(plan.stale);
  const jobsGithub = Object.create(github);
  jobsGithub.listOpenIssuesByLabel = async (r, label) => (await github.listOpenIssuesByLabel(r, label)).filter((i) => !stale.has(i.number));
  const [result] = await runStart(startArgs({
    dir, repo, github, jobsGithub, plan, number, dryRun: true,
  }));
  return result && result.outcome === 'would-start' ? { start: true } : { start: false, result };
}

/**
 * The new cut: the PR is closed first, since the start never stacks on an open release PR; when the start files no job, the PR is
 * opened again, so a cut that cannot start leaves the PR as it was.
 * @param {object} opts
 * @param {string} opts.staleWords      what the PR's stale prep jobs are closed with
 * @param {function|null} [opts.startedReply] `({ job, closed }) => comment text`, posted on the PR after a start; none posts nothing
 * @param {function|null} [opts.failedReply]  `({ why, closed }) => comment text`, posted on the PR after a start that filed no job
 * @param {function} [opts.onStarted]   called with `{ job, closed }` once the job is filed, before the comment
 * @param {function} [opts.onStayed]    called with `{ why, code, closed }` once the PR is open again, before the comment
 * @returns {Promise<{outcome: 'started', job: number, closed: number[]}|{outcome: 'stayed', reason: string, code: string|undefined, closed: number[]}>}
 */
async function recut({
  github, repo, number, plan, dir, staleWords, startedReply = null, failedReply = null, onStarted = () => {}, onStayed = () => {},
}) {
  const reopen = async (why) => {
    try {
      await github.setPullState(repo, number, 'open');
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new GitHubError(`#${number} may be closed: the new cut did not start (${why}), and the PR could not be opened again: ${e.message}. Open it again by hand if it is closed`, e.status);
    }
  };
  const closed = [];
  let result;
  try {
    // Inside the try: a close GitHub applied but answered with an error is opened again too (opening an open PR changes nothing).
    await github.setPullState(repo, number, 'closed');
    for (const n of plan.stale) {
      await closeJob(github, repo, n, staleWords);
      closed.push(n);
    }
    // `exceptPull`: the PR just closed is never counted as an open release PR, whatever a memoised list of the repo's PRs still shows.
    [result] = await runStart(startArgs({
      dir, repo, github, jobsGithub: github, plan, number, dryRun: false,
    }));
  } catch (e) {
    await reopen(e.message);
    throw e;
  }
  if (!result || result.outcome !== 'started') {
    const why = result ? `${result.branch} ${result.outcome}: ${result.reason}` : 'no branch was decided';
    await reopen(why);
    await onStayed({ why, code: result && result.code, closed });
    if (failedReply) {
      try {
        await github.createIssueComment(repo, number, failedReply({ why, closed }));
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        throw new GitHubError(`the new cut did not start (${why}), #${number} is open again, and the reply saying so could not be posted: ${e.message}`, e.status);
      }
    }
    return {
      outcome: 'stayed', reason: why, code: result && result.code, closed,
    };
  }
  await onStarted({ job: result.job, closed });
  if (startedReply) {
    try {
      await github.createIssueComment(repo, number, startedReply({ job: result.job, closed }));
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new GitHubError(`prep job #${result.job} is filed for a new cut and #${number} is closed, but the comment on #${number} could not be posted: ${e.message}`, e.status);
    }
  }
  return { outcome: 'started', job: result.job, closed };
}

module.exports = {
  settingsRev, readOldCut, recutPlan, recutWouldStart, recut, byActions,
};
