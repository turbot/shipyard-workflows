'use strict';

// A merged release that never finished (#1119): the reading half of the stuck check's third kind (lib/stuck.js names it, once, and
// clears the note when the release ships). A release PR is finished when its version has a release tag and a published GitHub
// Release; where the tag points is not judged (a re-ship or a repo's own tag may tag another commit, and the release is out either
// way). A merged one that is not finished is, from the results alone (the colour of a run is no evidence: a run goes red after its
// tag and Release when only the merge-back failed, and a plugin's goes green before its tag):
//
//   - waiting, listed in the report and never posted: a check run on the merge commit has not finished, or none has appeared yet; a
//     release PR for the same version is open (a re-ship under review); the repo's tag waits for a person's `/shipped`; or a
//     plugin has no tag yet (the hub tags it on its own schedule);
//   - unfinished, named: anything else, with the reason from what the merge's jobs did.
//
// It judges only a repo that turned it on (`stuck: { unfinished: true }` in `.github/shipyard.yml`, read at the default branch), the
// release PRs of the last 14 days (the start's own window, lib/start.js), and the newest merged PR of each version (a re-ship is the
// newest). It also reads, for a release that is out, whether its merge-back landed: the tag's commit is in the work branch, which
// the next cut needs (`tag-outside-history`, lib/start.js). Reads GitHub only and changes nothing.

const { GitHubError } = require('./github');
const {
  ReleaseError, lineOf, parseTag, compareParts,
} = require('./release-git');
const { loadReaderConfig } = require('./reader-config');
const { YAML_FILE } = require('./repo-config');
const { presetOf, isHubKind } = require('./kinds');
const { TAG_PREFIX } = require('./resolve');
const { ownedByWorkflows } = require('./route');
const { signalOfTexts } = require('./tag-signal');
const { checkRunFinished } = require('./check-run');
const { FAILED, runUrl, oneLine } = require('./reship');

const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SHA = /^[0-9a-f]{40}$/;
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;
const WORKFLOWS = '.github/workflows';
const RUN_LINK = /\/actions\/runs\/([1-9][0-9]{0,19})\/job\//;
const MERGE_BACK_JOB = /merge-back/i;
const MAX_JOBS_NAMED = 5;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const sameRepo = (p, repo) => Boolean(p && p.head && p.head.repo) && same(p.head.repo.full_name, repo);
const listOf = (names) => (names.length > MAX_JOBS_NAMED ? `${names.slice(0, MAX_JOBS_NAMED).join(', ')} and ${names.length - MAX_JOBS_NAMED} more` : names.join(', '));

// The repo's config at its default branch when it turned the check on (`stuck.unfinished: true` on `.github/shipyard.yml`), else
// null. A file that is not valid, or is missing, is never opted in (the weekly report names an invalid file).
async function optedInConfig({ github, repo, defaultBranch }) {
  let loaded;
  try {
    loaded = await loadReaderConfig({ github, repo, ref: defaultBranch }, { warn: () => {}, legacy: 'skip' });
  } catch (e) {
    if (e instanceof GitHubError) throw e;
    if (e instanceof ReleaseError) return null;
    throw e;
  }
  if (loaded.file !== YAML_FILE) return null;
  const { config } = loaded;
  return config && config.stuck && config.stuck.unfinished === true ? config : null;
}

// The merged release PRs of the window, as the start reads them (`release/X.Y.Z` of the repo itself, into `main` or `main-<x.y>`),
// with the title `Release <tag>` as the re-ship's own read (lib/reship.js): the PRs of each version, newest merge first.
function groupsOf(repo, closed, now) {
  const byVersion = new Map();
  for (const p of closed || []) {
    const m = p && p.head ? RELEASE_HEAD.exec(String(p.head.ref)) : null;
    const mergedAt = Date.parse(p && p.merged_at);
    if (!m || !sameRepo(p, repo) || !p.base || lineOf(p.base.ref) === null || !SHA.test(String(p.merge_commit_sha))) continue;
    if (!Number.isFinite(mergedAt) || now - mergedAt > WINDOW_MS || p.title !== `Release ${TAG_PREFIX}${m[1]}`) continue;
    byVersion.set(m[1], [...(byVersion.get(m[1]) || []), p]);
  }
  const newestFirst = (a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at) || b.number - a.number;
  return [...byVersion.entries()]
    .map(([version, pulls]) => ({ version, tag: `${TAG_PREFIX}${version}`, pulls: pulls.sort(newestFirst) }))
    .sort((a, b) => Date.parse(b.pulls[0].merged_at) - Date.parse(a.pulls[0].merged_at) || (a.version < b.version ? -1 : 1));
}

// What the check runs of a commit say: how many there are, the names of those still going, and the failed ones with the Actions run
// each belongs to (each job of a run is a check run whose link names it, as lib/reship.js reads them).
async function checksOn(github, repo, sha) {
  const runs = await github.listCheckRuns(repo, sha);
  const running = [];
  const failed = [];
  for (const c of runs) {
    if (!c) continue;
    const name = oneLine(c.name || 'a job', 80);
    if (!checkRunFinished(c)) running.push(name);
    else if (FAILED.has(c.conclusion)) {
      const m = RUN_LINK.exec(String(c.details_url || c.html_url || ''));
      failed.push({ name, run: m ? Number(m[1]) : null });
    }
  }
  return { count: runs.filter(Boolean).length, running, failed };
}

// What the failed jobs say, with a link to the newest failed run: ` (ship-hook failed in <run link>)`; '' when none failed.
function failedText(repo, failed) {
  if (!failed.length) return '';
  const names = [...new Set(failed.map((f) => f.name))];
  const run = Math.max(0, ...failed.map((f) => f.run || 0));
  return `${listOf(names)} failed on the merge${run ? ` (${runUrl(repo, run)})` : ''}`;
}

// Whether the repo's tag waits for a person's `/shipped`, read as `tagWiring` does (lib/tag-signal.js) but from the workflow files at
// the merge commit through the API: a repo whose tag the router makes never waits for one; an own-tag repo (its `own` list, the kind's,
// or a workflow of its own that calls the published tag.yml) waits when its caller wires `/shipped` alone. A signal that cannot be told
// is not a person's step.
async function waitsForPerson({ github, repo, sha, config }) {
  const names = (await github.listFolder(repo, WORKFLOWS, sha)).filter((n) => /\.ya?ml$/.test(n)).sort();
  const texts = [];
  for (const name of names) {
    const text = await github.getFileText(repo, `${WORKFLOWS}/${name}`, sha);
    if (typeof text === 'string') texts.push(text);
  }
  const preset = presetOf(config.kind);
  const own = new Set([...(preset ? preset.own : []), ...(Array.isArray(config.own) ? config.own : []), ...ownedByWorkflows(texts)]);
  return own.has('tag') && signalOfTexts(texts) === 'shipped';
}

/**
 * The state of each merged release of a repo that opted in.
 *
 * @param {object} opts
 * @param {object} opts.github  the client (lib/github.js)
 * @param {string} opts.repo
 * @param {number} opts.now  ms since the epoch
 * @returns {Promise<null|{defaultBranch: string, versions: object[]}>} null when the repo has not opted in. Each version is
 *   `{ version, tag, pulls, state, reason, release, mergeBack }`: `pulls` its merged release PRs, newest first (the first is the one
 *   judged); `state` is `done`, `waiting` or `unfinished`; `reason` says why for the last two; `release` is `{ url }` for a done one
 *   with a Release (null: covered by a newer light release); `mergeBack`, for a done one, `{ landed, evidence, running, workBranch }`
 */
async function readUnfinished({ github, repo, now }) {
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) return null;
  const config = await optedInConfig({ github, repo, defaultBranch });
  if (!config) return null;

  const groups = groupsOf(repo, await github.listRecentClosedPulls(repo), now);
  if (!groups.length) return { defaultBranch, versions: [] };

  let openPulls = null;
  const opened = async () => {
    if (!openPulls) openPulls = (await github.listOpenPulls(repo)).filter((p) => p && p.head && p.head.ref);
    return openPulls;
  };
  let tags = null;
  const light = config.profile === 'light';
  const plugin = isHubKind(config.kind);

  const versions = [];
  for (const group of groups) {
    const { version, tag } = group;
    const [pull] = group.pulls;
    const sha = pull.merge_commit_sha;
    const done = (extra = {}) => ({ ...group, state: 'done', reason: null, release: null, mergeBack: null, ...extra });
    const look = async () => {
      const ref = await github.getTagRef(repo, tag);
      return { tagRef: ref, release: ref ? await github.getPublishedRelease(repo, tag) : null };
    };
    const out = async (found) => done({
      release: { url: found.release.url },
      mergeBack: await mergeBackOf({
        github, repo, tag, pull, defaultBranch, opened, now,
      }),
    });
    let { tagRef, release } = await look();
    if (tagRef && release) {
      versions.push(await out({ release }));
      continue;
    }
    // A light release whose deployment failed has no tag, and a later release is tagged: that tag holds its changes (lib/start.js).
    if (light && !tagRef) {
      tags = tags || await github.listTags(repo);
      const mine = version.split('.').map(Number);
      if (tags.map((t) => parseTag(t, TAG_PREFIX)).filter(Boolean).some((t) => compareParts(t.parts, mine) > 0)) {
        versions.push(done());
        continue;
      }
    }
    const waiting = (reason) => versions.push({
      ...group, state: 'waiting', reason, release: null, mergeBack: null,
    });
    // A re-ship under review.
    if ((await opened()).some((p) => p.head.ref === `release/${version}` && sameRepo(p, repo))) {
      waiting(`a release PR for ${tag} is open: a re-ship under review`);
      continue;
    }
    // Nothing on the merge commit is still running, and something has run on it.
    const checks = await checksOn(github, repo, sha);
    if (!checks.count) {
      waiting(`no job has appeared on the merge commit ${sha.slice(0, 7)} yet`);
      continue;
    }
    if (checks.running.length) {
      waiting(`${listOf([...new Set(checks.running)])} still running on the merge commit ${sha.slice(0, 7)}`);
      continue;
    }
    if (!tagRef) {
      if (plugin) {
        waiting(`${tag} has no tag yet: the hub tags a ${config.kind} on its own schedule`);
        continue;
      }
      if (await waitsForPerson({
        github, repo, sha, config,
      })) {
        waiting(`${tag} has no tag, and this repo's tag waits for a person to comment /shipped on the release PR`);
        continue;
      }
    }
    // The tag may have been made while the jobs were being read (they end after it): read it once more before naming a release.
    ({ tagRef, release } = await look());
    if (tagRef && release) {
      versions.push(await out({ release }));
      continue;
    }
    const failed = failedText(repo, checks.failed);
    let reason;
    if (tagRef) reason = `${tag} is tagged, but it has no published GitHub Release (none, or still a draft)${failed ? `; ${failed}` : ''}`;
    else if (failed) reason = `${tag} has no tag, and ${failed}`;
    else reason = `${tag} has no tag, though every job on the merge passed: run it again as a person (a run a bot re-ran skips the tag job)`;
    versions.push({
      ...group, state: 'unfinished', reason, release: null, mergeBack: null,
    });
  }
  return { defaultBranch, versions };
}

// Whether a release that is out had its merge-back land: the tag's commit is in the repo's work branch (its default branch), which the
// next cut needs. Only a release into `main` is judged (a patch's work branch is the one its cut recorded, which is not read here).
// `evidence` is why a merge-back that has not landed counts as failed: a merge-back job that failed on the merge commit, or a merge-back
// PR (the release branch into the work branch) left open for over an hour; with neither, it may not have started, and nothing is claimed.
// `landed` is null when GitHub cannot compare them.
async function mergeBackOf({
  github, repo, tag, pull, defaultBranch, opened, now,
}) {
  if (pull.base.ref !== 'main' || defaultBranch === 'main') return null;
  const status = await github.compareStatus(repo, tag, defaultBranch);
  const landed = status === null ? null : status === 'ahead' || status === 'identical';
  const out = {
    landed, evidence: null, running: false, workBranch: defaultBranch,
  };
  if (landed !== false) return out;
  const checks = await checksOn(github, repo, pull.merge_commit_sha);
  out.running = checks.running.length > 0;
  const job = checks.failed.find((f) => MERGE_BACK_JOB.test(f.name));
  if (job) {
    out.evidence = `the ${job.name} job failed on the merge${job.run ? ` (${runUrl(repo, job.run)})` : ''}`;
    return out;
  }
  const open = (await opened()).find((p) => sameRepo(p, repo) && p.head.ref === pull.base.ref && p.base && p.base.ref === defaultBranch
    && now - Date.parse(p.created_at) > HOUR_MS);
  if (open) out.evidence = `its merge-back PR #${open.number} is still open`;
  return out;
}

module.exports = {
  readUnfinished, optedInConfig, groupsOf, checksOn, waitsForPerson, mergeBackOf, WINDOW_MS,
};
