'use strict';

// The hub's central steps (docs/release-hub.md): a plugin repo holds no key, so turbot/shipyard's `hub-release` workflow gates and
// tags its releases from outside, and learns of an approval and a merge by polling (decision 5 of #18). This file answers the
// two questions that poll and the two central steps ask:
//
//   - which steps are due now in the area's repos (`dueSteps`, run by `shipyard hub-due`): a gate for an approved open release
//     PR whose head the App has not gated since the last thing that could change its verdict, and a tag for the newest release
//     PR merged into `main` while its tag, its Release, its Shipped comment or its merge-back is still to make;
//   - whether a repo is one the central steps may act on (`checkHubRepo`, run by `shipyard release-gate --repo` and
//     `shipyard tag --repo`): its `release_area` property is the area given, and the config on its `main` has the kind given.
//
// It reads GitHub only and writes nothing.

const { GitHubError } = require('./github');
const { Refusal } = require('./release-git');
const { workBranchOf } = require('./merge-back');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { PROPERTY } = require('./schedule');
const { RELEASE_STATUS, SECOND_APPROVER_WAIT } = require('./record');
const { checkRunFinished } = require('./check-run');

// A release merged longer ago than this is not looked at: its tag was made, or a person has taken it over (lib/start.js
// `releasePulls` reads the same window).
const RECENT_MERGE_MS = 14 * 24 * 60 * 60 * 1000;
// The branch a hub release PR goes into, the one the central steps act on.
const RELEASE_BASE = 'main';
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;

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

/**
 * Whether the gate is due for an open release PR: an `APPROVED` review at its head, and the App's newest `shipyard/release`
 * there absent, not finished, or finished without success and older than a review at the head or a finished check run at the
 * head that is not the App's own; a gate that waits only for a second approval (`SECOND_APPROVER_WAIT`) is due on the same two things,
 * not on every poll. Two reads: the reviews, then (only for an approved head) the head's check runs.
 * @returns {Promise<{due: boolean, why: string}>}
 */
async function gateDue({
  github, repo, pr, appId = null,
}) {
  const head = pr.head && pr.head.sha;
  const reviews = (await github.listPullReviews(repo, pr.number)).filter((r) => r && r.commit_id === head);
  if (!reviews.some((r) => String(r.state).toUpperCase() === 'APPROVED')) return { due: false, why: 'no approval of its head' };
  const runs = await github.listCheckRuns(repo, head);
  const own = ownGate(appId);
  const gate = runs.filter(own).sort(newestFirst)[0];
  if (!gate) return { due: true, why: `approved, and no ${RELEASE_STATUS} at its head` };
  if (!checkRunFinished(gate)) {
    // A gate that waits only for one more approval (the head's approval covers part of the changes) changes with a review of
    // the head, or a check run at the head that finishes (it may fail, which holds), so it is not posted again every poll
    // until one of them comes.
    const since = time(gate.started_at);
    const waitsForApproval = String((gate.output && gate.output.title) || '').startsWith(SECOND_APPROVER_WAIT);
    if (waitsForApproval && since !== null && !reviews.some((r) => time(r.submitted_at) > since)
      && !runs.some((r) => !own(r) && checkRunFinished(r) && time(r.completed_at) > since)) {
      return { due: false, why: `${RELEASE_STATUS} at its head waits for a second approval, and nothing there is newer` };
    }
    return { due: true, why: `approved, and the ${RELEASE_STATUS} at its head is not finished` };
  }
  if (gate.conclusion === 'success') return { due: false, why: `${RELEASE_STATUS} passed at its head` };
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

/**
 * Every step due in the area's repos, in the order of the repo names: `[{ repo, pr, step: 'gate' | 'tag', why }]`. A repo whose
 * `release_area` is not `area` is never read past the org's property list. A repo that cannot be read is named in `failed` and the
 * others are still read. Writes nothing.
 */
async function dueSteps({
  github, org, area, appId = null, tagPrefix = 'v', now = Date.now(), property = PROPERTY,
}) {
  const repos = (await github.listOrgPropertyValues(org))
    .filter((r) => r.properties[property] === area)
    .map((r) => r.repo)
    .sort();
  const due = [];
  const failed = [];
  for (const repo of repos) {
    try {
      const open = await github.listOpenPulls(repo);
      for (const pr of open.filter((p) => isReleasePr(p, repo)).sort((a, b) => a.number - b.number)) {
        const d = await gateDue({
          github, repo, pr, appId,
        });
        if (d.due) due.push({ repo, pr: pr.number, step: 'gate', why: d.why });
      }
      const merged = (await github.listRecentClosedPulls(repo))
        .filter((p) => isReleasePr(p, repo) && time(p.merged_at) !== null && time(p.merged_at) >= now - RECENT_MERGE_MS)
        .sort((a, b) => time(b.merged_at) - time(a.merged_at))[0];
      if (merged) {
        const d = await tagDue({
          github, repo, pr: merged, open, tagPrefix,
        });
        if (d.due) due.push({ repo, pr: merged.number, step: 'tag', why: d.why });
      }
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      failed.push({ repo, error: e.message });
    }
  }
  return { repos, due, failed };
}

/**
 * Refuses a repo the central steps may not act on: its `release_area` property is not `area`, or the config on its `main` is not
 * `.github/shipyard.yml` with `kind: <kind>`. Each check runs only when its value is given. Returns the repo's facts
 * (`{ defaultBranch, area }`, from lib/github.js `repoFacts`) when the area was checked, else null.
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
    if (found !== kind) {
      throw new Refusal(`${RELEASE_BASE} of ${repo} ${found === null ? `has no ${YAML_FILE} that names a kind` : `says kind: ${show(found, 40)}`}, not kind: ${kind}: the central steps act only on that kind`);
    }
  }
  return facts;
}

module.exports = {
  dueSteps, gateDue, tagDue, checkHubRepo, isReleasePr, RECENT_MERGE_MS, RELEASE_BASE,
};
