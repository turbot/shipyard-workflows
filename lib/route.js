'use strict';

// Which release flows run for an event: the decision the one fixed `shipyard-release.yml` makes from data. A pure
// function of the event, the dispatch's `action` and `args`, the branch and a repo's resolved settings
// (lib/resolve.js), so it is tested apart from the workflow that acts on it. It reads no file, no clock and no
// network. The table is the epic's:
//
//   dispatch `prep`                                   prep, then cut; with the candidate test, then test-candidate
//   PR into a release branch                          check, then record, then ask; with the candidate test, check, then
//                                                     test-candidate, then record, then ask
//   review of such a PR                               check, then record, then ask
//   dispatch `record`                                 record, then ask; with the candidate test, test-candidate, then record,
//                                                     then ask
//   dispatch `check`                                  check (the release check, release-check.yml)
//   dispatch `recheck`                                check, then record, then ask, then gate, for one release PR (`args.pr`): a
//                                                     check that failed on an older Shipyard, restarted by `/recheck`; with or
//                                                     without the candidate test, never test-candidate. The gate runs only
//                                                     when the record did not start it (router.yml)
//   dispatch `gate`                                   gate (Shipyard's release gate)
//   push to a release branch                          ship by kind, then ship-hook (the ship hook, below), then tag, merge-back,
//                                                     announce, after-ship (when the repo holds test-shipped.yml)
//   dispatch `shipped`, `reship`, `prerelease`,
//            `prerelease-files`, `ask`, `announce`,
//            `after-ship-report`                      that flow (a `reship` is the cut of a re-ship, so a repo that owns
//                                                     its cut runs no router re-ship: it has its own)
//   dispatch `prepare-again`                          prepare-again (a `/prepare-again` request: files a prep job for the
//                                                     open release PR, prepare-again.yml)
//   dispatch `branch`                                 branch (the release App places the release branch a cut run asked for,
//                                                     lib/release-branch.js; args `{"run": <the asking run's id>}`, nothing else)
//
// A PR's `synchronize` sent by the repo's area release App runs nothing (#929 decision 12): the App moved a release PR's head for a
// run that asked it to (a prepare-again, a re-ship, a candidate test's plan commit), and that run records the head, so a second record
// is not started here. The sender is matched by the App's account ID (`AREA_RELEASE_APP_IDS`), never by its login, as lib/openers.js
// trusts accounts; another sender's `synchronize`, the App's `opened`, and a route with no sender given (a run by hand) run as before.
//
// A release branch is `main`, `main-<x>` or `main-<x.y>` (lib/release-git.js `lineOf`). A push or a PR on any other
// branch, an event or action that is not in the table, and a push of a tag run nothing, and say why.
//
// A flow the repo owns is never run. A repo owns a flow when its settings list it under `own` (the file's list over
// the kind's) or when a workflow of its own runs it (`ownedByWorkflows`). Only `cut`, `record`, `ship`, `tag` and
// `shipped` can be owned. The ask and the announcement never are: an owned `record` still returns `ask`, and an
// owned `tag` still returns `announce`, for the owned workflow ends by dispatching the action `ask` or `announce`
// (and a repo's own record that has not run yet is no harm: the ask posts nothing for a release PR with no record,
// and posts once for one that has it). A flow the repo's kind has no step for (a Go library has no `ship`) is
// skipped with that reason.
//
// The candidate test (`candidateTest`: the repo's default branch holds `.github/workflows/test-candidate.yml`, which the router's
// route job reads there, lib/candidate-test.js) is the repo's own test of the release branch's head: a service's staging deploy
// and smoke tests. The flow `test-candidate` starts it after the router's cut, and on a release PR's event or a `record` dispatch
// when the head has no test yet (the route job asks, and the job starts a test only then). A `record` dispatch for a repo that owns
// `record`, whose head's test is done, runs the job too, to bring the status up to its run (no test starts). The prep run lists no
// record after it: the test's end starts the record. A review is unchanged: it reads the run its page names. A repo that owns `cut` tests in its own cut
// workflow, so the flow is skipped there with that reason; a repo that owns `record` (and not `cut`) keeps the flow, with no
// `record` after it.
//
// The ship hook (`ship-hook`, #961) is a repo's own deploy, `.github/workflows/ship.yml` on the pushed release branch (`shipHook`: the
// caller read it there), which the router starts after the merge and whose result the tag waits on. It runs for a `service`,
// `docs-site` or `shipyard` repo (HOOK_KINDS) that owns neither `ship` nor `tag` (`shipHookApplies`, which the router inputs and the
// release check ask too): a repo that owns either deploys and tags in its own workflows, and starting its `ship.yml` as well would ship
// twice. A Go CLI and an npm package run Shipyard's own ship, and every other kind tags with no ship to wait for. `ship-hook` is no flow a repo can
// own (it is not in lib/config.js FLOWS): a push it does not run on lists it as skipped, with the reason.
//
// A kind whose steps are central (`central` in its settings, a plugin: lib/kinds.js) holds no key and no `release` or `slack`
// environment, so no flow that needs one runs here (KEYED), whatever the event: each is skipped with a reason naming the kind, and
// the release gate, the tag and the merge-back with turbot/shipyard's `hub-release` workflow, which runs them. Its push to a release
// branch runs nothing; its PR events run the check (with no `read-team`, lib/router-inputs.js), the candidate test and the record.

const { FLOWS } = require('./config');
const { lineOf } = require('./release-git');

class RouteError extends Error {}

const MAX_ARGS = 65536;

// What each dispatch action runs, in order.
const ACTIONS = Object.freeze({
  prep: ['prep', 'cut'],
  record: ['record', 'ask'],
  check: ['check'],
  gate: ['gate'],
  shipped: ['shipped'],
  reship: ['reship'],
  prerelease: ['prerelease'],
  // The build of a prerelease's files, run on the work branch by the `prerelease` run on `main` (docs/release-prerelease.md).
  'prerelease-files': ['prerelease-files'],
  ask: ['ask'],
  announce: ['announce'],
  // The report of the repo's `test-shipped.yml`, which the router's `after-ship` job dispatches on the default branch once they end.
  'after-ship-report': ['after-ship-report'],
  // A `/prepare-again` comment on an open release PR (lib/prepare-again.js), which `shipyard comment` dispatches.
  'prepare-again': ['prepare-again'],
  // A release PR's check, record and ask again (#957): a check that failed on an older Shipyard, restarted by a `/recheck` comment
  // (lib/comment-command.js) or a person. The check is started on the PR's base as a run of its own, and the record waits for its
  // answer and records the head from the release run the page names. It builds nothing, and never runs prep, cut, announce, reship,
  // prerelease or test-candidate (it is not in TESTED_ACTIONS). Then the release gate (#1025): a record that succeeds starts it
  // itself, but one that refuses (a release cut too far back, by an older Shipyard) or does not run (a repo that owns its record)
  // starts none, so the router's gate job runs after such a record and re-judges `shipyard/release` on the running Shipyard.
  recheck: ['check', 'record', 'ask', 'gate'],
  // A cut run's request for its release branch (lib/release-branch.js `awaitBranch`): the keyed job on `main` places it with the area's
  // release App. A plugin's is placed centrally, so it is keyed.
  branch: ['branch'],
});
// What a `prep` and a `record` dispatch run for a repo with the candidate test. The prep run has no record: the test's end starts it.
const TESTED_ACTIONS = Object.freeze({
  prep: ['prep', 'cut', 'test-candidate'],
  record: ['test-candidate', 'record', 'ask'],
});
const PUSH = Object.freeze(['ship', 'ship-hook', 'tag', 'merge-back', 'announce', 'after-ship']);
// The flows whose job, or a job they start, needs a key or the `release` or `slack` environment: the ask and the after-ship report
// (`slack`), the announcement (the org's Slack token), and the rest (`release`). A kind whose steps are central runs none of them.
const KEYED = Object.freeze([
  'ask', 'gate', 'tag', 'merge-back', 'shipped', 'reship', 'prerelease', 'prerelease-files', 'announce', 'after-ship', 'after-ship-report', 'prepare-again',
  'branch',
]);
// Each area's release App, by the account ID of its bot (`github.event.sender.id` when it pushes), as `GET /users/<app>[bot]` gives it.
// An ID never changes and is never reused; a login can (lib/openers.js), so the login, `turbot-<area>-release[bot]`, only words the
// message. A `synchronize` from one of these onto a release PR of the same area's repo runs no flow.
const AREA_RELEASE_APP_IDS = Object.freeze({
  fleet: 357402616,
  guardrails: 355139446,
  pipelings: 358602156,
  'pipelings-hub': 364615412,
  pipes: 358077891,
  shipyard: 356752037,
});
const releaseAppLogin = (area) => `turbot-${area}-release[bot]`;
// The asking run's id in a `branch` dispatch's args: a positive whole number, as GitHub numbers runs.
const RUN_ID_ARG = (v) => Number.isSafeInteger(v) && v > 0;

/**
 * The asking run of a `branch` dispatch that runs: its args hold `run`, a positive whole number, and nothing else, as
 * lib/dispatch-inputs.js sends them; the placer reads everything else from GitHub (lib/release-branch.js). Checked when the flow
 * runs, as lib/router-inputs.js checks each other flow's args, so the route job fails and no job starts.
 * @param {object} args  the parsed args
 * @returns {number} the run's id
 * @throws {RouteError}
 */
function branchRunOf(args) {
  const extra = Object.keys(args || {}).filter((k) => k !== 'run');
  if (extra.length) throw new RouteError(`args of a branch dispatch hold the asking run alone, such as {"run": 12345}, not ${extra.slice(0, 3).map((k) => JSON.stringify(oneLine(k, 30))).join(', ')}`);
  if (!RUN_ID_ARG(args.run)) throw new RouteError(`args.run is required for branch: the id of the run that asked for its release branch, a positive whole number such as {"run": 12345}, not ${JSON.stringify(args.run === undefined ? null : args.run)}`);
  return args.run;
}
// The workflow of turbot/shipyard that runs a plugin's central steps: its release gate, its tag and its merge-back.
const HUB_RELEASE = "turbot/shipyard's hub-release workflow";
const PULL_REQUEST = Object.freeze(['check', 'record', 'ask']);
const PULL_REQUEST_TESTED = Object.freeze(['check', 'test-candidate', 'record', 'ask']);
// A review runs the check again, before the record: the release check does not pass a release PR until it is approved (rule 9), and only
// a run after the approval says otherwise. The record counts the check's status, so it comes after it.
const REVIEW = Object.freeze(['check', 'record', 'ask']);

// The published workflow that runs each ownable flow. A repo whose own file calls one of them runs that flow itself.
const FLOW_WORKFLOWS = Object.freeze({
  cut: 'cut.yml',
  record: 'record.yml',
  ship: 'go-cli-ship.yml',
  tag: 'tag.yml',
});
// An npm package's ship, which the router's `ship-npm-package` job calls. FLOW_WORKFLOWS.ship stays the Go CLI's; `ownedByWorkflows` reads
// a repo's own call of this file as owning `ship` too, as it does for the Go CLI's.
const NPM_SHIP = 'npm-package-ship.yml';
// A Terraform provider's ship, which the router's `ship-terraform-provider` job calls; read as owning `ship` as the npm package's is.
const TERRAFORM_SHIP = 'terraform-provider-ship.yml';
const PUBLISHED = 'turbot/shipyard-workflows/\\.github/workflows';
// The fixed name of a repo's post-release test: a repo whose default branch holds this file in `.github/workflows` has it started after each ship
// (docs/release-gate.md, "What `test-shipped.yml` reports"). It is the only after-ship test: `shipyard.yml` names none.
const TEST_SHIPPED = 'test-shipped.yml';
// The ship hook: a repo's own deploy, by its fixed name in `.github/workflows`, which the router starts after a release merges for a
// repo of a kind that deploys in its own files (HOOK_KINDS) and owns neither `ship` nor `tag`.
const SHIP_HOOK = 'ship.yml';
const SHIP_HOOK_PATH = `.github/workflows/${SHIP_HOOK}`;
const HOOK_KINDS = Object.freeze(['service', 'docs-site', 'shipyard']);

/**
 * True when the router runs a repo's `.github/workflows/ship.yml` after a release merges (given the branch holds it): the repo's kind is
 * one that deploys in its own files (HOOK_KINDS), and it owns neither `ship` nor `tag`, in its `own` list or by a workflow of its own.
 * A repo that owns either deploys and tags in its own workflows, so starting its `ship.yml` too would ship twice.
 * @param {{kind?: string, own?: string[]}} settings  `resolveConfig`'s settings
 * @param {string[]} [owned]  flows a workflow of the repo's own runs (`ownedByWorkflows`)
 * @returns {boolean}
 */
function shipHookApplies(settings, owned = []) {
  if (!isObject(settings) || !HOOK_KINDS.includes(settings.kind)) return false;
  const own = new Set([...(Array.isArray(settings.own) ? settings.own : []), ...(Array.isArray(owned) ? owned : [])]);
  return !own.has('ship') && !own.has('tag');
}

const oneLine = (s, max = 60) => {
  const t = String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True for `main`, `main-<x>` and `main-<x.y>`: the branches a release merges into (`lineOf`, which the tag and merge-back steps ask too). */
const isReleaseBranch = (name) => typeof name === 'string' && lineOf(name) !== null;

/**
 * The flows a repo runs in its own files, found from the texts of its workflow files: a step that `uses:` the
 * published workflow of a flow (a line of its own, never a comment).
 * @param {string[]} texts  the workflow files' texts
 * @returns {string[]} flows, in the order of the validator's list
 */
function ownedByWorkflows(texts) {
  const found = [];
  // An npm package's or a Terraform provider's ship file is a caller of `ship` too: a repo that calls one from its own workflow runs its own ship.
  for (const [flow, file] of [...Object.entries(FLOW_WORKFLOWS), ['ship', NPM_SHIP], ['ship', TERRAFORM_SHIP]]) {
    const re = new RegExp(`^[ \\t]*(?:-[ \\t]+)?uses:[ \\t]*["']?${PUBLISHED}/${file.replace('.', '\\.')}@`, 'm');
    for (const raw of texts) {
      const text = String(raw).replace(/^[ \t]*#.*$/gm, '').replace(/[ \t]+#.*$/gm, '');
      if (re.test(text)) {
        found.push(flow);
        break;
      }
    }
  }
  return FLOWS.filter((f) => found.includes(f));
}

// `args` of a dispatch: one JSON string holding an object (the PR number, the comment, a prep file name). Empty is none.
function parseArgs(args) {
  if (args === undefined || args === null || args === '') return {};
  if (typeof args !== 'string') throw new RouteError('args must be one JSON string holding an object');
  if (args.length > MAX_ARGS) throw new RouteError(`args is longer than ${MAX_ARGS} characters`);
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    throw new RouteError('args is not valid JSON: it must be one JSON string holding an object, such as {"pr": 12}');
  }
  if (!isObject(parsed)) throw new RouteError('args must hold a JSON object, such as {"pr": 12}');
  return parsed;
}

// The branch a push is on: `refs/heads/<name>` (a bare name is read as a branch), or null for a tag.
function pushedBranch(ref) {
  if (typeof ref !== 'string' || !ref) throw new RouteError('a push needs its ref');
  if (ref.startsWith('refs/tags/')) return null;
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

function notReleaseBranch(what, branch) {
  const b = oneLine(branch);
  if (/^main-/.test(branch)) return `${what} ${b}: not a release branch. A release branch is main, main-<x> or main-<x.y>, so nothing runs.`;
  return `${what} ${b}: not a release branch (main, main-<x> or main-<x.y>), so nothing runs.`;
}

/**
 * @param {object} input
 * @param {string} input.event    the event's name: `push`, `pull_request`, `pull_request_review` or `workflow_dispatch`
 * @param {string} [input.action] a dispatch's `action`
 * @param {string} [input.args]   a dispatch's `args`, one JSON string
 * @param {string} [input.ref]    a push's ref
 * @param {string} [input.base]   the base branch of a PR or a review
 * @param {{own?: string[], flows?: string[]}} input.settings  `resolveConfig`'s `settings`
 * @param {string[]} [input.owned] flows a workflow of the repo's own runs (`ownedByWorkflows`)
 * @param {boolean} [input.candidateTest] the repo's default branch holds `.github/workflows/test-candidate.yml`
 * @param {boolean} [input.testShipped] the repo's default branch holds `.github/workflows/test-shipped.yml` (the caller read it there): the `after-ship` flow runs it
 * @param {boolean} [input.shipHook] the pushed release branch holds `.github/workflows/ship.yml` (the caller read it there): the `ship-hook` flow
 *                                    starts it, where `shipHookApplies`
 * @param {string} [input.prAction] a `pull_request` event's action (`opened`, `synchronize`, ...)
 * @param {number|null} [input.senderId] the account ID of the event's sender; with `area`, a `synchronize` from the area's release App runs nothing
 * @param {string|null} [input.senderLogin] the sender's login, for the message only
 * @param {string} [input.area] the repo's release area (its `release_area` property)
 * @returns {{event: string, action?: string, branch?: string, args?: object, flows: string[], skipped: {flow: string, why: string}[], message: string|null}}
 * @throws {RouteError}
 */
function route({
  event, action, args, ref, base, settings, owned = [], candidateTest = false, testShipped = false, shipHook = false, prAction, senderId = null, senderLogin = null,
  area,
} = {}) {
  if (typeof event !== 'string' || !event) throw new RouteError('the event is required');
  if (!isObject(settings) || !Array.isArray(settings.own) || !Array.isArray(settings.flows)) {
    throw new RouteError("the repo's resolved settings are required: resolve the config with resolveConfig first");
  }
  if (!Array.isArray(owned) || !owned.every((f) => FLOWS.includes(f))) throw new RouteError(`owned must list flows from ${FLOWS.join(', ')}`);
  if (typeof candidateTest !== 'boolean') throw new RouteError('candidateTest must be true or false: whether the default branch holds .github/workflows/test-candidate.yml');
  if (senderId !== null && senderId !== undefined && !(Number.isSafeInteger(senderId) && senderId > 0)) throw new RouteError(`the sender's ID must be a positive whole number, as GitHub gives sender.id, not ${JSON.stringify(senderId)}`);

  const result = { event, flows: [], skipped: [], message: null };
  const none = (message) => ({ ...result, message });

  let sequence;
  let what;
  if (event === 'workflow_dispatch') {
    const parsed = parseArgs(args);
    if (typeof action !== 'string' || !action) return none('a dispatch with no action runs nothing: the action is one of ' + Object.keys(ACTIONS).join(', '));
    result.action = action;
    result.args = parsed;
    if (!Object.hasOwn(ACTIONS, action)) return none(`the action ${JSON.stringify(oneLine(action))} is not one Shipyard knows, so nothing runs. The actions are ${Object.keys(ACTIONS).join(', ')}.`);
    // The release check reads the approver team, and only in the `release` environment, which admits `main` and `main-<x.y>`:
    // a `check` dispatch anywhere else would run no job, so it is refused here, saying where to start it. A `recheck` starts that
    // check, so it is held to the same branches.
    if ((action === 'check' || action === 'recheck') && typeof ref === 'string' && ref) {
      const branch = pushedBranch(ref);
      if (branch === null || !isReleaseBranch(branch)) {
        return none(`a ${action} dispatch on ${oneLine(branch === null ? ref : branch)} runs nothing: the release check reads the approver team only on main or main-<x.y>, which the release environment admits. Start it on the release PR's base branch (--ref main).`);
      }
    }
    sequence = candidateTest && Object.hasOwn(TESTED_ACTIONS, action) ? TESTED_ACTIONS[action] : ACTIONS[action];
    what = `dispatch ${action}`;
  } else if (event === 'push') {
    const branch = pushedBranch(ref);
    if (branch === null) return none(`a push of a tag (${oneLine(ref)}) runs nothing.`);
    result.branch = branch;
    if (!isReleaseBranch(branch)) return none(notReleaseBranch('a push on', branch));
    sequence = PUSH;
    what = 'a push';
  } else if (event === 'pull_request' || event === 'pull_request_review') {
    if (typeof base !== 'string' || !base) throw new RouteError(`${event} needs its base branch`);
    result.branch = base;
    const label = event === 'pull_request' ? 'a PR' : 'a review';
    if (!isReleaseBranch(base)) return none(notReleaseBranch(`${label} into`, base));
    // The area's release App moved the PR's head for the run that asked it to, which records it: a second record here would race it.
    if (event === 'pull_request' && prAction === 'synchronize' && typeof area === 'string' && Object.hasOwn(AREA_RELEASE_APP_IDS, area)
      && senderId === AREA_RELEASE_APP_IDS[area]) {
      return none(`a PR's synchronize sent by ${oneLine(senderLogin || releaseAppLogin(area))} (account ${senderId}), the ${area} area's release App, runs nothing: the App moved the release PR's head for the run that asked it to (a prepare-again, a re-ship or a candidate test's plan commit), and that run records the new head.`);
    }
    sequence = event === 'pull_request' ? (candidateTest ? PULL_REQUEST_TESTED : PULL_REQUEST) : REVIEW;
    what = label;
  } else {
    return none(`the event ${JSON.stringify(oneLine(event))} is not one the release file takes (push, pull_request, pull_request_review, workflow_dispatch), so nothing runs.`);
  }

  const own = new Set([...settings.own, ...owned]);
  const via = (flow) => (settings.own.includes(flow) ? "its kind's or the file's `own` list" : 'a workflow of its own runs it');
  const central = Array.isArray(settings.central) ? settings.central : null;
  const kind = oneLine(settings.kind || 'this kind');
  for (const flow of sequence) {
    // A repo whose steps are central holds no key and no environment: the flows that need one are not run here.
    if (central && KEYED.includes(flow)) {
      const why = central.includes(flow)
        ? `a ${kind}'s ${flow} runs centrally, from ${HUB_RELEASE}, which holds the key: the repo holds none`
        : `a ${kind} holds no key and no release or slack environment, so the router runs no ${flow} for it`;
      result.skipped.push({ flow, why });
      continue;
    }
    if (flow === 'after-ship') {
      // Only the repo's `test-shipped.yml`, found on the default branch by its fixed name: no key names a test.
      if (testShipped === true) result.flows.push(flow);
      continue;
    }
    // The repo's own `ship.yml`, started by the router, for a kind that deploys in its own files and owns neither its ship nor its tag.
    if (flow === 'ship-hook') {
      if (shipHook === true && shipHookApplies(settings, owned)) {
        result.flows.push(flow);
        continue;
      }
      let why;
      if (settings.kind === 'go-cli') {
        why = `a go-cli runs Shipyard's own ship (${FLOW_WORKFLOWS.ship}), so the router starts no ${SHIP_HOOK_PATH} for it`;
      } else if (settings.kind === 'npm-package') {
        why = `an npm package runs Shipyard's own ship (${NPM_SHIP}), so the router starts no ${SHIP_HOOK_PATH} for it`;
      } else if (settings.kind === 'terraform-provider') {
        why = `a Terraform provider runs Shipyard's own ship (${TERRAFORM_SHIP}), so the router starts no ${SHIP_HOOK_PATH} for it`;
      } else if (!HOOK_KINDS.includes(settings.kind)) {
        why = `a ${kind} tags with no ship to wait for, so the router starts no ${SHIP_HOOK_PATH} for it`;
      } else if (own.has('ship') || own.has('tag')) {
        const owns = ['ship', 'tag'].filter((f) => own.has(f)).map((f) => `${f} (${via(f)})`);
        why = `the repo owns its ${owns.join(' and ')}, so it deploys in its own workflows and the router starts no ${SHIP_HOOK_PATH}`;
      } else {
        why = `the pushed branch holds no ${SHIP_HOOK_PATH}, so there is no ship of the repo's to start`;
      }
      result.skipped.push({ flow, why });
      continue;
    }
    // The test is of the release branch the router cut: a repo that cuts in its own workflow tests there.
    if (flow === 'test-candidate') {
      if (own.has('cut')) {
        result.skipped.push({ flow, why: `the repo owns its cut (${via('cut')}), so its own cut workflow tests the candidate` });
        continue;
      }
      if (!settings.flows.includes('cut')) {
        result.skipped.push({ flow, why: 'the router runs no cut for this repo, so it tests no candidate' });
        continue;
      }
      result.flows.push(flow);
      continue;
    }
    // A re-ship is the cut of the version again (cut.yml with `reship`): a repo that owns its cut re-ships through its own
    // workflow, which builds and exports its own way, so the router's re-ship would skip those steps.
    if (flow === 'reship' && own.has('cut')) {
      result.skipped.push({ flow, why: `the repo owns its cut (${via('cut')}), so its re-ship is its own release workflow's \`reship\` input, not the router's` });
      continue;
    }
    if (FLOWS.includes(flow)) {
      if (own.has(flow)) {
        result.skipped.push({ flow, why: `owned by the repo (${via(flow)})` });
        continue;
      }
      if (!settings.flows.includes(flow)) {
        result.skipped.push({ flow, why: 'the repo\'s kind has no such step' });
        continue;
      }
    }
    result.flows.push(flow);
  }
  if (!result.flows.length) {
    result.message = `${what} runs nothing for this repo: ${result.skipped.map((s) => `${s.flow} is skipped (${s.why})`).join('; ') || 'nothing in the table applies'}.`;
  }
  return result;
}

module.exports = {
  route, ownedByWorkflows, parseArgs, isReleaseBranch, RouteError, ACTIONS, TESTED_ACTIONS, FLOW_WORKFLOWS, PUBLISHED, TEST_SHIPPED, KEYED, HUB_RELEASE,
  AREA_RELEASE_APP_IDS, branchRunOf, SHIP_HOOK, SHIP_HOOK_PATH, HOOK_KINDS, shipHookApplies,
};
