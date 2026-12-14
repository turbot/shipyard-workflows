'use strict';

// Whether a release is held back from being announced as live (docs/release-announce.md, "Live once proved").
//
// A repo whose `.github/shipyard.yml`, at the commit the release tag names, sets `announceAfterShip: true` and whose default branch
// holds `.github/workflows/test-shipped.yml` is live only once that workflow has passed for the release. Until then every output
// that tells people the release is live (the #releases post, the "Live in" comments, closing the prep jobs it shipped, the
// changelog page) is held: it writes nothing. The start, which also closes a prep job a release shipped, asks `tagHold` (below). A repo without the key, or with the key and no test-shipped.yml, is never held.
//
// The proof is the after-ship report on the release PR (lib/after-ship-report-command.js): the comment the report job writes with
// the job's own token, the Actions bot, after it has read each result from its run on GitHub. Its machine state names the tag and,
// since #1114, whether every result passed. The newest such comment for the release's tag decides: a pass lets the release through,
// anything else (a failure, a time-out, a test that never started, no report yet) holds it. The report says a pass only for the runs
// the `after-ship` job named for this release, or for one a later look finds whose run name names the tag: any other run that look
// finds may be another release's. Reading it
// needs only the release PR's comments: no job that announces needs `actions: read`. Running the `after-ship` job again starts the test again and reports it again; a pass then lets the
// release through, and each output, which reads what an earlier run did before it writes, posts once.

const { GitHubError } = require('./github');
const { isOpener, ACTIONS_BOT_ID } = require('./openers');
const { reportStateOf } = require('./after-ship');
const { ReleaseError, resolveCommit, git } = require('./release-git');
const { loadRepoConfigAt, NoConfigError, YAML_FILE } = require('./repo-config');
const { releasePullsAt } = require('./tag');

const SHIPPED_FILE = 'test-shipped.yml';
const KEY = 'announceAfterShip';
// The report is written with the job's own token: the Actions bot, by its user ID. A comment by anyone else that copies the marker
// proves nothing. Anyone with write access can make the Actions bot write (a workflow on a branch, the report started by hand), so
// the proof trusts write access, as Shipyard's other markers do.
const REPORTER = { ids: [ACTIONS_BOT_ID], logins: [] };

// Whether the resolved settings of a repo on shipyard.yml ask for the hold. A repo on release.json, or with no file, never does.
const asksForHold = (settings) => Boolean(settings && settings[KEY] === true);

// The state of a report comment for `tag` by the report job, or null. Only a comment in exactly the shape the report writes counts
// (`reportStateOf`, lib/after-ship.js: the marker as its last line, after the report's own headline and lines), so a marker inside
// other text the Actions bot posted (a prep note, a quote) is not a report.
function reportOf(comment, tag) {
  if (!comment || !isOpener(comment.user, REPORTER)) return null;
  const state = reportStateOf(comment.body);
  return state && state.tag === tag ? state : null;
}

/**
 * @param {object} i
 * @param {object} i.github     `createClient`'s answer (`defaultBranch`, `getFile`, `listIssueComments`)
 * @param {string} i.repo       `<owner>/<name>`
 * @param {{tag: string, number: number|null}} i.release  the release: its tag and its release PR (null when no release PR merged
 *                             as the tag's commit: nothing can prove it)
 * @param {object|null} i.settings  the repo's resolved shipyard.yml at the tag's commit, or null
 * @param {boolean} [i.keyed]  the caller already knows the key is set (the router's `announce-proved` and `page-proved`, whose route
 *                             read it at the same commit): the hold applies whatever `settings` says, even when the config was not read
 * @returns {Promise<{held: boolean, why: string, next?: string, proved?: boolean}>}  `next`, for a held release: what a person does
 *                             to announce it; `proved`, true when the key held the release and the report lets it through
 * Throws what GitHub throws on a read that fails: a hold that cannot be decided is never a pass.
 */
async function liveHold({
  github, repo, release, settings, keyed = false,
}) {
  if (!keyed && !asksForHold(settings)) return { held: false, why: `${KEY} is not set` };
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new GitHubError(`the default branch of ${repo} could not be read, so whether ${release.tag} is proved cannot be told`);
  const file = await github.getFile(repo, `.github/workflows/${SHIPPED_FILE}`, defaultBranch);
  if (!file) return { held: false, why: `${KEY} is set but ${defaultBranch} holds no .github/workflows/${SHIPPED_FILE}, so it has no effect` };
  const not = `${release.tag} is not live yet: ${KEY} holds it until ${SHIPPED_FILE} passes for it, and`;
  if (!release.number) {
    return {
      held: true,
      why: `${not} no release PR merged as the commit it names, so no after-ship report can prove it`,
      next: 'a release made with no release PR is never proved: announce it by hand if it should be',
    };
  }
  const comments = await github.listIssueComments(repo, release.number);
  const reports = (Array.isArray(comments) ? comments : []).map((c) => reportOf(c, release.tag)).filter(Boolean);
  const newest = reports[reports.length - 1];
  // What a person does next: with no report, the test may have passed and only its report be missing (it failed, or was still
  // running), so running the report again and then this job is enough, whether the after-ship job passed or failed: that job fails
  // too for a named run still running or for several runs, which the report can prove with no new test. Only an after-ship job that
  // handed nothing over is run again. With a report that does not prove it, the test runs again.
  if (!newest) {
    return {
      held: true,
      why: `${not} release PR #${release.number} has no after-ship report for it yet`,
      next: 'the router\'s after-ship job hands its results to an after-ship-report run: run that run again (or wait for it to end), then run this job again, with no new test, whether the after-ship job passed or failed; only if the after-ship job handed nothing over (its log has no "Handed the results to the report"), run it again',
    };
  }
  if (newest.passed === true) return { held: false, proved: true, why: `${SHIPPED_FILE} passed for ${release.tag} (the after-ship report on #${release.number})` };
  // A named run that was still running when the report was made may have passed since: reading it again proves the release with no new
  // test, which the after-ship job would start.
  const next = newest.late
    ? `run ${newest.late} of ${SHIPPED_FILE} had not ended when that report was made: once it has ended and passed, run the after-ship-report run again (it reads the run, proves the release and starts the held announcement, with no new test)`
    : 'run the router\'s after-ship job again';
  return {
    held: true,
    why: `${not} the newest after-ship report on #${release.number} does not prove it (a failure, a time-out, a test that never started, or a pass not tied to this release)`,
    next,
  };
}

/**
 * Whether the release a tag of a checkout stands for is held back as not live, for a caller that knows the tag alone: the start,
 * before it closes a prep job a release shipped (lib/start.js). The key is read as the router reads it, at the commit the tag names,
 * here from the checkout; the release is the release PR that merged as that commit, and the proof is `liveHold`'s.
 * A tag whose commit holds no shipyard.yml is not held, as a repo without the key (or on release.json) never is. A shipyard.yml
 * there that cannot be read (or a tag the checkout does not hold) holds it: whether it is live cannot be told, and a hold that
 * cannot be decided is never a pass.
 * @param {object} i
 * @param {string} i.dir     the product repo's checkout, with its tags
 * @param {object} i.github  as for `liveHold`, with `listPullsOfCommit`
 * @param {string} i.repo    `<owner>/<name>`
 * @param {string} i.tag     a release tag of the repo
 * @returns {Promise<{held: boolean, why: string}>}  `why` names the tag; throws what GitHub throws on a read that fails
 */
async function tagHold({
  dir, github, repo, tag,
}) {
  const unreadable = (why) => ({ held: true, why: `${tag} shipped it, but the config at ${tag} cannot be read (${why}), so whether ${KEY} holds it back cannot be told` });
  let sha;
  let config;
  try {
    sha = resolveCommit(dir, `refs/tags/${tag}`);
    // The key is read from shipyard.yml alone, as Announce and the router read it: a repo on release.json is never held. Whether the
    // commit holds the file is read from its tree, so a blob a partial clone failed to fetch is never taken for no file.
    const listed = git(dir, ['ls-tree', '--full-tree', '--name-only', sha, YAML_FILE], { allowFail: true });
    if (listed === null) return unreadable(`git could not list ${YAML_FILE} at ${sha.slice(0, 7)}`);
    if (listed.trim() !== YAML_FILE) return { held: false, why: `${tag} has no ${YAML_FILE}, so ${KEY} is not set` };
    let file;
    ({ config, file } = loadRepoConfigAt({ dir, rev: sha }, { warn: () => {} }));
    if (file !== YAML_FILE) return unreadable(`git could not read ${YAML_FILE} at ${sha.slice(0, 7)}`);
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    // The tree lists shipyard.yml, so "no config" here is a file git could not read.
    if (e instanceof NoConfigError) return unreadable(`git could not read ${YAML_FILE} at ${sha.slice(0, 7)}`);
    return unreadable(e.message);
  }
  if (!asksForHold(config)) return { held: false, why: `${KEY} is not set at ${tag}` };
  const pulls = await releasePullsAt(github, repo, sha);
  return liveHold({
    github, repo, release: { tag, number: pulls.length ? pulls[0].number : null }, settings: config, keyed: true,
  });
}

module.exports = {
  liveHold, tagHold, asksForHold, reportOf, KEY, SHIPPED_FILE,
};
