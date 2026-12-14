'use strict';

// The release start: for each branch a trigger selects, decide whether a release should start
// and, when it should, file the prep job in this repo.
//
// A branch starts only when a shipped change is waiting since its newest release tag: a path
// that is not Shipyard's own, not under `.claude/` and not on the repo's `notShipped`, and not dependency bumps alone
// (a PR by Dependabot or Renovate, a "Bump x from a to b" title, or the fleet's own dependencies chore PR; unless a bump fixes a
// known advisory or is of one of our own products). An open release PR of the repo is never stacked on: the start skips the branch
// and says so in its output, and writes nothing to that PR. `release:now` starts at once, after
// the repo's full check has passed on the PR's merge commit where the repo names one. Any other
// start, where the repo names a `greenCheck`, files its job at the newest commit that check passed
// on, not the tip.
//
// The PR and the checkout are data. Nothing a PR's text says is run; its body decides one
// thing only, whether a dependency bump names an advisory.

const { GitHubError } = require('./github');
const { checkRunFinished } = require('./check-run');
const { prShipsNothing } = require('./changelog-line-command');
const { createMatcher } = require('./not-shipped');
const { isDependencyOnly, isFleetDependencyChore } = require('./facts');
const { ownPrefixesOf, ownDependenciesBumped } = require('./own-dependencies');
const {
  ReleaseError, Refusal, git, parseTag, compareParts, resolveCommit, isAncestor, rangeCommits, prNumberOf,
} = require('./release-git');
const {
  jobTitle, jobBody, parseJob, reshipTitle, reshipJobBody,
} = require('./prep-job');
const { RELEASE } = require('./fleet-labels');
const { waitingRelease, failedRunFromChecks, pickedOrigins } = require('./reship');
const { cutPin } = require('./pin');
const { rangeStart } = require('./first-release');
const { cutCanPush } = require('./pushable');
const { profileOf } = require('./light');
const { SCHEDULED: SCHEDULED_CADENCES } = require('./cadence');
const { YAML_FILE } = require('./repo-config');

const NOW_LABEL = 'release:now';

// A bump fixes a known advisory when its PR says so: the `security` label, Dependabot's own
// note that the update includes security fixes, or an advisory id in the title.
const ADVISORY_LABELS = new Set(['security']);
const ADVISORY_NOTE = /\b(?:this update includes security fixes|vulnerabilit(?:y|ies) fixed)\b/i;
const ADVISORY_ID = /\b(?:GHSA(?:-[2-9cfghjmpqrvwx]{4}){3}|CVE-\d{4}-\d{4,})\b/i;

function fixesAdvisory(pr) {
  const labels = Array.isArray(pr.labels) ? pr.labels.map((l) => String(l && l.name)) : [];
  return labels.some((l) => ADVISORY_LABELS.has(l.toLowerCase()))
    || ADVISORY_NOTE.test(String(pr.body || ''))
    || ADVISORY_ID.test(String(pr.title || ''));
}

// The files one commit changes against its first parent, a rename counting both paths.
function commitFiles(dir, sha) {
  return git(dir, ['diff', '--name-only', '--no-renames', '-z', `${sha}^1`, sha]).split('\0').filter(Boolean);
}

/**
 * What the range holds that ships. `shipped` lists each PR (or commit with no PR) that does,
 * `bumps` the dependency bumps that do not count alone (a bump counts when it fixes an advisory or is of one of the
 * repo's own products, `ownDependencies` in `config` or `github.com/<owner>/` and `@<owner>/`), `ignored` how many ship nothing.
 */
async function assessRange({
  dir, repo, github, notShipped, from, to, config = {},
}) {
  const matches = createMatcher(notShipped);
  const own = ownPrefixesOf(repo, config);
  const shipped = [];
  const bumps = [];
  let ignored = 0;
  // A commit the newest release shipped as a pick (a patch's or a re-ship's fix) is back in the range after the merge-back:
  // it shipped, and starts nothing.
  const picked = pickedOrigins(dir, from);
  for (const c of rangeCommits(dir, from, to)) {
    if (picked.has(c.sha)) {
      ignored += 1;
      continue;
    }
    const n = prNumberOf(c.subject);
    if (n !== null) {
      let pr = null;
      try {
        pr = await github.getPull(repo, n);
      } catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      }
      if (pr && pr.merged_at) {
        if ((await prShipsNothing(github, repo, n, notShipped)).shipsNothing) ignored += 1;
        else if (!isDependencyOnly(pr) && !(await isFleetDependencyChore(github, repo, pr))) shipped.push({ pr: n, sha: c.sha, why: 'a change that ships' });
        else if (fixesAdvisory(pr)) shipped.push({ pr: n, sha: c.sha, why: 'a bump that fixes a known advisory' });
        else {
          // A library of ours is how a fix reaches this product: its bump ships, whoever opened it.
          const ours = ownDependenciesBumped(dir, c.sha, own);
          if (ours.length) shipped.push({ pr: n, sha: c.sha, why: `a bump of our own ${ours.length === 1 ? 'dependency' : 'dependencies'} ${ours.join(', ')}` });
          else bumps.push(n);
        }
        continue;
      }
    } else if (c.parents > 1) {
      continue; // a merge with no PR (a back-merge) holds no change of its own
    }
    // A commit with no merged PR: judged by its own files.
    const files = commitFiles(dir, c.sha);
    if (files.length && !files.every(matches)) shipped.push({ pr: null, sha: c.sha, why: 'a commit with no pull request' });
    else ignored += 1;
  }
  return { shipped, bumps: bumps.sort((a, b) => a - b), ignored };
}

// The state of the repo's full check on a commit: its check runs and commit statuses of that
// name. `pass` only when every one that reported succeeded; `waiting` while one is still going or
// none has reported yet; `fail` otherwise.
async function checkState(github, repo, sha, name) {
  const runs = (await github.listCheckRuns(repo, sha)).filter((r) => r && r.name === name);
  const statuses = (await github.listCommitStatuses(repo, sha)).filter((s) => s && s.context === name);
  if (!runs.length && !statuses.length) return { state: 'waiting', detail: `${name} has not reported on ${sha.slice(0, 7)} yet` };
  if (runs.some((r) => !checkRunFinished(r)) || statuses.some((s) => s.state === 'pending')) {
    return { state: 'waiting', detail: `${name} is still running on ${sha.slice(0, 7)}` };
  }
  // A re-run of a check leaves the older run beside it: the newest run (highest id) decides.
  const latest = [...runs].sort((a, b) => Number(b.id || 0) - Number(a.id || 0))[0];
  const failed = (latest && latest.conclusion !== 'success') || statuses.some((s) => s.state !== 'success');
  return failed
    ? { state: 'fail', detail: `${name} did not pass on ${sha.slice(0, 7)}` }
    : { state: 'pass', detail: `${name} passed on ${sha.slice(0, 7)}` };
}

// How far back a start looks for a commit its full check passed on.
const GREEN_LOOKBACK = 100;

// The newest commit on `tip`'s first-parent line whose `name` check passed, looking back at most
// GREEN_LOOKBACK commits. `waiting` and `fail` both mean "not this one": a commit still being
// checked is not green yet, so the start names an older one and the newer commits wait for the
// next start. The look-back also stops where the line stops holding the newest release (`from`):
// the first commit already in the release is the last one asked, and a commit that lacks the
// release is older than its merge back (the branch the tag was cut on, merged in), so it is no
// start for a job from that tag; the start waits for a commit after the merge back to go green.
// `found` is null when none passed; `reason` then says which limit ended the look.
async function newestGreenCommit({ dir, github, repo, name, tip, from }) {
  const line = git(dir, ['rev-list', '--first-parent', `--max-count=${GREEN_LOOKBACK}`, tip]).split('\n').filter(Boolean);
  for (let i = 0; i < line.length; i += 1) {
    const sha = line[i];
    const released = isAncestor(dir, sha, from);
    if (!released && !isAncestor(dir, from, sha)) return { found: null, reason: 'release' };
    if ((await checkState(github, repo, sha, name)).state === 'pass') return { found: { sha, newer: i, released } };
    if (released) return { found: null, reason: 'release' };
  }
  return { found: null, reason: 'lookback' };
}

const sameRepo = (p, repo) => p && p.head && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase();

// The release PRs of a repo that still own it: those open (from a `release/...` branch of the
// same repo), and those that merged lately and wait for their tag (`release/1.5.0` merged,
// `v1.5.0` not made yet). Whatever base they target: `shipyard cut` opens its PR into `main`
// even when it was cut from `develop`, and a release takes its number from the newest tag, so
// one in flight holds every branch of the repo. A fork that names its branch the same is none.
// Neither kind is stacked on. `tags` are the repo's tag names; `sinceMs` is the oldest merge
// that counts.
const RECENT_MERGE_MS = 14 * 24 * 60 * 60 * 1000;
async function releasePulls(github, repo, {
  tagPrefix, tags, sinceMs, supersede = false,
}) {
  const own = (p) => sameRepo(p, repo) && /^release\//.test(String(p.head.ref));
  const open = (await github.listOpenPulls(repo)).filter(own);
  const have = new Set(tags);
  // A light release whose deployment failed has no tag, and a later release (cut by hand past it) is tagged: the later tag
  // holds its changes, so it no longer waits for its own, and the start is free again.
  const newest = supersede ? tags.map((t) => parseTag(t, tagPrefix)).filter(Boolean).sort((a, b) => compareParts(a.parts, b.parts)).pop() : null;
  const superseded = (version) => Boolean(newest) && compareParts(version.split('.').map(Number), newest.parts) < 0;
  const awaitingTag = (await github.listRecentClosedPulls(repo)).filter((p) => {
    const version = /^release\/(\d+\.\d+\.\d+)$/.exec(String(p.head && p.head.ref));
    const mergedAt = Date.parse(p.merged_at);
    return own(p) && version && Number.isFinite(mergedAt) && mergedAt >= sinceMs && !have.has(`${tagPrefix}${version[1]}`) && !superseded(version[1]);
  });
  return { open, awaitingTag };
}

// The release tag that shipped what a prep job was filed for, or null while it has not. The
// release is out once a release tag newer than the job's range start contains the job's commit.
// The oldest few newer tags are asked, so a repo with many tags costs a bounded number of calls.
const MAX_TAGS_ASKED = 20;
// Whether the release tag holds the job's commit.
async function holdsCommit(github, job, tag) {
  const status = await github.compareStatus(job.repo, job.commit, tag);
  return status === 'ahead' || status === 'identical';
}

// Each release tag that contains the job's commit, oldest first, asked one at a time so a caller that stops early asks no more.
// A first release's job starts at no release tag, so every release tag is newer than its start.
async function* tagsHolding(github, job) {
  const from = job.firstRelease ? null : parseTag(job.from, job.tagPrefix);
  const newer = (await github.listTags(job.repo))
    .map((t) => parseTag(t, job.tagPrefix))
    .filter((t) => t && (!from || compareParts(t.parts, from.parts) > 0))
    .sort((a, b) => compareParts(a.parts, b.parts))
    .slice(0, MAX_TAGS_ASKED);
  for (const t of newer) {
    if (await holdsCommit(github, job, t.tag)) yield t.tag;
  }
}

async function shippedBy(github, job) {
  for await (const tag of tagsHolding(github, job)) return tag;
  return null;
}

// What the start does with a prep job of the repo whose release may have shipped: null while no release tag contains its commit;
// `{ tag }` once one that does is live, the tag to close the job with; `{ held }` while every one that does is held back as not live
// yet (`announceAfterShip`, lib/live-hold.js `tagHold`), with why for the oldest. A repo without the key reads its config at the
// first such tag and nothing more, so it closes the job at the same tag, with the same GitHub calls, as before the key.
async function liveShippedBy({
  dir, github, repo, job,
}) {
  const { tagHold } = require('./live-hold'); // required here: live-hold.js reads lib/tag.js, whose requires reach this file
  let held = null;
  for await (const tag of tagsHolding(github, job)) {
    const hold = await tagHold({
      dir, github, repo, tag,
    });
    if (!hold.held) return { tag };
    if (!held) held = { held: hold.why };
  }
  return held;
}

// The scheduled starts (every cadence but manual) leave a commit alone once a person closed its prep job without a release: closing
// one is a decision about that commit, and the next day's start must not undo it. A start by hand and a `release:now`
// start are a person's own asking, so they never skip for it.
const SCHEDULED = new Set(SCHEDULED_CADENCES);

// The number of the newest closed prep job for this repo, branch and commit, or null. Read only when the earlier skips
// have not ended the start: one list of the closed jobs, newest first, read back no further than the commit's own date
// (a job for a commit is made after it, and a day is allowed for a skewed clock). Open jobs are rule 2's.
async function closedJobFor({ dir, jobsGithub, jobsRepo, repo, branch, commit }) {
  const date = git(dir, ['log', '-1', '--format=%cI', commit], { allowFail: true });
  const made = date ? Date.parse(date.trim()) : NaN;
  const since = Number.isFinite(made) ? new Date(made - 24 * 60 * 60 * 1000).toISOString() : null;
  const closed = await jobsGithub.listClosedIssuesByLabel(jobsRepo, RELEASE, { since });
  const found = closed
    .map((i) => ({ number: i.number, job: parseJob(i.body) }))
    .find((j) => j.job && j.job.repo.toLowerCase() === repo.toLowerCase() && j.job.branch === branch && j.job.commit === commit);
  return found ? found.number : null;
}

// Whether a release tag of the repo (by its prefix) holds the commit: then the job's release shipped.
function releasedIn(dir, commit, tagPrefix) {
  return git(dir, ['tag', '--contains', commit]).split('\n').map((t) => t.trim()).filter(Boolean).some((t) => parseTag(t, tagPrefix));
}

// Why a branch is skipped while a release PR is open. It is a line in the start's output and
// summary; nothing is written to the PR, so the start needs no more than `pull-requests: read`.
function openPullReason(open) {
  const numbers = open.map((p) => `#${p.number}`);
  return `release PR${numbers.length > 1 ? 's' : ''} ${numbers.join(', ')} ${numbers.length > 1 ? 'are' : 'is'} open. A release is never started on top of an open one.`;
}

// Closes a prep job with a comment that says why. Nothing else closes one.
async function closeJob(jobsGithub, jobsRepo, number, why) {
  await jobsGithub.createIssueComment(jobsRepo, number, `${why}\n`);
  await jobsGithub.closeIssue(jobsRepo, number);
}

// The open prep jobs for the branch other than `number`, split by whether they beat this job or it beats them: the newer commit
// wins, and at the same commit the lower number does. `beatenBy` is the number of the job that beats it (the lowest, when several
// do), or null; `beats` the numbers of the jobs it beats. Only jobs another start filed between this start's list and its write
// can be there, for the list before the write found none open for the branch, but the jobs it left open whose release shipped and is
// held back as not live (`held`): those are no rival, and stay open.
async function rivalJobs({
  dir, jobsGithub, jobsRepo, repo, branch, number, commit, held = new Set(),
}) {
  const others = (await jobsGithub.listOpenIssuesByLabel(jobsRepo, RELEASE))
    .map((i) => ({ number: i.number, job: parseJob(i.body) }))
    .filter((j) => j.number !== number && !held.has(j.number) && j.job && j.job.repo.toLowerCase() === repo.toLowerCase() && j.job.branch === branch);
  const wins = (a, b) => (a.commit === b.commit ? a.number < b.number : isAncestor(dir, b.commit, a.commit));
  const mine = { commit, number };
  const beatenBy = others.filter((j) => wins({ commit: j.job.commit, number: j.number }, mine)).map((j) => j.number);
  const beats = others.filter((j) => wins(mine, { commit: j.job.commit, number: j.number })).map((j) => j.number);
  return { beatenBy: beatenBy.length ? Math.min(...beatenBy) : null, beats };
}

/**
 * @param {object} opts
 * @param {string} opts.dir          the product repo's checkout, with its tags and branches
 * @param {string} opts.repo         `<owner>/<name>`
 * @param {object} opts.github       client for the product repo
 * @param {object} opts.jobsGithub   client for the repo the prep jobs are filed in
 * @param {string} opts.jobsRepo     `<owner>/<name>` of that repo
 * @param {object} opts.start        the repo's parsed start setting (lib/start-config.js)
 * @param {string[]} opts.notShipped Shipyard's own files, `.claude/` and the repo's `notShipped` patterns
 * @param {object} [opts.config]     the repo's `.github/shipyard.yml` or `.github/release.json`, for its `profile` and `firstRelease` (lib/first-release.js)
 * @param {string} [opts.configFile] which file `config` came from; only `.github/shipyard.yml` carries a `kind` (as `shipyard kind` reads it)
 * @param {{cadence?: string, only?: string, branch?: string, pr?: number}} opts.select  one trigger; `only` limits a
 *   cadence's branches to the one that name (the central schedule decides one branch per repo)
 * @param {boolean} [opts.dryRun]    decide and report; write nothing
 * @param {number} [opts.exceptPull] one open release PR that step 1 leaves out, as the caller has just closed it (lib/recut.js); a
 *   release PR merged and waiting for its tag still skips
 * @param {string} [opts.startedAt]  the start (an ISO time) the central schedule files the job for: named in the job's body
 * @param {number} [opts.waitMs]     how long release:now may wait for its full check, polling every `pollMs`
 * @returns {Promise<Array<{branch: string, outcome: string, reason: string}>>}
 */
async function runStart({
  dir, repo, github, jobsGithub, jobsRepo, start, notShipped, config = {}, configFile = null, select, dryRun = false, exceptPull = null, startedAt = null, waitMs = 0, pollMs = 60000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (select.reship !== undefined) {
    return [await startReship({
      dir, repo, github, jobsGithub, jobsRepo, start, config, version: select.reship, dryRun,
    })];
  }
  let targets;
  if (select.pr !== undefined) {
    const pr = await github.getPull(repo, select.pr);
    if (!pr.merged_at) throw new Refusal(`${repo}#${select.pr} is not merged: release:now starts from a merged PR`);
    if (!Array.isArray(pr.labels) || !pr.labels.some((l) => l && l.name === NOW_LABEL)) {
      throw new Refusal(`${repo}#${select.pr} does not carry the ${NOW_LABEL} label`);
    }
    const branch = pr.base && pr.base.ref;
    if (!start.branches.some((b) => b.name === branch)) throw new Refusal(`${repo}#${select.pr} merged into ${branch}, which the repo's start setting does not list`);
    if (typeof pr.merge_commit_sha !== 'string' || !/^[0-9a-f]{40}$/.test(pr.merge_commit_sha)) {
      throw new ReleaseError(`${repo}#${select.pr} has no merge commit to start from`);
    }
    targets = [{ branch, trigger: 'release:now', commit: pr.merge_commit_sha }];
  } else if (select.branch !== undefined) {
    if (!start.branches.some((b) => b.name === select.branch)) throw new Refusal(`${select.branch} is not a branch the repo's start setting lists`);
    targets = [{ branch: select.branch, trigger: 'by hand' }];
  } else {
    targets = start.branches.filter((b) => b.cadence === select.cadence && (select.only === undefined || b.name === select.only)).map((b) => ({ branch: b.name, trigger: select.cadence }));
  }

  // A light repo (lib/light.js) is cut at once: no prep job is filed, and the caller's next job cuts at the commit named.
  const light = profileOf(config) === 'light';
  let openJobs = [];
  const results = [];
  for (const target of targets) {
    const { branch, trigger } = target;
    const notes = [];
    // The open jobs of the branch whose release shipped and is held back as not live (step 2): left open, and no rival of the job filed.
    const held = new Set();
    const at = (outcome, reason, more = {}) => ({ branch, trigger, outcome, reason, notes, ...more });
    try {
      // Steps 1 to 4 decide whether this branch can start now. They are read again after a wait
      // for the full check, since a release PR or a job may have appeared meanwhile.
      const finish = (result) => ({ done: result });
      const gate = async () => {
        // 1. An open release PR is never stacked on.
        const tags = git(dir, ['tag', '--list']).split('\n').map((x) => x.trim()).filter(Boolean);
        const found = await releasePulls(github, repo, {
          tagPrefix: start.tagPrefix, tags, sinceMs: now() - RECENT_MERGE_MS, supersede: light,
        });
        const { awaitingTag } = found;
        const open = found.open.filter((p) => p.number !== exceptPull);
        if (!open.length && awaitingTag.length) {
          return finish(at('skipped', `release PR ${awaitingTag.map((p) => `#${p.number}`).join(', ')} merged and waits for its tag`, { code: 'release-pr-merged', pulls: awaitingTag.map((p) => p.number) }));
        }
        if (open.length) return finish(at('skipped', openPullReason(open), { code: 'release-pr-open', pulls: open.map((p) => p.number) }));

        // 2. A prep job already open for the branch is the start already made, unless its release
        // has shipped (it is then closed here) or release:now has a newer commit to start at.
        // A shipped release that `announceAfterShip` holds back as not live leaves its job open, as Announce does, and the job
        // no longer counts: the branch may start the release that fixes it forward.
        // Listed each time, so a start that ran during a wait is seen.
        // A light repo files no prep job, so there is none to find (and its start needs no issue access).
        openJobs = light ? [] : (await jobsGithub.listOpenIssuesByLabel(jobsRepo, RELEASE))
          .map((i) => ({ number: i.number, job: parseJob(i.body) })).filter((j) => j.job);
        const live = [];
        for (const j of openJobs.filter((o) => o.job.repo.toLowerCase() === repo.toLowerCase() && o.job.branch === branch)) {
          const shipped = await liveShippedBy({
            dir, github, repo, job: j.job,
          });
          const tag = shipped && shipped.tag;
          if (!shipped) {
            live.push(j);
          } else if (shipped.held) {
            held.add(j.number);
            const line = `left prep job #${j.number} open: ${shipped.held}`;
            if (!notes.includes(line)) notes.push(line);
          } else if (dryRun) {
            notes.push(`would close prep job #${j.number}: ${tag} shipped it`);
          } else {
            await closeJob(jobsGithub, jobsRepo, j.number, `Released as ${tag}: ${tag} contains this job's commit. Closing it so the branch can start again.`);
            openJobs = openJobs.filter((o) => o !== j);
            notes.push(`closed prep job #${j.number}: ${tag} shipped it`);
          }
        }
        // release:now starts at its own commit with its own limits, so it replaces an open job. Not a
        // job that already holds its commit (the same start run again, or a later one): that would
        // move the release back to an older commit and leave a newer change out.
        const covered = trigger === 'release:now' && live.some((j) => isAncestor(dir, target.commit, j.job.commit));
        if (live.length && (trigger !== 'release:now' || covered)) {
          return finish(at('skipped', `prep job #${live[0].number} is already open for this branch`, { code: 'job-open', job: live[0].number }));
        }
        const superseded = live; // release:now starts at its own commit, with its own limits

        // 3. A shipped change is waiting.
        const tipRef = ['refs/remotes/origin/', 'refs/heads/'].find((p) => git(dir, ['rev-parse', '--verify', '--quiet', `${p}${branch}^{commit}`], { allowFail: true }));
        if (!tipRef) throw new ReleaseError(`${branch} is not in the checkout: fetch it first`);
        const tip = resolveCommit(dir, `${tipRef}${branch}`);
        let commit = target.commit ? resolveCommit(dir, target.commit) : tip;
        if (!isAncestor(dir, commit, tip)) throw new ReleaseError(`${commit.slice(0, 7)} is not in the history of ${branch}: fetch it first`);
        // Where `facts` and `cut` start the range: the newest release tag, or the repo's first release.
        const range = rangeStart(dir, start.tagPrefix, config);
        if (range.ignored && !notes.includes(range.ignored)) notes.push(range.ignored);
        const { from: fromTag, commit: from, first } = range;
        if (!isAncestor(dir, from, commit)) {
          // `cut` refuses facts that do not start at the newest release tag, so a job from an older
          // one could never be cut.
          if (first) return finish(at('refused', `${fromTag}, where firstRelease starts the first release, is not in the history of ${branch}`, { code: 'tag-outside-history' }));
          return finish(at('refused', `${fromTag}, the newest release tag, is not in the history of ${branch}: merge the branch it was cut on back first`, { code: 'tag-outside-history' }));
        }
        // With a `greenCheck`, any start but release:now (which names its own commit) files its job at
        // the newest commit that check passed on, not the tip. The commits after it wait.
        let green = null;
        // A tip already inside the newest release has nothing new to name: the range check below says so.
        if (start.greenCheck && !target.commit && !isAncestor(dir, tip, from)) {
          const { found, reason } = await newestGreenCommit({ dir, github, repo, name: start.greenCheck, tip, from });
          if (!found) {
            const where = reason === 'release' ? `since ${fromTag}` : `of the last ${GREEN_LOOKBACK} on ${branch}`;
            return finish(at('skipped', `no commit ${where} passed ${start.greenCheck}: no job filed, the next start looks again`, { code: 'no-green-commit' }));
          }
          const shortSha = found.sha.slice(0, 7);
          if (found.released) {
            return finish(at('skipped', `no change since ${fromTag}: ${start.greenCheck} passed on ${shortSha}, which ${fromTag} already holds`, { code: 'nothing-shipped', bumps: [] }));
          }
          commit = found.sha;
          const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
          green = `${start.greenCheck} passed on ${shortSha}; ${found.newer ? `${word(found.newer, 'newer commit waits', 'newer commits wait')} for it` : 'no newer commit waits for it'}`;
          notes.push(green);
        }
        const { shipped, bumps, ignored } = await assessRange({
          dir, repo, github, notShipped, from, to: commit, config,
        });
        if (!shipped.length) {
          const why = bumps.length ? `only dependency bumps since ${fromTag} (${bumps.map((n) => `#${n}`).join(', ')}), none for an advisory or of our own dependencies`
            : ignored ? `nothing that ships since ${fromTag}: ${ignored} change${ignored === 1 ? '' : 's'} ship nothing`
              : `no change since ${fromTag}`;
          return finish(at('skipped', why, { code: 'nothing-shipped', bumps }));
        }
        if (green) {
          // The cut pushes the job's commit as a new `release/...` ref with no `workflows` permission,
          // which GitHub refuses unless some branch or tag tip holds the commit's workflow files.
          if (!cutCanPush(dir, commit)) {
            return finish(at('skipped', `the newest green commit ${commit.slice(0, 7)} has workflow files no branch or tag holds (a workflow changed since); no job until a newer commit is green.`, { code: 'green-commit-unpushable' }));
          }
        }
        // 4. A scheduled start does not file again for a commit whose job a person closed with no release. The read is
        // made last, when no earlier rule has skipped the branch.
        if (!light && SCHEDULED.has(trigger) && !releasedIn(dir, commit, start.tagPrefix)) {
          const closed = await closedJobFor({ dir, jobsGithub, jobsRepo, repo, branch, commit });
          if (closed !== null) {
            return finish(at('skipped', `a prep job for ${commit.slice(0, 7)} was closed with no release (#${closed}); it starts again once ${branch} moves`, { code: 'job-closed', job: closed }));
          }
        }
        return { commit, fromTag, first, shipped, bumps, superseded, green };
      };
      let ready = await gate();
      if (ready.done) {
        results.push(ready.done);
        continue;
      }

      // 5. release:now waits for the full check, where the repo has one.
      if (trigger === 'release:now' && start.greenCheck) {
        let green = await checkState(github, repo, ready.commit, start.greenCheck);
        // The merge event fires before the full check reports: wait for it, up to the deadline.
        const deadline = now() + waitMs;
        let waited = false;
        while (green.state === 'waiting' && now() + pollMs <= deadline) {
          await sleep(pollMs);
          waited = true;
          green = await checkState(github, repo, ready.commit, start.greenCheck);
        }
        if (green.state === 'waiting') {
          results.push(at('waiting', green.detail, { code: 'check-waiting' }));
          continue;
        }
        if (green.state === 'fail') {
          results.push(at('refused', green.detail, { code: 'check-failed' }));
          continue;
        }
        if (waited) {
          ready = await gate();
          if (ready.done) {
            results.push(ready.done);
            continue;
          }
        }
      }
      const { commit, fromTag, first, shipped, bumps, superseded, green: greenLine } = ready;

      // 5b. A light release is cut straight from the commit: the result names it, and the caller's cut job takes it.
      if (light) {
        const n = `${shipped.length} shipped change${shipped.length === 1 ? '' : 's'}`;
        results.push(at(dryRun ? 'would-cut' : 'cut', `${dryRun ? 'would cut' : 'cut'} a light release at ${commit.slice(0, 7)} (${n} since ${fromTag}); no prep job`, {
          code: dryRun ? 'dry-run' : 'cut', commit, from: fromTag, profile: 'light',
        }));
        continue;
      }

      // 6. File the job.
      const title = jobTitle({ repo, branch, commit });
      const body = jobBody({ repo, branch, commit, trigger, from: fromTag, tagPrefix: start.tagPrefix, shipped, bumps, approvers: start.approvers, pin: cutPin(dir, commit), firstRelease: first ? first.version : null, green: greenLine, startedAt, kind: configFile === YAML_FILE ? config.kind : null });
      if (dryRun) {
        results.push(at('would-start', `would file "${title}" for ${shipped.length} shipped change${shipped.length === 1 ? '' : 's'}`, { code: 'dry-run', title, body }));
        continue;
      }
      const issue = await jobsGithub.createIssue(jobsRepo, { title, body, labels: [RELEASE] });
      openJobs.push({ number: issue.number, job: parseJob(body) });
      // Two runs that read the list at the same moment (the hourly run and one by hand) both find no open job and both file.
      // Read the list once more. A job beats another when its commit is the newer one, and when the commits are the same, when
      // its number is lower. A job that is beaten closes itself, and a start closes the jobs it beats, so whichever run reads
      // last, one job is left. A commit that cannot be compared (not in this checkout, or on no common line) beats nothing: two
      // jobs are kept before none are.
      const rivals = await rivalJobs({
        dir, jobsGithub, jobsRepo, repo, branch, number: issue.number, commit, held,
      });
      if (rivals.beatenBy) {
        await closeJob(jobsGithub, jobsRepo, issue.number, `Duplicate of #${rivals.beatenBy}: another start filed this branch's job at the same time, and that job holds the newer commit or, at the same commit, the lower number. Closing this one.`);
        openJobs = openJobs.filter((o) => o.number !== issue.number);
        results.push(at('skipped', `prep job #${rivals.beatenBy} is already open for this branch (another start filed it at the same time; #${issue.number} was closed as its duplicate)`, { code: 'job-open', job: rivals.beatenBy }));
        continue;
      }
      for (const n of rivals.beats.filter((x) => !superseded.some((o) => o.number === x))) {
        await closeJob(jobsGithub, jobsRepo, n, `Superseded by #${issue.number}: another start filed this branch's job at the same time, and #${issue.number} holds the newer commit or, at the same commit, the lower number. Closing this one.`);
        openJobs = openJobs.filter((o) => o.number !== n);
        notes.push(`closed prep job #${n}: superseded`);
      }
      for (const old of superseded) {
        await closeJob(jobsGithub, jobsRepo, old.number, `Superseded by #${issue.number}: a release:now PR starts this branch at ${commit.slice(0, 7)}.`);
        openJobs = openJobs.filter((o) => o !== old);
        notes.push(`closed prep job #${old.number}: superseded`);
      }
      results.push(at('started', `filed prep job #${issue.number}: ${title}`, { code: 'started', job: issue.number, url: issue.url, commit, from: fromTag }));
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      results.push(at('error', e.message, { code: 'error' }));
    }
  }
  return results;
}

/**
 * A re-ship's start (lib/reship.js), by hand, for a version whose release PR merged and whose ship
 * run on the merge failed: it files the job that names the version, the PR and the run, and that
 * asks for the re-ship cut, not a prep run. Refused when the version is tagged, when its PR has not
 * merged, or when no ship run on the merge failed. Skipped while another release PR is open or a job
 * for the same branch is open. Returns one result, as a branch's in `runStart`.
 */
async function startReship({
  dir, repo, github, jobsGithub, jobsRepo, start, config, version, dryRun,
}) {
  let branch = null;
  const notes = [];
  const at = (outcome, reason, more = {}) => ({ branch: branch || `release/${version}`, trigger: 're-ship', outcome, reason, notes, ...more });
  try {
    const tag = `${start.tagPrefix}${version}`;
    const tagged = Boolean(git(dir, ['tag', '--list', tag]).trim());
    let release;
    let run;
    try {
      release = await waitingRelease({ github, repo, tagPrefix: start.tagPrefix, version, tagged });
      branch = release.base;
      run = await failedRunFromChecks({ github, repo, release });
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return at('refused', e.message, { code: 'reship-refused' });
    }
    // Another release in flight is never stacked on, as for any start.
    const open = (await github.listOpenPulls(repo)).filter((p) => sameRepo(p, repo) && /^release\//.test(String(p.head.ref)));
    if (open.length) {
      return at('skipped', openPullReason(open), { code: 'release-pr-open', pulls: open.map((p) => p.number) });
    }
    const branchJobs = (await jobsGithub.listOpenIssuesByLabel(jobsRepo, RELEASE))
      .map((i) => ({ number: i.number, job: parseJob(i.body) }))
      .filter((j) => j.job && j.job.repo.toLowerCase() === repo.toLowerCase() && j.job.branch === branch);
    // A job whose release shipped and is held back as not live does not count, as for any start (step 2 of `runStart`).
    const jobs = [];
    for (const j of branchJobs) {
      const shipped = await liveShippedBy({
        dir, github, repo, job: j.job,
      });
      if (!(shipped && shipped.held)) jobs.push(j);
    }
    if (jobs.length) return at('skipped', `prep job #${jobs[0].number} is already open for this branch`, { code: 'job-open', job: jobs[0].number });

    const tipRef = ['refs/remotes/origin/', 'refs/heads/'].find((p) => git(dir, ['rev-parse', '--verify', '--quiet', `${p}${branch}^{commit}`], { allowFail: true }));
    if (!tipRef) throw new ReleaseError(`${branch} is not in the checkout: fetch it first`);
    const commit = resolveCommit(dir, `${tipRef}${branch}`);
    if (!isAncestor(dir, release.mergeCommit, commit)) throw new ReleaseError(`${release.mergeCommit.slice(0, 7)}, the merge of #${release.pr}, is not in the history of ${branch}: fetch it first`);
    const range = rangeStart(dir, start.tagPrefix, config);

    const title = reshipTitle({ repo, tag, branch, commit });
    const body = reshipJobBody({
      repo, branch, commit, from: range.from, tagPrefix: start.tagPrefix, approvers: start.approvers, release, run, firstRelease: range.first ? range.first.version : null,
    });
    if (dryRun) return at('would-start', `would file "${title}": #${release.pr} merged and its ship run ${run.id} failed`, { code: 'dry-run', title });
    const issue = await jobsGithub.createIssue(jobsRepo, { title, body, labels: [RELEASE] });
    return at('started', `filed prep job #${issue.number}: ${title}`, {
      code: 'started', job: issue.number, url: issue.url, commit, from: range.from, reship: { version, pr: release.pr, run: run.id },
    });
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    return at('error', e.message, { code: 'error' });
  }
}

module.exports = {
  startReship, shippedBy, holdsCommit, closeJob, NOW_LABEL, runStart, assessRange, checkState, fixesAdvisory, releasePulls,
};
