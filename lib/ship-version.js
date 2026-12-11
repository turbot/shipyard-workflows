'use strict';

// The one job a repo's own `.github/workflows/ship.yml` runs first (the called workflow workflows/ship-version.yml, `shipyard ship-version`):
// the version of the release merged at the run's commit, and the refusal of every other start. Shipyard starts ship.yml after
// a release PR merges (the router's ship-hook job, lib/ship-hook.js) and tags only when it passes; this step makes sure a
// run of ship.yml deploys nothing else. It trusts no input: what it answers is read from GitHub.
//
// It checks, in this order, and stops at the first that fails (the ones that need no GitHub call first):
//   1. the event is `workflow_dispatch`. Shipyard's dispatch is one, and a re-run keeps its first event. A `push` (or a
//      `schedule`, `workflow_run`, ...) trigger would ship outside the release.
//   2. the ref is a release branch (`main`, `main-<x>` or `main-<x.y>`, lineOf in lib/release-git.js) and the commit is 40 hex.
//   3. the commit is the branch's tip now: a re-run of an old run never deploys an older release.
//   4. a release PR merged as that commit into the branch: `releaseOfPush` (lib/tag.js) with the defaults the router's tag job
//      uses (prefix `v`, Shipyard's own accounts as the openers), so the version is the one the tag of the same push makes.
//   5. the release's tag: absent is the release's ship, whoever started it. At this commit is a redeploy, allowed only to a
//      person (a login with no `[bot]`) with write or admin access, the test `/shipped` uses. At another commit is refused.
//
// Returns `{ ok: true, version, tag, pr, redeploy }` or `{ ok: false, why }`. A release PR that breaks a rule (a Refusal from
// releaseOfPush) is a refusal too. A ReleaseError or GitHubError (GitHub could not be read) is thrown: the step could not run.

const { ReleaseError, Refusal, lineOf } = require('./release-git');
const {
  releaseOfPush, commitOfRef, show, short, WRITE_ACCESS,
} = require('./tag');
const { openersOf } = require('./openers');

// The router's tag job passes no tag-prefix, so the tag job reads its default.
const PREFIX = 'v';
const COMMIT = /^[0-9a-f]{40}$/;

const refuse = (why) => ({ ok: false, why });
const isBotLogin = (login) => /\[bot\]$/i.test(String(login || ''));

/**
 * @param {object} a
 * @param {object|null} a.github a GitHub client (lib/github.js); null when there is no token, which is only an error once
 *   a check needs GitHub
 * @param {string} a.repo `<owner>/<name>`
 * @param {string} a.event the run's event name (GITHUB_EVENT_NAME)
 * @param {string} a.ref the run's ref (GITHUB_REF)
 * @param {string} a.sha the run's commit (GITHUB_SHA)
 * @param {string} a.actor who started this attempt of the run (GITHUB_TRIGGERING_ACTOR, else GITHUB_ACTOR)
 * @param {string|null} [a.current] the Shipyard that runs (lib/shipyard-version.js)
 */
async function shipVersion({
  github, repo, event, ref, sha, actor, current = null,
}) {
  // 1. The event.
  if (event !== 'workflow_dispatch') {
    const name = show(event || '(none)', 40);
    return refuse(`ship.yml was started by a ${name} event, not workflow_dispatch: Shipyard starts ship.yml after the release PR merges, so a ${name} trigger would ship outside the release. Take that trigger out of ship.yml and leave only workflow_dispatch`);
  }
  // 2. The ref and the commit.
  const branch = String(ref || '').startsWith('refs/heads/') ? String(ref).slice('refs/heads/'.length) : null;
  if (branch === null || lineOf(branch) === null) {
    return refuse(`ship.yml runs on ${show(ref || '(none)', 60)}, not a release branch (main, main-<x> or main-<x.y>): only a release merge on one ships. Start it on the release branch`);
  }
  if (!COMMIT.test(String(sha || ''))) return refuse(`the run's commit ${show(sha || '(none)', 50)} is not a full 40-character commit id`);
  if (!github) throw new ReleaseError('ship-version needs GH_TOKEN or GITHUB_TOKEN to read the release from GitHub');

  // 3. The branch's tip.
  const tip = await github.getRefSha(repo, `heads/${branch}`);
  if (tip !== sha) {
    return refuse(tip
      ? `${branch} has moved on to ${short(tip)} since ${short(sha)}: this run would deploy an older release. Its newest release ships from its own run`
      : `${branch} does not exist in ${repo} now: there is no release to ship at ${short(sha)}`);
  }

  // 4. The release PR merged as this commit.
  let found;
  try {
    found = await releaseOfPush({
      github, repo, branch, sha, prefix: PREFIX, openers: openersOf(), current,
    });
  } catch (e) {
    if (e instanceof Refusal) return refuse(`the release PR merged as ${short(sha)} breaks a rule, so nothing ships: ${e.message}`);
    throw e;
  }
  if (found.skip) return refuse(`${found.skip}: ship.yml ships only a release merge, so nothing ships`);
  const { release } = found;
  const answer = { version: release.tag.slice(PREFIX.length), tag: release.tag, pr: release.number };

  // 5. The release's tag.
  const tagRef = await github.getTagRef(repo, release.tag);
  if (!tagRef) return { ok: true, ...answer, redeploy: false };
  const at = await commitOfRef(github, repo, tagRef);
  if (at !== sha) {
    return refuse(`${release.tag} is already tagged at ${short(at)}, not at this run's commit ${short(sha)}: a release tag never moves, so this commit cannot ship as ${release.tag}`);
  }
  const tagged = `${release.tag} is tagged already, so this run is a redeploy`;
  if (!actor) return refuse(`${tagged}, and the run names no actor: only a person with write access runs its ship again`);
  if (isBotLogin(actor)) {
    return refuse(`${tagged}, started by ${show(actor, 60)}, which is a bot (a start from another workflow): only a person with write access runs its ship again`);
  }
  const permission = await github.collaboratorPermission(repo, actor);
  if (!WRITE_ACCESS.has(permission)) {
    return refuse(`${tagged}, started by ${show(actor, 60)}, who has ${show(permission, 20)} access: only a person with write access runs its ship again`);
  }
  return { ok: true, ...answer, redeploy: true };
}

module.exports = { shipVersion, PREFIX };
