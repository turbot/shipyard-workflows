'use strict';

// `shipyard tag`: tags a release after the shipped signal. Reads the event ($GITHUB_EVENT_PATH):
//   - a `push` to main or main-<x.y> (the merge of a release PR), with the signal `ship-job` (the
//     repo's ship job ran first and its result is `--ship-result`) or `merge` (a Go library: the tag
//     is the publish),
//   - an `issue_comment` that starts `/shipped`, from a person with write access, on a release PR
//     that has merged (where steps after the merge are still done by hand). A comment runs on the
//     default branch, which the `release` environment refuses, so this run holds no release token:
//     it checks the comment and starts the caller's workflow on the PR's base branch
//     (`workflow_dispatch`, inputs `pr` and `comment`), or
//   - that `workflow_dispatch`: it reads the comment again from GitHub, checks it as before, and tags.
// Then it makes an annotated tag at the merge commit, as the release App, and with `--floating-major`
// moves the floating major tag (`v1`). Then it makes the GitHub Release at the tag (its body the
// release notes, else the CHANGELOG section; with `--assets`, as a draft that gets the caller's files and is then published)
// and one "Shipped" comment on the release PR, each once. The release PR is read
// from GitHub, never from the event.
// Exit 0 when tagged (or already tagged, or the tag run started, or the event is not one to tag), 1
// when refused (no tag), 2 when it could not run (a failed call is run again, and only what is left
// is done).
//
// The central tag (`--repo <owner>/<name> --pr <n> --area <area> --kind <kind>`, docs/release-hub.md): turbot/shipyard's
// `hub-release` workflow tags a hub plugin's merged release PR from outside the repo, given only its repo and number, with no
// event. It refuses a repo of another area or kind, and a PR that did not merge into that repo's `main`, then makes what the
// push's tag makes (the annotated tag at the merge commit, the GitHub Release, the Shipped comment) and the merge-back by
// auto-merge, in that order, stopping at the first that fails. Each is made once: a run again finishes what is left. A repo whose
// `main` says `tag.githubRelease: draft` gets a draft Release, which its own workflow on the tag publishes.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, readJson } = require('./release-args');
const { lineOf } = require('./release-check');
const { loadAssets, checkArtifactName } = require('./tag-assets');
const { loadReaderConfig, settingsOf } = require('./reader-config');
const { openersAt: readOpenersAt } = require('./reader-openers');
const { openersFor, parseIds } = require('./openers');
const { currentOf } = require('./shipyard-version');
const { dispatchInputs } = require('./dispatch-inputs');
const { KINDS } = require('./config');
const { kindList } = require('./kinds');
const { checkHubRepo, RELEASE_BASE } = require('./hub-due');
const { workBranchOf, checkWorkBranch, mergeBack } = require('./merge-back');
const {
  releaseOf, releaseOfPull, releaseOfPush, makeReleaseTag, moveFloatingMajor, makeGitHubRelease, makeDraftRelease, postShippedComment, releasePageOf, isShippedComment, isBot, isReleaseHead, loginText, show, short, WRITE_ACCESS,
} = require('./tag');

const USAGE = 'usage: shipyard tag [--automation-ids <id,id>] [--automation-logins <a,b>] [--area <release_area>] [--default-branch <name>] [--signal ship-job|merge] [--ship-result <result>] [--tag-prefix <prefix>] [--floating-major] [--product <name>] [--changelog <path>] [--assets <artifact> --assets-dir <dir> [--assets-run-id <run>] [--assets-failed]] [--event <event.json>]';
// The central tag's usage, documented with the hub's other central steps in docs/release-hub.md.
const CENTRAL_USAGE = 'usage: shipyard tag --repo <owner>/<name> --pr <number> --area <release_area> --kind <kind> [--merge-back auto] [--tag-prefix <prefix>] [--changelog <path>]';
const FLAGS = {
  '--event': 'event', '--tag-prefix': 'tagPrefix', '--automation-logins': 'automationLogins', '--automation-ids': 'automationIds', '--signal': 'signal', '--ship-result': 'shipResult', '--product': 'product', '--changelog': 'changelog', '--assets': 'assets', '--assets-dir': 'assetsDir', '--assets-run-id': 'assetsRunId',
  '--area': 'area', '--default-branch': 'defaultBranch',
  '--repo': 'repo', '--pr': 'pr', '--kind': 'kind', '--merge-back': 'mergeBack',
};
// The central tag's own flags: none of them means anything to a tag read from an event.
const CENTRAL_ONLY = { pr: '--pr', kind: '--kind', mergeBack: '--merge-back' };
// What the central tag's message says shipped it: the merge, as for a Go library, made from turbot/shipyard.
const CENTRAL_SIGNAL = 'the merge (a hub plugin: turbot/shipyard\'s hub-release tags it, and the tag starts its publish)';
// A mod has no publish of its own: its tag is the release.
const CENTRAL_MOD_SIGNAL = 'the merge (a hub mod: turbot/shipyard\'s hub-release tags it, and the tag is the release)';
const SWITCHES = { '--floating-major': 'floatingMajor', '--assets-failed': 'assetsFailed' };
const SIGNALS = { 'ship-job': "the repo's ship job passed", merge: 'the merge (a library: the tag is the publish)' };

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
const positive = (value) => (/^[1-9][0-9]{0,15}$/.test(String(value ?? '')) ? Number(value) : null);
const HOW = 'docs/release-tag.md';

// The accounts that open release PRs need no flag: with none, Shipyard trusts its own by user ID (lib/openers.js). A caller on
// repo with no shipyard.yml that names accounts with `--automation-ids`, or by login with `--automation-logins` (kept for the callers that
// pass it), trusts exactly those.
function checkOptions(opts) {
  if (!/^[A-Za-z0-9._-]*$/.test(opts.tagPrefix)) throw new ReleaseError(`--tag-prefix ${show(opts.tagPrefix)} is not a tag prefix`);
  if (!Object.hasOwn(SIGNALS, opts.signal)) throw new ReleaseError(`--signal must be ship-job or merge, not ${show(opts.signal, 40)}`);
  parseIds(opts.automationIds);
  if (/[\r\n]/.test(opts.product || '')) throw new ReleaseError('--product is one line');
  if (!/^[A-Za-z0-9._/-]+$/.test(opts.changelog) || opts.changelog.startsWith('-') || opts.changelog.startsWith('/') || opts.changelog.split('/').includes('..')) {
    throw new ReleaseError(`--changelog must be a path inside the repo, not ${show(opts.changelog)}`);
  }
  if (opts.assetsFailed && !opts.assets) throw new ReleaseError('--assets-failed goes with --assets');
  if (Boolean(opts.assets) !== Boolean(opts.assetsDir)) throw new ReleaseError('--assets (the artifact\'s name) and --assets-dir (the folder it was downloaded into) go together');
  if (opts.assets) checkArtifactName(opts.assets);
  if (opts.assetsRunId) {
    if (!/^[1-9][0-9]{0,15}$/.test(opts.assetsRunId)) throw new ReleaseError(`--assets-run-id ${show(opts.assetsRunId, 40)} is not a run id: it is the number of a run`);
    if (!opts.assets) throw new ReleaseError(`--assets-run-id ${opts.assetsRunId} names a run, but --assets names no artifact to download from it`);
  }
  if (opts.assetsDir && (opts.assetsDir.startsWith('-') || /[\r\n\0]/.test(opts.assetsDir))) throw new ReleaseError(`--assets-dir must be a folder, not ${show(opts.assetsDir)}`);
  if (opts.signal === 'merge' && opts.shipResult) throw new ReleaseError('--ship-result goes with the ship-job signal, not merge');
}

// The run `--assets-run-id` names, read from GitHub and never taken on a caller's word: the files of a tag are a build of the
// release's own merge commit on the PR's base branch, in this repo's own run (not a fork's). A run GitHub does not have is
// refused too. The run need not be finished: its artifact is what the download reads (docs/release-tag.md).
async function checkAssetsRun({ github, repo, runId, release }) {
  const name = `run ${runId}`;
  const lower = (x) => String(x || '').toLowerCase();
  const of = (x) => lower(x && x.full_name);
  const run = await github.getWorkflowRun(repo, runId);
  if (!run) throw new Refusal(`${name}, the run the release's files are of, is not a run of ${repo}. This run changed nothing`);
  if (of(run.repository) !== lower(repo) || (run.head_repository && of(run.head_repository) !== lower(repo))) {
    throw new Refusal(`${name} is not a run of ${repo}'s own branches: a fork's run is never the files of a release. This run changed nothing`);
  }
  if (run.head_sha !== release.sha) {
    throw new Refusal(`${name} is of ${short(run.head_sha || '')}, not ${short(release.sha)}, the merge commit of release PR #${release.number}: the files of a release are a build of that commit. This run changed nothing`);
  }
  if (run.head_branch !== release.base) {
    throw new Refusal(`${name} ran on ${show(run.head_branch || 'no branch', 60)}, not on ${show(release.base, 60)}, the branch release PR #${release.number} went into. This run changed nothing`);
  }
}

// The `pr` and `comment` a dispatch of the fixed release file carries in `args`. A dispatch of another action, or args that are
// not one JSON object, holds neither, and the message after this says so.
function shippedArgs(inputs) {
  if (inputs.action !== 'shipped') return {};
  try {
    const args = JSON.parse(inputs.args || '{}');
    return args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  } catch {
    return {};
  }
}

// What the event asks for: a push to a release branch, a `/shipped` comment, the run a `/shipped`
// started, or why it is not ours.
function targetOf(event) {
  if (!event || typeof event !== 'object') throw new ReleaseError('the event is not a JSON object');
  if (event.issue && event.comment) {
    if (event.action !== 'created') return { skip: `the comment was ${String(event.action).slice(0, 20)}, and only a new comment is a signal` };
    if (!event.issue.pull_request) return { skip: 'the comment is on an issue, not a PR' };
    if (!isShippedComment(event.comment.body)) return { skip: 'the comment does not start with /shipped' };
    if (!Number.isInteger(event.issue.number)) throw new ReleaseError('the event has no PR number');
    if (!positive(event.comment.id)) throw new ReleaseError('the event has no comment ID');
    return { kind: 'comment', number: event.issue.number, comment: event.comment };
  }
  // A workflow_dispatch event names its workflow and carries its inputs, and has no `after`.
  if (typeof event.workflow === 'string' && typeof event.ref === 'string' && event.after === undefined) {
    const inputs = event.inputs && typeof event.inputs === 'object' ? event.inputs : {};
    // The fixed `shipyard-release.yml` takes `action` and `args` (one JSON object) instead of the caller's own `pr` and
    // `comment`: a `/shipped` it starts is the action `shipped` with `{"pr":12,"comment":345}` (lib/dispatch-inputs.js).
    const given = inputs.action === undefined && inputs.args === undefined ? inputs : shippedArgs(inputs);
    const number = positive(given.pr);
    const commentId = positive(given.comment);
    if (!number || !commentId) {
      throw new ReleaseError(`the run has no pr and comment inputs: a /shipped comment starts it with both, the release PR's number and the comment's ID (${HOW})`);
    }
    if (!event.ref.startsWith('refs/heads/')) throw new ReleaseError(`the run is on ${show(event.ref, 60)}, not a branch`);
    return { kind: 'dispatch', number, commentId, branch: event.ref.slice('refs/heads/'.length) };
  }
  if (typeof event.ref === 'string' && typeof event.after === 'string') {
    const branch = event.ref.replace(/^refs\/heads\//, '');
    if (!event.ref.startsWith('refs/heads/') || lineOf(branch) === null) return { skip: `${show(event.ref, 60)} is not main or main-<version>` };
    if (event.deleted || !/^[0-9a-f]{40}$/.test(event.after)) return { skip: 'the push deleted the branch' };
    return { kind: 'push', branch, sha: event.after };
  }
  throw new ReleaseError('not a push, a comment or a workflow_dispatch event');
}

// The checks a `/shipped` comment passes, on the comment and the PR as GitHub holds them: a person
// (not a bot) with write access wrote it, after the PR merged. Returns the signal for the tag message.
async function checkShipped(github, repo, pr, comment) {
  const who = comment.user;
  if (isBot(who)) throw new Refusal(`/shipped on #${pr.number} is from ${show(who && who.login, 40)}, which is a bot: only a person with write access gives the signal`);
  const permission = await github.collaboratorPermission(repo, who.login);
  if (!WRITE_ACCESS.has(permission)) throw new Refusal(`/shipped on #${pr.number} is from ${show(who.login, 40)}, who has ${show(permission, 20)} access: it takes write access`);
  if (!pr.merged_at) throw new Refusal(`/shipped on #${pr.number} came before the PR merged: say it again once the steps after the merge are done`);
  if (!(Date.parse(comment.created_at) >= Date.parse(pr.merged_at))) {
    throw new Refusal(`/shipped on #${pr.number} was written before the PR merged: say it again once the steps after the merge are done`);
  }
  return `/shipped by ${loginText(who.login)}`;
}

// The caller's own workflow file, which the `/shipped` check starts again on the release PR's base
// branch. In a called workflow GITHUB_WORKFLOW_REF names the caller's workflow:
// `<owner>/<repo>/.github/workflows/<file>@<ref>`.
function callerWorkflowOf(workflowRef, repo) {
  const m = /^([^/]+\/[^/]+)\/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)@/.exec(String(workflowRef || ''));
  if (!m || m[1].toLowerCase() !== repo.toLowerCase()) {
    throw new ReleaseError(`cannot tell which workflow to start: GITHUB_WORKFLOW_REF is ${show(workflowRef)}, not a workflow of ${repo}`);
  }
  return m[2];
}

// A comment's `issue_url` names the issue or PR it is on.
const isCommentOn = (comment, repo, number) => String(comment.issue_url || '').toLowerCase().endsWith(`/repos/${repo.toLowerCase()}/issues/${number}`);

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, {
      tagPrefix: 'v', signal: 'ship-job', product: '', changelog: 'CHANGELOG.md', assets: '', assetsDir: '', assetsRunId: '',
    }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n${CENTRAL_USAGE}\n\nSee docs/release-tag.md for the signals, the tag and the floating major tag, and docs/release-hub.md for the central tag (--repo).\n`);
      return 0;
    }
    checkOptions(opts);
    if (opts.repo !== undefined) {
      return await runCentral({
        opts, env, io, out, err, say,
      });
    }
    for (const [key, flag] of Object.entries(CENTRAL_ONLY)) {
      if (opts[key] !== undefined) throw new ReleaseError(`${flag} goes with --repo: it is the central tag's (docs/release-hub.md)`);
    }
    const eventPath = opts.event || env.GITHUB_EVENT_PATH;
    if (!eventPath) throw new ReleaseError('no event: set GITHUB_EVENT_PATH or pass --event');
    const event = readJson(eventPath, 'event');
    const repo = env.GITHUB_REPOSITORY || (event.repository && event.repository.full_name);
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('no repo: set GITHUB_REPOSITORY');

    const target = targetOf(event);
    if (target.skip) {
      say(`Tag skipped: ${target.skip}.`);
      return 0;
    }
    // Two tokens: the job's own reads the PR and the tags; the release App's only writes them. A
    // `/shipped` comment runs with no release token: it only checks and starts the tag run.
    const apiUrl = env.GITHUB_API_URL;
    const github = io.github || createClient({ token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl, sleep: io.sleep });
    const prefix = opts.tagPrefix;
    // The accounts that may open a release PR, from the repo's config at the commit the event names: on shipyard.yml
    // Shipyard's own, by ID (a flag the caller gives is ignored, with a warning), else exactly the accounts the flags name, or
    // Shipyard's own when they name none.
    const openersAt = (sha) => readOpenersAt({
      github, repo, ref: sha, area: opts.area, defaultBranch: opts.defaultBranch, logins: list(opts.automationLogins), ids: opts.automationIds, warn: (line) => err.write(`${line}\n`),
    });
    // The Shipyard that runs: a release cut two or more minor versions before it is refused (lib/shipyard-version.js).
    const current = currentOf(io);
    if (target.kind === 'comment') {
      return await startTagRun({
        github, repo, target, prefix, openersAt, env, say,
      });
    }
    if (!io.releaser && !env.RELEASE_TOKEN) throw new ReleaseError(`no release token: set RELEASE_TOKEN to the release App's token, which the tag workflow makes in the release environment (docs/release-apps.md)`);
    const releaser = io.releaser || createClient({ token: env.RELEASE_TOKEN, apiUrl, sleep: io.sleep });

    let release;
    let signal;
    // The openers, read once for this run (below) and passed to every call that checks or posts as the automation.
    let openers;
    if (target.kind === 'push') {
      if (opts.signal === 'ship-job' && !opts.shipResult) {
        throw new ReleaseError('--ship-result is required with the ship-job signal on a push: pass the ship job\'s own result, so a failed ship can never be tagged');
      }
      // The config is read at the pushed commit, the release PR's merge commit, before the opener check.
      openers = await openersAt(target.sha);
      // The one answer to "is this push a release merge" (lib/tag.js). A failed ship is refused once
      // the release PR is found, before it is read.
      const found = await releaseOfPush({
        github,
        repo,
        branch: target.branch,
        sha: target.sha,
        prefix,
        openers,
        current,
        beforeRead: (number) => {
          if (opts.signal === 'ship-job' && opts.shipResult !== 'success') {
            throw new Refusal(`the ship job's result is ${show(opts.shipResult, 40)}, not success, so release PR #${number} is not tagged. Run the ship job again: the tag follows its pass`);
          }
        },
      });
      if (found.skip) {
        say(`Tag skipped: ${found.skip}.`);
        return 0;
      }
      release = found.release;
      signal = SIGNALS[opts.signal];
    } else {
      // The run a `/shipped` started. Whoever started it, the comment is read again from GitHub and
      // must still pass every check, and the run must be on the release PR's own base branch.
      const pr = await github.getPull(repo, target.number);
      const base = pr.base && pr.base.ref;
      if (base !== target.branch) {
        throw new Refusal(`#${pr.number} went into ${show(base, 40)}, and its tag is made by a run on that branch, not on ${show(target.branch, 40)}`);
      }
      const comment = await github.getIssueComment(repo, target.commentId);
      if (!comment || !isCommentOn(comment, repo, pr.number)) throw new Refusal(`comment ${target.commentId} is not a comment on #${pr.number}`);
      if (!isShippedComment(comment.body)) throw new Refusal(`comment ${target.commentId} on #${pr.number} does not start with /shipped`);
      signal = await checkShipped(github, repo, pr, comment);
      openers = await openersAt(pr.merge_commit_sha);
      release = await releaseOfPull({
        github, repo, pr, prefix, openers, sha: null, current,
      });
    }

    // The release's files, read before the tag is made: a release that cannot carry them is never
    // tagged. A Release already published needs none (and could take none), so a run again after the
    // artifact has expired still finishes what is left.
    let files = null;
    if (opts.assets && !(await github.getRelease(repo, release.tag))) {
      // A download that failed may have left some of the files: a release is never tagged on part of them.
      if (opts.assetsFailed) {
        throw new Refusal(`the download of the artifact ${show(opts.assets, 60)}${opts.assetsRunId ? ` of run ${opts.assetsRunId}` : ''} failed, so the files may be missing or short. Run the job again once the artifact is there (docs/release-tag.md). This run changed nothing`);
      }
      if (opts.assetsRunId) await checkAssetsRun({ github, repo, runId: opts.assetsRunId, release });
      files = loadAssets({ dir: opts.assetsDir, name: opts.assets, runId: opts.assetsRunId });
    }
    const made = await makeReleaseTag({
      github, releaser, repo, release, signal,
    });
    const lines = [made === 'created'
      ? `Tagged ${release.tag} at ${short(release.sha)} (annotated; release PR #${release.number}; ${signal}).`
      : `${release.tag} is already tagged at ${short(release.sha)}: left as it is.`];
    if (opts.floatingMajor) {
      const f = await moveFloatingMajor({
        github, releaser, repo, prefix, release,
      });
      lines.push({
        created: `${f.name} created at ${short(f.to)}.`,
        moved: `${f.name} moved from ${short(f.from || '')} to ${short(f.to)}.`,
        unchanged: `${f.name} already at ${short(f.to)}.`,
        left: `${f.name} left where it is: ${f.why}.`,
      }[f.action]);
    }

    // The outputs follow the tag. Each is made once; one that fails fails the job, and a run again makes what is missing.
    let shipped;
    let shippedUrl;
    try {
      const gitHubRelease = await makeGitHubRelease({
        github, releaser, repo, prefix, release, changelog: opts.changelog, assets: files,
      });
      lines.push(gitHubRelease.action === 'created'
        ? `GitHub Release ${release.tag} made: ${gitHubRelease.url}`
        : `GitHub Release ${release.tag} already exists: left as it is.`);
      if (gitHubRelease.files) {
        const kept = gitHubRelease.files.filter((f) => !gitHubRelease.uploaded.includes(f));
        lines.push(`Files on the Release: ${gitHubRelease.files.join(', ')}${kept.length ? ` (${kept.length} already on the draft: ${kept.join(', ')})` : ''}.`);
      }
      shippedUrl = gitHubRelease.url;
      shipped = await postShippedComment({
        github, releaser, repo, release, url: gitHubRelease.url, openers,
      });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new GitHubError(`${release.tag} is tagged, but ${e.message}. The release App's token needs contents write (for the Release) and pull-requests write (for the comment). Run the job again: it makes only what is left`, e.status);
    }
    lines.push(shipped === 'created'
      ? `Shipped comment posted on #${release.number}.`
      : `Shipped comment already on #${release.number}: left as it is.`);
    for (const r of release.reships) {
      let done;
      try {
        done = await postShippedComment({
          github, releaser, repo, release, url: shippedUrl, openers, number: r.releasePr, via: release.number,
        });
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        throw new GitHubError(`${release.tag} is tagged, but the Shipped comment on #${r.releasePr}, the release PR this re-ships, failed: ${e.message}. Run the job again: it makes only what is left`, e.status);
      }
      lines.push(done === 'created'
        ? `Shipped comment posted on #${r.releasePr}, the release PR this re-ships.`
        : `Shipped comment already on #${r.releasePr}: left as it is.`);
    }
    for (const l of lines) say(l);
    summary(env, `### Tag\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
    // The workflow's merge-back step runs only for a release that is tagged: it reads this.
    output(env, `tag=${release.tag}\n`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      out.write(`::error title=Tag::${escapeData(e.message)}\n`);
      err.write(`shipyard tag: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    out.write(`::error title=Tag::${escapeData(e.message)}\n`);
    err.write(`shipyard tag: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no))/.test(e.message)) err.write(`${USAGE}\n${CENTRAL_USAGE}\n`);
    return 2;
  }
}

// The central tag (docs/release-hub.md): the merged release PR `--pr` of `--repo`, read from GitHub, is the whole of what is tagged.
// Nothing comes from an event or from the repo's code. Two tokens, never mixed: GITHUB_TOKEN reads, RELEASE_TOKEN (the hub App's,
// for that one repo) makes the tag, the Release, the comment and the merge-back PR. Every refusal comes before the first write.
async function runCentral({
  opts, env, io, out, err, say,
}) {
  const repo = opts.repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new ReleaseError('--repo must be a repo, as <owner>/<name>');
  const number = positive(opts.pr);
  if (!number) throw new ReleaseError('--repo needs --pr, the number of the merged release PR to tag');
  if (!opts.area || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.area)) throw new ReleaseError('--repo needs --area, the release area the repo must be in');
  if (!opts.kind || !kindList(opts.kind)) throw new ReleaseError(`--repo needs --kind, the kind the repo's config on ${RELEASE_BASE} must say (one of ${KINDS.join(', ')}, or several joined by commas)`);
  const mergeBackMode = opts.mergeBack === undefined ? 'auto' : opts.mergeBack;
  if (mergeBackMode !== 'auto') throw new ReleaseError(`--merge-back takes auto (open the merge-back PR and turn on auto-merge, waiting for nothing), not ${show(mergeBackMode, 20)}`);
  for (const [key, flag] of [['event', '--event'], ['shipResult', '--ship-result'], ['assets', '--assets'], ['floatingMajor', '--floating-major'], ['defaultBranch', '--default-branch']]) {
    if (opts[key]) throw new ReleaseError(`${flag} does not go with --repo: the central tag reads the merged release PR alone`);
  }
  if (opts.signal !== 'ship-job') throw new ReleaseError('--signal does not go with --repo: the central tag\'s signal is the merge');
  const readToken = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!io.github && !readToken) throw new ReleaseError('the central tag needs GITHUB_TOKEN, to read the release PR');
  if (!io.releaser && !env.RELEASE_TOKEN) throw new ReleaseError('the central tag needs RELEASE_TOKEN, the hub App\'s token for this repo, to make the tag');
  if (!io.github && !io.releaser && readToken === env.RELEASE_TOKEN) throw new ReleaseError('RELEASE_TOKEN must be the hub App\'s writing token, not the one that reads the PR');
  const apiUrl = env.GITHUB_API_URL;
  const github = io.github || createClient({ token: readToken, apiUrl, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });
  const releaser = io.releaser || createClient({ token: env.RELEASE_TOKEN, apiUrl, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });
  const warn = (line) => err.write(`${line}\n`);
  const prefix = opts.tagPrefix;

  // The repo: of the area, and of the kind on its `main`. Then the PR: merged into that `main`, and every check the push's tag makes.
  const facts = await checkHubRepo({
    github, repo, area: opts.area, kind: opts.kind, warn,
  });
  const pr = await github.getPull(repo, number);
  if (!pr || !pr.merged_at) throw new Refusal(`#${number} of ${repo} is not merged: there is nothing to tag`);
  const base = pr.base && pr.base.ref;
  if (base !== RELEASE_BASE) throw new Refusal(`#${number} of ${repo} went into ${show(base, 40)}, not ${RELEASE_BASE}: the central tag tags only a release merged into ${RELEASE_BASE}`);
  // The openers of a repo on shipyard.yml (the kind check found one): Shipyard's own accounts, by ID (lib/openers.js).
  const loaded = await loadReaderConfig({ github, repo, ref: RELEASE_BASE }, { warn });
  const settings = await settingsOf(loaded, {
    repo, area: opts.area, defaultBranch: facts.defaultBranch, github, warn,
  });
  const openers = openersFor({
    settings, logins: list(opts.automationLogins), ids: parseIds(opts.automationIds), warn,
  });
  const release = await releaseOfPull({
    github, repo, pr, prefix, openers, sha: null, current: currentOf(io),
  });
  // `tag.githubRelease: draft` on the repo's `main`: the Release is made as a draft, for the repo's own workflow to publish. Any
  // other value, or none, makes it published as ever (a value the config check refuses is left out of the config).
  const draftRelease = Boolean(settings && settings.tag && typeof settings.tag === 'object' && settings.tag.githubRelease === 'draft');

  const centralSignal = facts && facts.kind === 'mod' ? CENTRAL_MOD_SIGNAL : CENTRAL_SIGNAL;
  const lines = [];
  // Every line said so far, and the summary, also when a later step fails: a run again shows where it stopped.
  const flush = () => {
    for (const l of lines.splice(0)) say(l);
  };
  try {
    const made = await makeReleaseTag({
      github, releaser, repo, release, signal: centralSignal,
    });
    lines.push(made === 'created'
      ? `Tagged ${release.tag} at ${short(release.sha)} in ${repo} (annotated; release PR #${release.number}; ${centralSignal}).`
      : `${release.tag} is already tagged at ${short(release.sha)} in ${repo}: left as it is.`);
    let shippedUrl;
    try {
      if (draftRelease) {
        // `tag.githubRelease: draft`: the Release is made as a draft, and the repo's own workflow on the tag adds its files and
        // publishes it. The comment links the tag's release page, never the draft's own link.
        const drafted = await makeDraftRelease({
          github, releaser, repo, release, changelog: opts.changelog,
        });
        lines.push({
          drafted: `GitHub Release ${release.tag} made as a draft: the repo's own workflow on the tag publishes it.`,
          'draft-exists': `GitHub Release ${release.tag} is already a draft: left as it is.`,
          exists: `GitHub Release ${release.tag} already exists: left as it is.`,
        }[drafted.action]);
        shippedUrl = releasePageOf(repo, release.tag);
      } else {
        const gitHubRelease = await makeGitHubRelease({
          github, releaser, repo, prefix, release, changelog: opts.changelog,
        });
        lines.push(gitHubRelease.action === 'created'
          ? `GitHub Release ${release.tag} made: ${gitHubRelease.url}`
          : `GitHub Release ${release.tag} already exists: left as it is.`);
        shippedUrl = gitHubRelease.url;
      }
      const shipped = await postShippedComment({
        github, releaser, repo, release, url: shippedUrl, openers,
      });
      lines.push(shipped === 'created' ? `Shipped comment posted on #${release.number}.` : `Shipped comment already on #${release.number}: left as it is.`);
      for (const r of release.reships) {
        const done = await postShippedComment({
          github, releaser, repo, release, url: shippedUrl, openers, number: r.releasePr, via: release.number,
        });
        lines.push(done === 'created' ? `Shipped comment posted on #${r.releasePr}, the release PR this re-ships.` : `Shipped comment already on #${r.releasePr}: left as it is.`);
      }
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new GitHubError(`${release.tag} is tagged, but ${e.message}. The hub App's token needs contents write (for the Release) and pull-requests write (for the comment). Run it again: it makes only what is left`, e.status);
    }
    // The merge-back, last: an open merge-back PR means every step before it was made.
    const into = await workBranchOf(github, repo, pr.head.sha, release.tag);
    checkWorkBranch(into, release);
    const back = await mergeBack({
      github, writer: releaser, repo, release, into, auto: true,
    });
    if (back.warning) out.write(`::warning title=Merge-back::${escapeData(back.warning)}\n`);
    lines.push({
      already: `${release.tag}'s commit ${short(release.sha)} is already in ${into}: nothing to merge back.`,
      merged: `${release.base} merged back into ${into} by #${back.number}, with a merge commit.`,
      'auto-merge': `Merge-back #${back.number}${back.opened ? '' : ' (found open)'} (${release.base} into ${into}) has auto-merge on, with a merge commit: GitHub merges it once the checks ${into} requires pass.`,
      'left-open': `Merge-back ${back.warning}.`,
    }[back.action]);
  } finally {
    const said = [...lines];
    flush();
    if (said.length) summary(env, `### Tag\n\n${said.map((l) => `- ${l}`).join('\n')}\n`);
  }
  output(env, `tag=${release.tag}\n`);
  return 0;
}

// A `/shipped` comment, in a run with no release token: checks the comment and the release PR, then
// starts the caller's workflow on the PR's base branch, where the tag job can reach the release App.
// `workflow` is the file to start; without it, the caller's own workflow, named by GITHUB_WORKFLOW_REF. `shipyard comment`
// (pr.yml, whose caller is `shipyard-pr.yml`) names `shipyard-release.yml`, the file that holds the tag flow.
async function startTagRun({
  github, repo, target, prefix, openersAt, env, say, workflow = null,
}) {
  const pr = await github.getPull(repo, target.number);
  if (!isReleaseHead(pr.head && pr.head.ref) || !pr.base || lineOf(pr.base.ref) === null) {
    say(`Tag skipped: #${pr.number} is not a release PR.`);
    return 0;
  }
  const signal = await checkShipped(github, repo, pr, target.comment);
  const release = releaseOf(pr, { repo, prefix, openers: await openersAt(pr.merge_commit_sha) });
  const started = workflow || callerWorkflowOf(env.GITHUB_WORKFLOW_REF, repo);
  try {
    await github.dispatchWorkflow(repo, started, release.base, dispatchInputs(started, 'shipped', { pr: Number(release.number), comment: Number(target.comment.id) }, { pr: String(release.number), comment: String(target.comment.id) }));
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    throw new GitHubError(`${signal} on #${release.number} checks out, but ${started} could not be started on ${release.base}: ${e.message}. The calling job grants actions: write, and ${started} on ${release.base} takes workflow_dispatch with the inputs pr and comment, or action and args for shipyard-release.yml (${HOW}). Run the job again`, e.status);
  }
  const line = `${signal} on #${release.number} checks out: started ${started} on ${release.base}, which tags ${release.tag} in the release environment.`;
  say(line);
  summary(env, `### Tag\n\n- ${line}\n`);
  return 0;
}

function summary(env, text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  } catch {
    // the summary is a courtesy; the tag and the exit code are the result
  }
}

// A step output for the workflow's later steps. Failing to write it only skips them: the tag is made.
function output(env, text) {
  if (!env.GITHUB_OUTPUT) return;
  try {
    fs.appendFileSync(env.GITHUB_OUTPUT, text);
  } catch {
    // the later steps then do not run; the tag and the exit code are the result
  }
}

module.exports = {
  run, USAGE, CENTRAL_USAGE, targetOf, callerWorkflowOf, startTagRun,
};
