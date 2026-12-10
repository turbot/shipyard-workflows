'use strict';

// Every commit Shipyard writes goes through GitHub's git data API (blob, tree, commit, ref), never a
// local `git commit` and `git push`. A commit the API makes with a job's token carries no author or
// committer of ours, so GitHub makes it as the token's own identity and signs it: a repo that requires
// signed commits on its release branch and on its base accepts it. A local commit is unsigned.
//
// The three steps are kept apart so a caller can make every commit, and check everything it needs to,
// before the branch moves: the objects `commitChain` makes belong to no branch, so a failure part-way
// leaves nothing on any ref.
//
// Who moves the branch (`--branch-by`, #929): `token`, the default, writes the ref with the same job token that made the commits;
// `app` writes no ref at all. The cut then hands back the request of lib/release-branch.js (`{ repo, branch, commit, mode, from }`),
// written as `release-branch.json` beside the cut's other files, and the area's release App places the ref from `main`. The commits are
// the job token's either way, so GitHub still signs them.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Refusal, ReleaseError, git } = require('./release-git');
const { parseRequest, REQUEST_FILE } = require('./release-branch');

// Who writes a release branch's ref: the job token that made its commits, or the area's release App through a request.
const BRANCH_BY = Object.freeze(['token', 'app']);

// A tree entry that writes text, with its content in the request.
const textEntry = (filePath, text) => ({
  path: filePath, mode: '100644', type: 'blob', content: text,
});

// The tree a commit of this checkout holds. The remote holds the same commit, so it holds the same tree.
const treeOf = (dir, commit) => git(dir, ['rev-parse', '--verify', `${commit}^{tree}`]).trim();

/**
 * Makes `steps` as commits, each on the one before, the first on `parent`. A step is
 * `{ message, entries }`: the entries change the tree of the commit before it (`createTree` with a base tree);
 * a step with no entries is a commit on that same tree.
 * Returns the last commit and the commit of every step. Makes no ref.
 */
async function commitChain({
  github, repo, parent, baseTree, steps,
}) {
  let at = parent;
  let tree = baseTree;
  const commits = [];
  for (const step of steps) {
    // A step with no entries changes no file: its commit is on the tree it has, and no tree is made.
    if (step.entries.length) tree = await github.createTree(repo, step.entries, { baseTree: tree });
    at = await github.createCommit(repo, { message: step.message, tree, parents: [at] });
    commits.push(at);
  }
  return { commit: at, commits };
}

/**
 * Puts `branch` on `commit`: a new branch, or, for a re-ship only, the branch of the version it finishes again. A cut passes
 * `replace: false`: it uses up its number, so a branch that exists is refused, never replaced. A branch that exists is
 * replaced only when it is at a commit this checkout has already seen on a remote (`refs/remotes/*`): one
 * that appeared, or moved, since was never vetted, and is never overwritten. A new ref is made by the API,
 * which refuses to make one that exists, so a branch that appears between the read and the write is not
 * overwritten. Replacing a branch has no lease (the API cannot say "only if it is still at this commit"), so one
 * that moves between the read and the write is overwritten: a window of one request.
 *
 * With `by: 'app'` it reads and refuses exactly as above and writes no ref: it returns the request for the release App
 * (lib/release-branch.js), `create` with `from: null` for a branch that is not there, `replace` from the tip this checkout saw for
 * one that is. The window between this read and the App's write is closed by the placer, which reads the ref again and refuses a
 * `create` whose branch appeared, or a `replace` whose branch is no longer at `from`: so the App's write has the lease the job
 * token's replace lacks. With `by: 'token'` it returns null.
 */
async function placeBranch({
  github, repo, dir, branch, commit, replace = true, by = 'token',
}) {
  if (!BRANCH_BY.includes(by)) throw new ReleaseError(`--branch-by must be ${BRANCH_BY.join(' or ')}, not ${JSON.stringify(String(by).slice(0, 40))}`);
  const before = await github.getRefSha(repo, `heads/${branch}`);
  if (before === null) {
    if (by === 'app') return branchRequest({ repo, branch, commit, mode: 'create', from: null });
    await github.createBranch(repo, branch, commit);
    return null;
  }
  // A cut makes only a branch nobody has made: a number it found free and that is now on the remote was taken meanwhile.
  if (!replace) {
    throw new Refusal(`${branch} appeared on the remote (${before.slice(0, 7)}) since the cut found its number free: a cut never replaces a branch, so nothing was written; cut again`);
  }
  const seen = git(dir, ['for-each-ref', '--format=%(objectname)', `refs/remotes/*/${branch}`]).split('\n').map((l) => l.trim()).filter(Boolean);
  if (!seen.includes(before)) {
    throw new Refusal(`${branch} on the remote (${before.slice(0, 7)}) is not the branch this checkout saw${seen.length ? ` (${seen[0].slice(0, 7)})` : ' (it had none)'}: it appeared or moved since, so nothing was written`);
  }
  if (by === 'app') return branchRequest({ repo, branch, commit, mode: 'replace', from: before });
  await github.replaceBranch(repo, branch, commit);
  return null;
}

/**
 * The request a cut hands the release App in place of a ref write (decision 4 of #929), checked by the placer's own parser so the
 * cut never writes one the placer would refuse for its shape. Frozen.
 */
function branchRequest({
  repo, branch, commit, mode, from,
}) {
  try {
    return parseRequest(JSON.stringify({
      repo, branch, commit, mode, from,
    }));
  } catch (e) {
    if (e instanceof Refusal) throw new ReleaseError(`the cut could not ask for ${branch}: ${e.message}`);
    throw e;
  }
}

/** Writes `request` as `release-branch.json` in `out`, the cut's output folder that cut.yml uploads from; returns the file. */
function writeBranchRequest(out, request) {
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, REQUEST_FILE);
  fs.writeFileSync(file, `${JSON.stringify({
    repo: request.repo, branch: request.branch, commit: request.commit, mode: request.mode, from: request.from,
  }, null, 2)}\n`);
  return file;
}

// A blob's bytes, whole: git's own copy, never text decoded and encoded again.
function blobBytes(dir, sha) {
  try {
    return execFileSync('git', ['cat-file', 'blob', sha], { cwd: dir, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new ReleaseError(`git cat-file failed for ${sha}: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
}

/**
 * The tree entries that turn the local tree `from` into the local tree `to`, with each changed file uploaded as
 * a blob. A deleted file is an entry with no sha. For a change worked out locally, in git, as a cherry-pick is.
 */
async function entriesBetween({
  dir, github, repo, from, to,
}) {
  const raw = git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to]);
  const fields = raw.split('\0');
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(fields[i]);
    if (!meta) continue;
    const [, , mode, , sha, status] = meta;
    const filePath = fields[i + 1];
    if (status === 'D') {
      entries.push({
        path: filePath, mode: '100644', type: 'blob', sha: null,
      });
    } else if (mode === '160000') {
      entries.push({
        path: filePath, mode, type: 'commit', sha,
      });
    } else {
      entries.push({
        path: filePath, mode, type: 'blob', sha: await github.createBlob(repo, blobBytes(dir, sha)),
      });
    }
  }
  return entries;
}

module.exports = {
  textEntry, treeOf, commitChain, placeBranch, branchRequest, writeBranchRequest, entriesBetween, BRANCH_BY,
};
