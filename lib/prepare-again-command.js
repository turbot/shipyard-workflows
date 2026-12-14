'use strict';

// `shipyard prepare-again --pr <n> --comment <id> [--approvers <org>/<team>] [--automation-logins <a,b>] [--note <text>]
// [--dir <checkout>]`: the router's `prepare-again` job (workflows/prepare-again.yml), the run a `/prepare-again` comment on an
// open release PR starts (lib/prepare-again.js). It reads the comment and the PR again from GitHub, checks the request, files
// one prep job for the release in this repo (labelled with the fleet's release label, trigger `prepare again`, the PR and the comment in its
// marker) and replies on the PR with the request marker the cut and the record read. In order:
//
//   - a request this PR's replies already accepted (a marker naming this comment, by `github-actions[bot]`) is said so, and
//     nothing is written: a run again of the job files no second job and posts no second reply;
//   - the comment must be on this PR, by a person, and still the command; the PR must be a release PR of this repo: its head a
//     `release/` branch of this repo, its base `main` or `main-<x.y>`, its body carrying `<!-- shipyard:release-pr <tag> -->`.
//     GitHub backs a request only when both hold, and nothing a dispatch says is read before: a request GitHub does not back
//     (no such comment, one on another PR, by a bot or no longer the command, or a PR that is not such a release PR) is logged,
//     exits 1 and posts no reply and files no job, so a dispatch naming any PR cannot make this run comment on it;
//   - the comment must be unedited, and the PR open;
//   - the comment's author must be an area approver (lib/approver-team.js, the check `/level` uses: `--approvers`), read with
//     `APPROVERS_TOKEN`, the token the workflow makes from the area's release App for the org with organization Members: read
//     alone, as a prerelease reads it. Never the job's own token, which cannot see a team: GitHub answers 404 to it, which
//     would read as "not in the team". With no `APPROVERS_TOKEN` the team is not read and the run cannot go on (exit 2);
//   - `--note`, set by the route job when the router does not run both the cut and the record for the repo, or the repo is an npm
//     package (its digest covers the changelog, which a new prep changes), or has no candidate build, refuses it;
//   - the release data must verify against the cut commit, and be one that can be prepared again: in the body (not a release
//     cut before the data moved there), not light, not a patch or a re-ship, and with a release run on the page;
//   - no other accepted request may be pending: one whose prep job is still open and which no commit of the PR has applied.
//
// A release cut two or more minor versions before this Shipyard (lib/shipyard-version.js) is the one case where the data is not read, so
// no new prep can be applied to it: the request starts a new cut of the repo in its place, with no other step by a person. The PR is
// closed, the repo's start files its prep job for the work branch (lib/start.js, as a start by hand), and the PR gets one comment that
// names both Shipyard versions and links the job. The new cut takes the next free number. The request is checked as above (a person,
// an area approver, an open release PR whose data verifies, not a light release, a patch or a re-ship); a start that does not file
// its job opens the PR again and replies with why.
//
// Every other refusal is one reply on the PR naming the reason, and nothing else is written. Nothing of the comment's text reaches a
// shell, the job's body or the prep run: the job is made from the release data the cut pinned.
//
// Exit 0 when the job is filed and the reply posted (or the request was accepted before), 1 when refused (the reply says why, bar a
// request GitHub does not back, whose reason is in the log only),
// 2 when it could not run: a bad option, GitHub could not be read, or a reply that could not be posted.

const path = require('node:path');
const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const {
  ReleaseError, Refusal, lineOf, isBranchName,
} = require('./release-git');
const { parseOptions } = require('./release-args');
const { commitsFromGitHub, trailerValues } = require('./release-data');
const { tagOf, releaseRunOf } = require('./record');
const { isLight } = require('./light');
const { isBot, isReleaseHead } = require('./tag');
const { approverCheck } = require('./approver-team');
const {
  jobTitle, jobBody, parseJob,
} = require('./prep-job');
const { RELEASE } = require('./fleet-labels');
const { cutPin } = require('./pin');
const { loadRepoConfigAt, YAML_FILE } = require('./repo-config');
const {
  readOldCut, recutPlan, recut, byActions,
} = require('./recut');
const { currentOf } = require('./shipyard-version');
const {
  isPrepareAgainComment, parseRequestMarkers, appliedRequests, acceptedReply, recutReply, recutFailedReply, refusedReply, shown,
} = require('./prepare-again');

const USAGE = 'usage: shipyard prepare-again --pr <number> --comment <id> [--approvers <org>/<team>] [--automation-logins <a,b>] [--note <text>] [--dir <checkout>]';
const FLAGS = {
  '--pr': 'pr',
  '--comment': 'comment',
  '--approvers': 'approvers',
  '--automation-logins': 'automationLogins',
  '--note': 'note',
  '--dir': 'dir',
};
// A refusal of a request GitHub does not back: the reason goes in the log, and nothing is posted on the PR.
class Unbacked extends Refusal {}
const HOW = 'docs/how-we-release.md, "After the release PR opens"';
const TEAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
const wholeNumber = (value, flag) => {
  const text = String(value ?? '');
  if (!/^[1-9][0-9]{0,15}$/.test(text)) throw new ReleaseError(`${flag} must be a positive whole number, not ${JSON.stringify(shown(text, 30))}`);
  return Number(text);
};
const sameRepo = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const isCommentOn = (comment, repo, number) => String(comment.issue_url || '').toLowerCase().endsWith(`/repos/${repo.toLowerCase()}/issues/${number}`);

// The team reader when no APPROVERS_TOKEN is set: a request that reaches the approver check cannot be checked, and the run says
// why instead of refusing an approver. Requests refused before that check are still answered.
const noTeamReader = (team) => ({
  teamMembership: async () => {
    throw new ReleaseError(`no APPROVERS_TOKEN: set it to a token that can read ${team || "the area's approver team"}, which the prepare-again workflow makes from the release App (organization Members: read) in the release environment (${HOW}). Nothing was filed`);
  },
});

// A request on a release cut two or more minor versions back: the new cut is started (lib/recut.js), and the old PR is closed with the
// comment that links it. When the start files no job, the PR is opened again and the reply says why.
async function recutFor({
  github, repo, number, commentId, decided, dir, current, say, out, err,
}) {
  const { recut: plan, marker } = decided;
  const done = await recut({
    github,
    repo,
    number,
    plan,
    dir,
    staleWords: `Closed by the /prepare-again request on #${number} (comment ${commentId}): ${plan.tag} was cut by Shipyard ${plan.old.by}, so no new prep can be applied to it, and a new cut starts instead.`,
    startedReply: ({ job }) => recutReply({
      ...marker, job, cutBy: plan.old.by, current: String(current),
    }),
    failedReply: ({ why, closed }) => recutFailedReply(why, closed),
    onStarted: ({ job }) => say(`Prepare again: ${plan.tag} was cut by Shipyard ${plan.old.by}, and this is Shipyard ${current}: filed prep job #${job} for a new cut of ${plan.branch}, and closed #${number}.`),
    onStayed: ({ why }) => {
      out.write(`::error title=Prepare again::${escapeData(why)}\n`);
      err.write(`shipyard prepare-again: the new cut did not start: ${why}\n`);
    },
  });
  if (done.outcome === 'stayed') return 1;
  say(`Prepare again: replied on #${number}.`);
  return 0;
}

// The checks, in order: a Refusal names what is wrong. Returns what to do: `{ before }` for a request already accepted, `{ recut, marker }`
// for a release cut two or more minor versions back (a new cut starts in its place), else
// `{ job, marker }`, the job to file and the reply's marker fields.
async function decide({
  github, orgGithub, repo, number, commentId, opts, dir, current, publishedRemote,
}) {
  // Read first: a request already accepted is answered once, whatever has changed since (the cut may have applied it).
  let comments;
  try {
    comments = await github.listIssueComments(repo, number);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) throw new Unbacked(`#${number} is not a pull request of ${repo}`);
    throw e;
  }
  const markers = parseRequestMarkers(comments);
  const before = markers.find((m) => m.request === commentId);
  if (before) return { before };

  const comment = await github.getIssueComment(repo, commentId);
  if (!comment) throw new Unbacked(`comment ${commentId} is not there any more: it was deleted`);
  if (!isCommentOn(comment, repo, number)) throw new Unbacked(`comment ${commentId} is not a comment on #${number}`);
  if (isBot(comment.user)) throw new Unbacked(`comment ${commentId} is from ${shown(comment.user && comment.user.login, 40)}, a bot: only a person can ask for a new prep`);
  if (!isPrepareAgainComment(comment.body)) throw new Unbacked(`comment ${commentId} is no longer /prepare-again`);

  let pull;
  try {
    pull = await github.getPull(repo, number);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) throw new Unbacked(`#${number} is not a pull request of ${repo}`);
    throw e;
  }
  const head = pull.head || {};
  const headRepo = head.repo && head.repo.full_name;
  if (!isReleaseHead(head.ref) || !sameRepo(headRepo, repo)) throw new Unbacked(`#${number} is not a release PR: its head is not a release/ branch of ${repo}`);
  if (!pull.base || lineOf(pull.base.ref) === null) throw new Unbacked(`#${number} is not a release PR: it goes into ${shown(pull.base && pull.base.ref, 40)}, not main or main-<x.y>`);
  const tag = tagOf(pull.body);
  if (!tag || !TAG.test(tag) || tag.includes('..')) throw new Unbacked(`#${number} is not a release PR: its body has no <!-- shipyard:release-pr <tag> --> marker`);
  // From here the request is backed: a refusal replies.
  if (comment.created_at && comment.updated_at && comment.updated_at !== comment.created_at) {
    throw new Refusal(`comment ${commentId} was edited after it was written: write /prepare-again again in a new comment`);
  }
  if (pull.merged_at) throw new Refusal(`#${number} is merged: only an open release PR can be prepared again`);
  if (pull.state !== 'open') throw new Refusal(`#${number} is closed: only an open release PR can be prepared again`);
  if (typeof head.sha !== 'string' || !/^[0-9a-f]{40}$/.test(head.sha)) throw new ReleaseError(`GitHub gave #${number} no head commit`);

  const who = await approverCheck({
    orgGithub, team: opts.approvers || null, user: comment.user, fleetLogins: list(opts.automationLogins),
  });
  if (!who.accepted) throw new Refusal(`/prepare-again ${who.why}. Only an area approver can ask for a new prep, as for /level`);

  // The route job's note is about applying a new prep to this PR, which a release cut two or more minors back never gets: it is read after.
  let read;
  try {
    read = await readOldCut({
      github, repo, pull, current,
    });
  } catch (e) {
    if (e instanceof GitHubError && e.status !== 404) throw e;
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    throw new Refusal(`the release data of #${number} does not verify: ${e.message}`);
  }
  if (read.kind === 'old') {
    const plan = await recutPlan({
      github, repo, number, old: read, tag, dir,
    });
    return {
      recut: plan,
      marker: {
        request: commentId, by: comment.user.login, head: head.sha, tag,
      },
    };
  }
  if (read.kind === 'unverified') throw new Refusal(`the release data of #${number} does not verify: ${read.reason}`);
  const { inputs } = read;
  if (opts.note) throw new Refusal(opts.note);
  if (inputs.source === 'folder') throw new Refusal(`${tag} was cut before the release data moved into the PR's body, so it cannot be prepared again: cut the release again`);
  const { facts } = inputs;
  if (!facts || !facts.repo || !sameRepo(facts.repo.name, repo) || !facts.range) throw new Refusal(`the release data of #${number} is not for ${repo}`);
  if (inputs.profile === 'light' || isLight(facts)) throw new Refusal(`${tag} is a light release, which has no prep to make again`);
  const cutMessage = inputs.cut.message;
  if (trailerValues(cutMessage, 'Release-Patch').length) throw new Refusal(`${tag} is a patch: its report is the fixes it picks, and a patch is not prepared again`);
  if (trailerValues(cutMessage, 'Release-Reship').length) throw new Refusal(`${tag} is a re-ship, which ships the report that merged, and is not prepared again`);
  if (!releaseRunOf(pull.body)) throw new Refusal(`#${number}'s page names no release run yet, so there are no results to record the new report with: wait for the record, then ask again`);

  // A request already accepted is pending while its job is open and no commit of the PR has applied it: one a reply names, or one
  // whose job the repo's Actions filed for this PR and whose reply was lost.
  const openJobs = (await github.listOpenIssuesByLabel(repo, RELEASE)).map((i) => ({ issue: i, job: byActions(i) ? parseJob(i.body) : null }));
  const open = new Set(openJobs.map((j) => j.issue.number));
  const waiting = [
    ...markers.filter((m) => m.request !== commentId && open.has(m.job)).map((m) => ({ job: m.job, request: m.request })),
    ...openJobs.filter((j) => j.job && j.job.prepareAgain && j.job.prepareAgain.pr === number && j.job.prepareAgain.request !== commentId)
      .map((j) => ({ job: j.issue.number, request: j.job.prepareAgain.request })),
  ];
  if (waiting.length) {
    const applied = await appliedRequests({ headSha: head.sha, tag, getCommit: commitsFromGitHub(github, repo) });
    const pending = waiting.find((m) => !applied.has(m.request));
    if (pending) throw new Refusal(`a request is already pending: prep job #${pending.job}, for comment ${pending.request}, is still open. Wait for its report, or close that job and ask again`);
  }
  // The job this request filed before, when its reply was lost: reused, never filed twice.
  const found = openJobs.find((j) => j.job && j.job.prepareAgain && j.job.prepareAgain.pr === number && j.job.prepareAgain.request === commentId);

  const froms = trailerValues(cutMessage, 'Release-From');
  const branch = froms.length === 1 && isBranchName(froms[0]) && lineOf(froms[0]) === null ? froms[0] : null;
  if (!branch) throw new Refusal(`the cut commit of ${tag} names no work branch (Release-From), so a prep job has no branch to name: cut the release again`);
  const commit = facts.range.to;
  const tagPrefix = typeof facts.tagPrefix === 'string' ? facts.tagPrefix : 'v';
  const firstRelease = facts.firstRelease && typeof facts.firstRelease.version === 'string' ? facts.firstRelease.version : null;
  const shipped = [
    ...(facts.prs || []).filter((p) => p && !p.shipsNothing && Number.isSafeInteger(p.number)).map((p) => ({ pr: p.number })),
    ...(facts.unattributed || []).filter((u) => u && /^[0-9a-f]{40}$/.test(String(u.sha))).map((u) => ({ sha: u.sha })),
  ];
  let pin;
  try {
    pin = cutPin(dir, commit, publishedRemote ? { remote: publishedRemote } : {});
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    pin = { why: `the checkout could not be read at ${String(commit).slice(0, 7)}: ${e.message}` };
  }
  let kind = null;
  try {
    const loaded = loadRepoConfigAt({ dir, rev: commit }, { warn: () => {} });
    if (loaded.file === YAML_FILE && typeof loaded.config.kind === 'string') kind = loaded.config.kind;
  } catch {
    // the kind only adds the API tool's note for a Go library; a job without it is still right for every other kind
  }
  const fields = {
    repo, branch, commit, trigger: 'prepare again', from: facts.range.from, tagPrefix, approvers: [`@${opts.approvers}`], firstRelease,
  };
  const body = jobBody({
    ...fields, shipped, bumps: [], pin, kind, prepareAgain: { pr: number, request: commentId },
  });
  if (!parseJob(body)) throw new ReleaseError(`the prep job made for ${tag} does not read back: its range or branch is not one a job can name`);
  return {
    job: { title: jobTitle({ repo, branch, commit }), body },
    filed: found ? found.issue.number : null,
    marker: {
      request: commentId, by: comment.user.login, head: head.sha, tag,
    },
  };
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, { dir: '.' });
    if (opts.help) {
      out.write(`${USAGE}\n\nChecks a /prepare-again comment on an open release PR, files one prep job for the release in this repo and replies on the PR. A refusal replies with its reason and files nothing, bar a request GitHub does not back (no such /prepare-again comment on that PR, or a PR that is not a release PR), which is logged only. See ${HOW}.\n`);
      return 0;
    }
    const number = wholeNumber(opts.pr, '--pr');
    const commentId = wholeNumber(opts.comment, '--comment');
    if (opts.approvers !== undefined && opts.approvers !== '' && !TEAM.test(opts.approvers)) throw new ReleaseError(`--approvers must be the approver team, as <org>/<team>, not ${JSON.stringify(shown(opts.approvers, 60))}`);
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('no repo: set GITHUB_REPOSITORY');
    const apiUrl = env.GITHUB_API_URL;
    const github = io.github || createClient({ token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl, sleep: io.sleep });
    // Team membership needs a token that can read the org: the one the workflow makes from the release App (APPROVERS_TOKEN).
    // The job's own token cannot, and GitHub's 404 to it would refuse every approver, so it is never used in its place.
    const orgGithub = io.orgGithub || (env.APPROVERS_TOKEN ? createClient({ token: env.APPROVERS_TOKEN, apiUrl, sleep: io.sleep }) : noTeamReader(opts.approvers));

    let decided;
    try {
      decided = await decide({
        github, orgGithub, repo, number, commentId, opts, dir: path.resolve(opts.dir), current: currentOf(io), publishedRemote: io.publishedRemote,
      });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      out.write(`::error title=Prepare again::${escapeData(e.message)}\n`);
      err.write(`shipyard prepare-again: refused: ${e.message}\n`);
      if (e instanceof Unbacked) {
        err.write(`shipyard prepare-again: GitHub does not back this request, so nothing is posted on #${number} and nothing is filed\n`);
        return 1;
      }
      try {
        await github.createIssueComment(repo, number, refusedReply(e.message));
      } catch (posting) {
        if (!(posting instanceof GitHubError)) throw posting;
        throw new GitHubError(`the request is refused, and the reply saying so could not be posted on #${number}: ${posting.message}`, posting.status);
      }
      return 1;
    }

    if (decided.recut) {
      return await recutFor({
        github, repo, number, commentId, decided, dir: path.resolve(opts.dir), current: currentOf(io), say, out, err,
      });
    }
    if (decided.before) {
      say(`Prepare again: comment ${commentId} on #${number} was accepted before (prep job #${decided.before.job}): nothing is filed or posted again.`);
      return 0;
    }
    const found = decided.filed;
    const job = found ? { number: found } : await github.createIssue(repo, { ...decided.job, labels: [RELEASE] });
    say(found
      ? `Prepare again: prep job #${job.number} for comment ${commentId} was filed before, and its reply was not posted: posting it now.`
      : `Prepare again: filed prep job #${job.number}, ${decided.job.title}, for comment ${commentId} on #${number}.`);
    try {
      await github.createIssueComment(repo, number, acceptedReply({ ...decided.marker, job: job.number }));
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new GitHubError(`prep job #${job.number} is filed, but the reply on #${number} could not be posted: ${e.message}. Run the job again: it posts the reply and files no second job`, e.status);
    }
    say(`Prepare again: replied on #${number}. The cut applies the new prep to it when the job's prep run is done.`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    out.write(`::error title=Prepare again::${escapeData(e.message)}\n`);
    err.write(`shipyard prepare-again: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|must|takes no))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
