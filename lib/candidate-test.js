'use strict';

// A repo's own candidate test: the file `.github/workflows/test-candidate.yml` on its default branch. When a repo has it, the
// router runs it on each release candidate and binds the result to the commit it tested, which the record and the gate read.
//
//   startTest  reads the head's test first (findTest) and starts one only when there is none. It posts the commit status
//              `shipyard/candidate-test` as `pending` on the release branch's head (linking the router's own run), dispatches
//              test-candidate.yml on the repo's DEFAULT branch (never the release branch: a release branch's own copy of a
//              workflow must not change what runs with a secret, docs/release-gate.md) with exactly the inputs `branch`
//              (release/X.Y.Z), `commit` (that head) and `version` (X.Y.Z), finds the run it started and posts `pending` again
//              linking it, and waits up to LIMIT_MINUTES. Then it posts the result on the same commit: `success` when the run
//              passed, `failure` when it failed or did not finish in time (the run is left running: it may be part way through
//              a staging deploy), `error` when it could not be started or no run of it showed up. Last, it starts the record
//              of the branch's open release PR (a `record` dispatch of shipyard-release.yml on the default branch), so the
//              record reads the result as soon as there is one.
//   findTest   reads a head's test back: `none`, `running` or `done`. The test may push production-plan commits above the commit
//              it tested (a service's production plan: one parent, changing only `releases/<tag>/`, the commit with no PR the
//              release check's rule 4 allows), so a head with no status is walked down its first parents past such commits,
//              at most PLAN_LIMIT of them, to the status. Any other commit stops the walk: it is code no test saw, and the
//              head is tested again, unless a test of an earlier head of the branch is still running below it. A commit the cut made
//              for a `/prepare-again` (lib/prepare-again-cut.js) stops the walk too, even when its new prep changes no file: it asks
//              for the release again, so its head is tested again, and a release held by a failed test has a way out that keeps its
//              version.
//   settleTest brings a head's status up to its test run's latest attempt: a run that a person ran again (GitHub's "Re-run failed
//              jobs") ends with a result the status, posted when the first attempt ended, does not hold. The status is posted
//              again from the run's result, on the commit it is on and linking the same run. The record does this first, so it
//              judges a status that is true (workflows/record.yml); for a repo that owns `record` through its `own` list, which runs no record.yml, the
//              router's candidate-test job does it on a `record` dispatch for a head whose test is done (workflows/router.yml).
//   releaseTip reads the branch's tip after the test, for a cut that made the branch. The test may have pushed plan commits above
//              the commit the cut made, and the release PR is opened from the `release-pr` artifact only when the branch's tip is
//              the artifact's `sha`. When every commit from the tip down to the cut's is a plan commit (the rule findTest applies),
//              the artifact's `sha` is the tip; any other commit leaves it at the cut's, naming that commit.
//
// GitHub is the only thing read: no checkout, and nothing of the repo's is run here. The clock and the sleep are the caller's,
// so a test never waits.

const { GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { TAG_PREFIX } = require('./resolve');
const { dispatchInputs, ROUTER_WORKFLOW } = require('./dispatch-inputs');
const { trailerValues } = require('./release-data');
const { TRAILER: PREPARED_AGAIN_TRAILER, isRequestId } = require('./prepare-again');

const FILE = 'test-candidate.yml';
const PATH = `.github/workflows/${FILE}`;
const CONTEXT = 'shipyard/candidate-test';
const LIMIT_MINUTES = 120;
const POLL_MS = 30 * 1000;
// How long GitHub may take to list the run it was asked to start.
const DISCOVER_MS = 10 * 60 * 1000;
// The most production-plan commits read above the commit the status is on (a test run again pushes a plan again), and the
// most commits read below a moved head for a test of the branch still running.
const PLAN_LIMIT = 10;
// GitHub's longest commit status description.
const DESCRIPTION_MAX = 140;
// The reads in a row that may fail while the test is waited on before the wait gives up (the status stays `pending`, linking
// the run, and findTest reads it once the run ends).
const READ_FAILURES_MAX = 5;

const SHA = /^[0-9a-f]{40}$/;
const RELEASE_BRANCH = /^release\/((0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))$/;
const FINAL = new Set(['success', 'failure', 'error']);

const lower = (s) => String(s || '').toLowerCase();
const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim();
const describe = (s) => {
  const text = oneLine(s);
  return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1)}…` : text;
};
const short = (sha) => String(sha).slice(0, 7);
// A run's workflow file, `.github/workflows/<file>`; GitHub may add `@<ref>`.
const workflowPath = (run) => String((run && run.path) || '').replace(/@.*$/, '');
const sameRepo = (run, repo) => {
  const of = (x) => lower(x && x.full_name);
  return of(run.repository) === lower(repo) && (!run.head_repository || of(run.head_repository) === lower(repo));
};
// A run of the candidate test: a `workflow_dispatch` run of test-candidate.yml on the default branch of this repo. A run of
// the file on the release branch, of another event or of a fork is never one.
const isTestRun = (run, repo, defaultBranch) => Boolean(run) && run.event === 'workflow_dispatch' && run.head_branch === defaultBranch
  && workflowPath(run) === PATH && sameRepo(run, repo);

// The status a finished run's result is: `success` for a pass, `failure` for any other end.
const stateOf = (run) => (run.conclusion === 'success' ? 'success' : 'failure');

// What a finished run's status says: its result, and for a run run again, the attempt it is the result of.
function endOf(run, branch) {
  const again = Number(run.run_attempt) >= 2 ? ` (attempt ${Number(run.run_attempt)})` : '';
  return stateOf(run) === 'success'
    ? `${FILE} passed for ${branch}${again}`
    : `${FILE} run ${run.id} ended ${oneLine(run.conclusion || 'with no result').slice(0, 30)} for ${branch}${again}`;
}

// The release branch's version and tag: `release/1.2.3` is `1.2.3`, tagged `v1.2.3`; null for any other branch.
function releaseOf(branch) {
  const m = RELEASE_BRANCH.exec(String(branch || ''));
  return m ? { version: m[1], tag: `${TAG_PREFIX}${m[1]}` } : null;
}

// The run id a status's link names, when the link is a run of this repo (`https://<host>/<repo>/actions/runs/<id>`), else null.
function runOfUrl(url, repo) {
  const m = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/actions\/runs\/([1-9][0-9]{0,18})(?:\/.*)?$/.exec(String(url || ''));
  return m && lower(m[1]) === lower(repo) ? m[2] : null;
}

// True when the tree `child` differs from the tree `parent` only under the folder `segments` (`['releases', 'v1.2.3']`): every
// other entry, at each level down to that folder, is the same blob or tree with the same mode. A missing tree is read as empty,
// so a folder the commit adds or removes is compared entry by entry too.
async function onlyUnder(github, repo, child, parent, segments) {
  if (!segments.length) return true;
  const read = async (sha) => new Map((sha ? await github.getTree(repo, sha) : []).map((e) => [e.name, e]));
  const [c, p] = await Promise.all([read(child), read(parent)]);
  for (const name of new Set([...c.keys(), ...p.keys()])) {
    const a = c.get(name);
    const b = p.get(name);
    if (a && b && a.sha === b.sha && a.type === b.type && a.mode === b.mode) continue;
    if (name !== segments[0]) return false;
    if (segments.length === 1) continue;
    // A file where the folder's parent should be is no folder of the release's.
    if ((a && a.type !== 'tree') || (b && b.type !== 'tree')) return false;
    if (!(await onlyUnder(github, repo, a ? a.sha : null, b ? b.sha : null, segments.slice(1)))) return false;
  }
  return true;
}

// True for the commit the cut adds to a release PR's branch for a `/prepare-again` (lib/prepare-again-cut.js): the subject
// `chore(release): <tag>` and a `Release-Prepared-Again` trailer naming the request, as lib/prepare-again.js reads it.
function preparedAgain(message, tag) {
  const text = String(message || '');
  return text.split('\n')[0].trim() === `chore(release): ${tag}` && trailerValues(text, PREPARED_AGAIN_TRAILER).some(isRequestId);
}

// Whether `sha` is a commit the candidate test may push above the commit its status is on: `{ parent, again }` when it is, else
// `{ problem, parent }` saying why not (`parent` is its first parent, or null). A production plan has one parent and changes
// only `releases/<tag>/`, so the build the test tested is still the build at the head. `again` is true when the commit is also a
// `/prepare-again` commit of the cut (preparedAgain), which findTest does not walk past.
async function planCommit(github, repo, sha, tag) {
  const commit = await github.getCommit(repo, sha);
  const first = commit.parents[0] || null;
  if (commit.parents.length !== 1) return { problem: `${short(sha)} is ${commit.parents.length ? 'a merge' : 'a root commit'}`, parent: first };
  const parent = await github.getCommit(repo, first);
  if (!(await onlyUnder(github, repo, commit.tree, parent.tree, ['releases', tag]))) {
    return { problem: `${short(sha)} changes files outside releases/${tag}/`, parent: first };
  }
  return { parent: first, again: preparedAgain(commit.message, tag) };
}

// The `shipyard/candidate-test` status on a commit (GitHub's combined status holds the newest of each context), or undefined.
async function statusOf(github, repo, sha) {
  return (await github.listCommitStatuses(repo, sha)).find((s) => s && s.context === CONTEXT);
}

// A final status the test run it links to no longer agrees with, because the run was run again: `{ settle: { state, attempt,
// url, run } }` (the state the run's latest attempt ended with), else `{}`. Only a run on its second attempt or later is read this
// way, and only once that attempt has ended: a first attempt that outlived the limit (its status `failure`, "left running") and
// then ended keeps the status the router posted, so the release stays held until the head is tested again, as the docs say.
function settleOf(run, status) {
  const attempt = Number(run.run_attempt);
  if (!(attempt >= 2) || run.status !== 'completed') return {};
  if (status.state !== 'success' && status.state !== 'failure') return {};
  const state = stateOf(run);
  return state === status.state ? {} : { settle: { state, attempt, url: run.html_url || status.target_url || '', run } };
}

// What a status says: `{ state, runId, why }`, and `settle` when its run's latest attempt ended differently (settleOf). `on` names
// the commit it is on, for the reason.
async function judgeStatus(github, repo, defaultBranch, status, on) {
  const id = runOfUrl(status.target_url, repo);
  const run = id ? await github.getWorkflowRun(repo, id) : null;
  const test = isTestRun(run, repo, defaultBranch);
  if (FINAL.has(status.state)) {
    if (test) return { state: 'done', runId: id, why: '', ...settleOf(run, status) };
    const why = id
      ? `run ${id}, which the ${CONTEXT} status on ${on} (${status.state}) links to, is not a workflow_dispatch run of ${PATH} on ${defaultBranch}`
      : `the ${CONTEXT} status on ${on} (${status.state}) links to no run of ${repo}: ${describe(status.description || 'no reason given')}`;
    return { state: 'done', runId: null, why };
  }
  if (test) {
    return run.status === 'completed'
      ? { state: 'done', runId: id, why: `the test run ${id} of ${on} has ended, though its status still says pending` }
      : { state: 'running', runId: id, why: `the test run ${id} of ${on} is still running` };
  }
  if (run && run.status !== 'completed') {
    return { state: 'running', runId: null, why: `the test of ${on} is starting: run ${id}, which posted its pending status, is still going` };
  }
  return { state: 'none', runId: null, why: `the pending ${CONTEXT} status on ${on} is stale: ${id ? `run ${id}, which posted it, has ended` : 'it links to no run'} and no test run took it up` };
}

// A test of an earlier head of the branch still running: the first commit holding the status within PLAN_LIMIT first parents
// below `from`, when that status is `pending` and its run is still going. `{ sha, runId, why }`, or null.
async function runningBelow(github, repo, defaultBranch, from) {
  let at = from;
  for (let i = 0; i < PLAN_LIMIT; i++) {
    const [parent] = (await github.getCommit(repo, at)).parents;
    if (!parent) return null;
    at = parent;
    const status = await statusOf(github, repo, at);
    if (status) {
      if (status.state !== 'pending') return null;
      const judged = await judgeStatus(github, repo, defaultBranch, status, short(at));
      return judged.state === 'running' ? { sha: at, runId: judged.runId, why: judged.why } : null;
    }
  }
  return null;
}

/**
 * Where a release branch stands after its candidate test, against the commit the cut made: `{ state, sha, why }`.
 *
 *   same     the tip is the cut's commit: nothing moved.
 *   moved    every commit from the tip down to the cut's is a production-plan commit (one parent, changing only
 *            `releases/<tag>/`, at most PLAN_LIMIT of them). `sha` is the tip, which the release PR is bound to.
 *   refused  some other commit is above the cut's (named in `why`), or the tip does not descend from it within PLAN_LIMIT first
 *            parents. `sha` stays the cut's: the commit is code no test saw.
 *   gone     the branch has no tip to read. `sha` stays the cut's.
 */
async function releaseTip({
  github, repo, branch, sha,
}) {
  const release = releaseOf(branch);
  if (!release) throw new ReleaseError(`--branch must be a release branch, release/X.Y.Z, not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
  if (!SHA.test(String(sha))) throw new ReleaseError('--sha must be a full 40-character commit id');
  const tip = await github.branchTip(repo, branch);
  if (!tip) return { state: 'gone', sha, why: `${branch} has no tip on the remote` };
  if (tip === sha) return { state: 'same', sha, why: '' };
  let at = tip;
  for (let walked = 0; at !== sha; walked++) {
    if (walked >= PLAN_LIMIT) {
      return { state: 'refused', sha, why: `${short(tip)}, the tip of ${branch}, is more than ${PLAN_LIMIT} plan commits above the cut's ${short(sha)}` };
    }
    const { parent, problem } = await planCommit(github, repo, at, release.tag);
    if (problem) return { state: 'refused', sha, why: `${problem}, above the cut's ${short(sha)} on ${branch}: it is code no candidate test saw` };
    at = parent;
  }
  return { state: 'moved', sha: tip, why: '' };
}

/**
 * The candidate test of a head: `{ state, runId, sha, why }`.
 *
 *   done     a `success`, `failure` or `error` status, or a `pending` one whose test run has ended. `runId` is the test run the
 *            status links to, or null (and `why` says so) when the link is not a test run.
 *   running  a `pending` status whose test run is still going, or whose router run is still going (before the test's run showed
 *            up); or no status for this head while a test of an earlier head of the branch is still running below it.
 *   none     no status, or a stale `pending` one (its router run ended): a test starts. The walk below the head stops at a
 *            `/prepare-again` commit of the cut as at a code commit, even when it changes no file: the new prep asks for the
 *            release again, so its head is tested again, after a test that failed as after one that passed.
 *
 * A `done` test whose run was run again and ended differently from its status also carries `settle` (`{ state, attempt, url, run }`: what
 * the status should say, settleTest). `sha` is the commit the status was read on: the head, or the commit below its plan commits. With `tag` null (a branch that is
 * not release/X.Y.Z) only the head is read.
 */
async function findTest({
  github, repo, defaultBranch, sha, tag = null, queueMoved = false,
}) {
  if (!SHA.test(String(sha))) throw new ReleaseError('--sha must be a full 40-character commit id');
  let at = sha;
  let status = await statusOf(github, repo, at);
  const above = [];
  let stop = null;
  while (!status) {
    if (!tag) return { state: 'none', runId: null, sha, why: `${short(sha)} has no ${CONTEXT} status: no candidate test ran for this head` };
    if (above.length >= PLAN_LIMIT) {
      stop = `nor any of the ${PLAN_LIMIT} plan commits below it`;
      break;
    }
    const { parent, problem, again } = await planCommit(github, repo, at, tag);
    const why = problem || (again ? `${short(at)} is a /prepare-again commit, which asks for a new test of the release` : null);
    if (why) {
      stop = above.length ? `and ${why}, so no test below it tested this head` : `and ${why}`;
      break;
    }
    above.push(at);
    at = parent;
    status = await statusOf(github, repo, at);
  }
  if (!status) {
    const none = `${short(sha)} has no ${CONTEXT} status, ${stop}: no candidate test ran for this head`;
    const below = await runningBelow(github, repo, defaultBranch, at);
    // A repo whose own record reads the status gets no record dispatch from the earlier test's end, so a moved head is tested
    // anyway: the job's concurrency group queues it behind the running test.
    if (below && !queueMoved) {
      return { state: 'running', runId: below.runId, sha: below.sha, why: `a test of an earlier head of this branch is still running (${below.why}); its end starts the record, and the next event tests this head` };
    }
    return { state: 'none', runId: null, sha, why: none };
  }
  const on = above.length ? `${short(at)} (below ${above.length} plan commit${above.length === 1 ? '' : 's'} at the head ${short(sha)})` : short(at);
  return { ...(await judgeStatus(github, repo, defaultBranch, status, on)), sha: at };
}

/**
 * Starts the candidate test of a release branch's head and waits for it: `{ state, runId, url, description, started, record }`.
 * `started` is false when findTest found the head already covered (`state` then is findTest's, `running` or `done`), and nothing
 * was posted or dispatched. A failed or late test is a result, not an error. Throws only when an input is wrong or a status
 * cannot be posted.
 */
async function startTest({
  github, repo, defaultBranch, branch, sha, ownRunUrl = '', record = true, say = () => {},
  sleep = sleepFor, now = Date.now, discoverMs = DISCOVER_MS, pollMs = POLL_MS,
}) {
  const release = releaseOf(branch);
  if (!release) throw new ReleaseError(`--branch must be a release branch, release/X.Y.Z, not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
  if (!SHA.test(String(sha))) throw new ReleaseError('--sha must be a full 40-character commit id');
  const { version, tag } = release;

  // Two router runs may both have read `none`; the job's concurrency group queues the second behind the first, and this read
  // then sees the first one's status.
  const found = await findTest({
    github, repo, defaultBranch, sha, tag, queueMoved: !record,
  });
  if (found.state !== 'none') {
    say(`Started no test of ${short(sha)}: state=${found.state}. ${found.why || `the test run ${found.runId} of ${short(found.sha)} has ended`}`);
    return {
      state: found.state, runId: found.runId, url: '', description: found.why, started: false, record: null,
    };
  }

  const post = async (state, description, url) => {
    await github.createStatus(repo, sha, {
      state, context: CONTEXT, description: describe(description), targetUrl: url || ownRunUrl || undefined,
    });
    say(`${CONTEXT} ${state} on ${short(sha)}: ${describe(description)}`);
    return describe(description);
  };

  await post('pending', `${FILE} is starting for ${branch}`);
  let before;
  try {
    before = new Set((await github.listDispatchedRuns(repo, FILE)).map((r) => r.id));
    await github.dispatchWorkflow(repo, FILE, defaultBranch, { branch, commit: sha, version });
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    const description = await post('error', `could not start ${FILE} on ${defaultBranch}: it must take workflow_dispatch with the inputs branch, commit and version (${e.message})`);
    return finish({ state: 'error', runId: null, url: ownRunUrl, description });
  }
  say(`Started ${FILE} on ${defaultBranch} for ${branch} at ${short(sha)}: waiting up to ${LIMIT_MINUTES} minutes for it.`);

  const began = now();
  const deadline = began + LIMIT_MINUTES * 60 * 1000;
  let run = null;
  let failures = 0;
  for (;;) {
    try {
      if (!run) {
        // The oldest new run of the file: a dispatch made after this one is never taken for it.
        const runs = (await github.listDispatchedRuns(repo, FILE)).filter((r) => !before.has(r.id) && isTestRun(r, repo, defaultBranch)).sort((a, b) => a.id - b.id);
        if (runs.length) {
          [run] = runs;
          say(`The candidate test is run ${run.id}${run.html_url ? ` (${run.html_url})` : ''}.`);
          await post('pending', `${FILE} is running for ${branch}`, run.html_url);
        }
      } else {
        run = (await github.getWorkflowRun(repo, run.id)) || run;
      }
      failures = 0;
    } catch (e) {
      if (!(e instanceof GitHubError) || ++failures >= READ_FAILURES_MAX) throw e;
      say(`Could not read the test's run (${oneLine(e.message)}); trying again.`);
    }
    if (!run && now() - began >= discoverMs) {
      const description = await post('error', `${FILE} was started on ${defaultBranch} and no run of it showed up in ${Math.round(discoverMs / 60000)} minutes`);
      return finish({ state: 'error', runId: null, url: ownRunUrl, description });
    }
    if (run && run.status === 'completed') {
      const description = await post(stateOf(run), endOf(run, branch), run.html_url);
      return finish({
        state: stateOf(run), runId: String(run.id), url: run.html_url || '', description,
      });
    }
    if (run && now() >= deadline) {
      const description = await post('failure', `${FILE} run ${run.id} did not finish in ${LIMIT_MINUTES} minutes; it was left running`, run.html_url);
      return finish({
        state: 'failure', runId: String(run.id), url: run.html_url || '', description,
      });
    }
    await sleep(pollMs);
  }

  // Starts the record of the branch's open release PR, which reads the result just posted. A record that cannot be started is
  // a warning: the status is posted, and the PR's next event records it.
  async function finish(result) {
    const done = { ...result, started: true, record: null };
    if (!record) {
      say(`Started no record: this repo runs its own, which reads the ${CONTEXT} status.`);
      return done;
    }
    let open;
    try {
      open = (await github.listPullsByHead(repo, branch)).filter((p) => p && p.state === 'open');
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      say(`warning: could not list the pull requests of ${branch} to start the record (${oneLine(e.message)}); the release PR's next event records the result.`);
      return done;
    }
    if (!open.length) {
      say(`${branch} has no open release PR yet: the PR's own first run records the result.`);
      return { ...done, record: { pr: null, dispatched: false } };
    }
    const [pr] = open.sort((a, b) => a.number - b.number);
    try {
      await github.dispatchWorkflow(repo, ROUTER_WORKFLOW, defaultBranch, dispatchInputs(ROUTER_WORKFLOW, 'record', { pr: Number(pr.number) }, {}));
      say(`Started the record of #${pr.number} on ${defaultBranch}.`);
      return { ...done, record: { pr: Number(pr.number), dispatched: true } };
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      say(`warning: could not start the record of #${pr.number} (${oneLine(e.message)}); the ${CONTEXT} status is posted, and the PR's next event records it.`);
      return { ...done, record: { pr: Number(pr.number), dispatched: false } };
    }
  }
}

/**
 * Brings a head's `shipyard/candidate-test` status up to its test run's latest attempt: `{ settled, state, runId, sha }`.
 * A run that was run again ("Re-run failed jobs") ends with a result the status, posted when its first attempt ended, does not
 * hold, and nothing else posts it again. When findTest reads the head's test as `done` with a `settle` (a run on its second
 * attempt or later, ended, with a result the status does not say), this posts the run's result on the commit the status is on
 * (the head, or the commit below its plan commits), linking the same run, and `settled` is true with `state` the new status.
 * Any other head (none, running, done and in agreement, or a status that links no test run) is left as it is: nothing is
 * posted, `settled` is false and `state` is findTest's. It takes up no run but the one the head's own status links, and only a
 * `workflow_dispatch` run of test-candidate.yml on the default branch of this repo (isTestRun).
 */
async function settleTest({
  github, repo, defaultBranch, branch, sha, say = () => {},
}) {
  const release = releaseOf(branch);
  if (!release) throw new ReleaseError(`--branch must be a release branch, release/X.Y.Z, not ${JSON.stringify(oneLine(branch).slice(0, 60))}`);
  if (!SHA.test(String(sha))) throw new ReleaseError('--sha must be a full 40-character commit id');
  const found = await findTest({
    github, repo, defaultBranch, sha, tag: release.tag,
  });
  if (found.state !== 'done' || !found.settle) {
    say(`Left the ${CONTEXT} status of ${short(sha)} as it is: state=${found.state}${found.why ? `, ${found.why}` : ''}`);
    return {
      settled: false, state: found.state, runId: found.runId, sha: found.sha,
    };
  }
  // The run as findTest read it, so the status is of the attempt it judged.
  const {
    state, attempt, url, run,
  } = found.settle;
  const description = describe(endOf(run, branch));
  await github.createStatus(repo, found.sha, {
    state, context: CONTEXT, description, targetUrl: url || undefined,
  });
  say(`${CONTEXT} ${state} on ${short(found.sha)}: ${description}. Run ${found.runId} was run again, and its attempt ${attempt} ended differently from the status.`);
  return {
    settled: true, state, runId: found.runId, sha: found.sha,
  };
}

module.exports = {
  startTest, settleTest, findTest, releaseTip, runOfUrl, releaseOf, isTestRun, planCommit, FILE, PATH, CONTEXT, LIMIT_MINUTES, POLL_MS, DISCOVER_MS, PLAN_LIMIT,
};
