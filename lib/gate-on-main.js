'use strict';

// Whether a repo whose release gate is the router's `shipyard-release.yml` can have it started (a repo the router records, or one whose own record names that gate). The router's record job starts the gate by
// `workflow_dispatch` of `shipyard-release.yml` on `main` (workflows/router.yml, `gate-workflow:`), and GitHub answers a dispatch
// of a workflow its ref does not hold with a 404; the gate's `route` job then reads `.github/shipyard.yml` from that same commit. A repo's
// `main` holds both files only after its first router release merges, so a first cut would push `release/<version>` and then fail to
// start the gate. `shipyard facts`, the first step of both
// paths to a cut, asks here and stops before anything is cut.

const { FILE: YAML_FILE } = require('./config');
const { CANDIDATES, testedHere } = require('./router-inputs');
const { FLOW_WORKFLOWS, PUBLISHED } = require('./route');
const YAML = require('../vendor/yaml');

// The fixed caller the router's record job names as its `gate-workflow:`. A test pins it equal to workflows/router.yml.
const ROUTER_GATE_WORKFLOW = 'shipyard-release.yml';
const WORKFLOWS = '.github/workflows';
const GATE_BRANCH = 'main';

// The gate workflow the router starts for this repo, or null when the check does not apply: the repo is not on
// `.github/shipyard.yml`, the router does not run its `record`, the repo's kind has no candidate build and the router runs no
// candidate test of the repo's own (the router then runs no record: lib/router-inputs.js `record-note`), or the repo's own workflow
// does (its record names its own gate). `candidateTest` is true when the commit being released holds
// `.github/workflows/test-candidate.yml` (lib/candidate-test.js): the router then records a kind with no candidate build from that
// test's run (lib/router-inputs.js `testedHere`, unless the repo owns its cut), and its record job starts the gate on `main` as for
// any other. A kind whose steps are central (a plugin, `settings.central`: lib/kinds.js) is gated by turbot/shipyard's `hub-release`
// workflow: its record starts no gate in the repo (lib/router-inputs.js `gate-workflow` is empty), so its `main` needs neither file for one.
// `settings` is the resolved config (`own`, `flows`, `kind`, `central`); `owned` is the flows the repo's own workflows run
// (`ownedByWorkflows`).
function routerGateWorkflow({
  file, settings, owned, candidateTest = false,
} = {}) {
  if (file !== YAML_FILE) return null;
  if (!settings || !Array.isArray(settings.flows) || !settings.flows.includes('record')) return null;
  if (Array.isArray(settings.central)) return null;
  if (!Object.hasOwn(CANDIDATES, settings.kind) && !testedHere(settings, owned ? [...owned] : [], candidateTest === true)) return null;
  if (Array.isArray(settings.own) && settings.own.includes('record')) return null;
  if (owned && [...owned].includes('record')) return null;
  return ROUTER_GATE_WORKFLOW;
}

// The gate workflow a repo's own record names, when it is the router's: the repo runs `record.yml` in a workflow of its own (so the
// router runs no `record` for it, and `routerGateWorkflow` is null) and passes `gate-workflow: shipyard-release.yml`. That record starts the
// same gate on `main` (lib/record-command.js `GATE_REF`), so `main` needs the same two files before the repo's first release. A record
// that names no gate workflow sets `shipyard/release` itself, and one that names another file is not the router's gate: neither is
// checked. `texts` is the repo's workflow files' texts (lib/workflow-texts.js). A file that does not parse names nothing.
const RECORD_USES = new RegExp(`^["']?${PUBLISHED}/${FLOW_WORKFLOWS.record.replace('.', '\\.')}@`);
function ownRecordGateWorkflow({ file, texts } = {}) {
  if (file !== YAML_FILE || !Array.isArray(texts)) return null;
  for (const text of texts) {
    let doc;
    try {
      doc = YAML.parse(String(text));
    } catch {
      continue;
    }
    const jobs = doc && typeof doc === 'object' && doc.jobs && typeof doc.jobs === 'object' ? Object.values(doc.jobs) : [];
    for (const job of jobs) {
      if (!job || typeof job.uses !== 'string' || !RECORD_USES.test(job.uses)) continue;
      const named = job.with && typeof job.with === 'object' ? job.with['gate-workflow'] : undefined;
      if (typeof named === 'string' && named.trim() === ROUTER_GATE_WORKFLOW) return ROUTER_GATE_WORKFLOW;
    }
  }
  return null;
}

// The text of a refusal when `main` lacks a file the router's gate reads there, or null when it has both: the gate workflow
// `.github/workflows/<workflow>` and the config `.github/shipyard.yml`. The router's `route` job reads the config from the event's commit,
// which for a gate dispatched on `main` is `main`'s tip, so a `main` with the workflow and no config starts no gate either. One text names
// each file that is missing. A GitHub error that is not a 404 propagates. `nothing` is the sentence that says what was left unwritten.
async function gateMissingMessage({ github, repo, workflow, nothing = 'Nothing was written.' }) {
  const wanted = [`${WORKFLOWS}/${workflow}`, YAML_FILE];
  const missing = [];
  for (const path of wanted) {
    const text = await github.getFileText(repo, path, GATE_BRANCH);
    if (text === null || text === undefined) missing.push(path);
  }
  if (!missing.length) return null;
  const names = missing.map((p) => `\`${p}\``).join(' and ');
  return `${GATE_BRANCH} of ${repo} has no ${missing.join(' and no ')}, so the release gate could not start: the router starts the gate from ${wanted[0]} and reads ${YAML_FILE} on ${GATE_BRANCH}, and the release PR could never pass \`shipyard/release\`. ${nothing} Put ${names} on ${GATE_BRANCH} through a PR into ${GATE_BRANCH}, byte for byte the same as on the default branch (the canonical ${workflow} is the text in turbot/shipyard, docs/canonical/shipyard-release.yml), before the repo's release_area property is set (turbot/shipyard docs/release-gate.md, section "A repo's first release through the router"), then start a new prep job.`;
}

// Who places the next cut's release branch (#929, decision 14). Under `branch-by: app` the cut writes no ref: the router's `branch` job, a
// dispatch of `shipyard-release.yml` on `main` that reads `.github/shipyard.yml` there, places it with the area's release App. Under
// `branch-by: token` (cut.yml's default) the cut's own job token creates it, which a rule on `release/**` holding `creation` refuses.
//
//   - a kind whose steps are central (a plugin): none is asked here; turbot/shipyard's hub step places it.
//   - a workflow of the repo's own calls the published cut.yml: each call that passes `branch-by: app` needs both files on `main`;
//     each that does not cuts by the job token.
//   - the router cuts (a shipyard.yml repo whose flows hold `cut` and that does not own it): the router passes `branch-by: app` only when
//     `main` holds both files, else it cuts by the job token.
//   - anything else (a repo with no shipyard.yml and no call of cut.yml, a config whose flows lack `cut`): nothing is known of its cut.
//
// `files` is the repo's workflow files at the commit (`{ file, text }`, lib/workflow-texts.js); `owned` the flows they run (`ownedByWorkflows`).
// Returns null, `{ by: 'router' }`, or `{ by: 'caller', app: [file...], token: [file...] }`.
const CUT_USES = new RegExp(`^["']?${PUBLISHED}/${FLOW_WORKFLOWS.cut.replace('.', '\\.')}@`);
function branchPlacer({
  file, settings, owned = [], files = [],
} = {}) {
  if (settings && Array.isArray(settings.central)) return null;
  const app = [];
  const token = [];
  for (const { file: name, text } of Array.isArray(files) ? files : []) {
    let doc;
    try {
      doc = YAML.parse(String(text));
    } catch {
      continue;
    }
    const jobs = doc && typeof doc === 'object' && doc.jobs && typeof doc.jobs === 'object' ? Object.values(doc.jobs) : [];
    for (const job of jobs) {
      if (!job || typeof job.uses !== 'string' || !CUT_USES.test(job.uses)) continue;
      const by = job.with && typeof job.with === 'object' ? job.with['branch-by'] : undefined;
      (typeof by === 'string' && by.trim() === 'app' ? app : token).push(name);
    }
  }
  const ownsCut = [...(owned || [])].includes('cut') || (settings && Array.isArray(settings.own) && settings.own.includes('cut'));
  // A repo that owns its cut in a file that does not parse, or in its config alone, cuts by cut.yml's default.
  if (ownsCut || app.length || token.length) return { by: 'caller', app: [...new Set(app)], token: token.length || app.length ? [...new Set(token)] : ['a workflow of its own'] };
  if (file === YAML_FILE && settings && Array.isArray(settings.flows) && settings.flows.includes('cut')) return { by: 'router' };
  return null;
}

// The branch whose rules are read: the area's rule covers `release/**`, and the next version is not known before the prep picks it.
const RULES_PROBE = 'release/9.9.9';
const RULES_FIX = 'the owner sets that ruleset\'s enforcement to disabled until the repo places its release branch by the App (turbot/shipyard docs/plan.md)';

// What `main` lacks of the two files the router's `branch` job needs: the paths, none when it has both.
async function mainMissing(github, repo) {
  const wanted = [`${WORKFLOWS}/${ROUTER_GATE_WORKFLOW}`, YAML_FILE];
  const missing = [];
  for (const path of wanted) {
    const text = await github.getFileText(repo, path, GATE_BRANCH);
    if (text === null || text === undefined) missing.push(path);
  }
  return missing;
}

// The `creation` rules GitHub applies to a release branch of the repo: each named by its ruleset.
async function creationRules(github, repo) {
  const rules = await github.getBranchRules(repo, RULES_PROBE);
  return (Array.isArray(rules) ? rules : []).filter((r) => r && r.type === 'creation')
    .map((r) => `ruleset ${Number.isSafeInteger(r.ruleset_id) ? r.ruleset_id : '(no id)'}${typeof r.ruleset_source === 'string' && r.ruleset_source ? ` of ${r.ruleset_source.replace(/[^\w./-]/g, '')}` : ''}`);
}

// The text of a refusal when the next cut could not place its release branch, or null when it could. A cut whose workflow passes
// `branch-by: app` needs both files on `main`; a cut by the job token is refused when a rule on `release/**` holds `creation`. A GitHub
// error that is not a 404 propagates. `nothing` is the sentence that says what was left unwritten.
async function branchPlacerMessage({
  github, repo, placer, nothing = 'Nothing was written.',
}) {
  if (!placer) return null;
  const [workflow, config] = [`${WORKFLOWS}/${ROUTER_GATE_WORKFLOW}`, YAML_FILE];
  const putThem = (missing) => `Put ${missing.map((p) => `\`${p}\``).join(' and ')} on ${GATE_BRANCH} through a PR into ${GATE_BRANCH}, byte for byte the same as on the default branch (the canonical ${ROUTER_GATE_WORKFLOW} is the text in turbot/shipyard, docs/canonical/shipyard-release.yml)`;
  if (placer.by === 'caller' && placer.app.length) {
    const missing = await mainMissing(github, repo);
    if (missing.length) {
      return `${GATE_BRANCH} of ${repo} has no ${missing.join(' and no ')}, so the release branch could not be placed: ${placer.app.join(' and ')} passes branch-by: app to cut.yml, and the release App places the branch from the branch job of ${workflow} on ${GATE_BRANCH}, which reads ${config} there. ${nothing} ${putThem(missing)}, then start a new prep job.`;
    }
  }
  const byToken = placer.by === 'router' ? await mainMissing(github, repo) : null;
  if (placer.by === 'router' && !byToken.length) return null;
  if (placer.by === 'caller' && !placer.token.length) return null;
  const rules = await creationRules(github, repo);
  if (!rules.length) return null;
  const which = rules.join(' and ');
  if (placer.by === 'router') {
    return `${GATE_BRANCH} of ${repo} has no ${byToken.join(' and no ')}, so the router's cut would create release/<version> with the job token, and ${which} refuses creating a release branch to anyone but the area's release App. ${nothing} ${putThem(byToken)}, so the router asks the App for the branch, or ${RULES_FIX}; then start a new prep job.`;
  }
  return `the cut of ${repo} by ${placer.token.join(' and ')} calls cut.yml with no branch-by: app, so it would create release/<version> with the job token, and ${which} refuses creating a release branch to anyone but the area's release App. ${nothing} Pass branch-by: app to cut.yml and add the await job of release-branch.yml after it (turbot/shipyard docs/release-cut.md), with ${workflow} and ${config} on ${GATE_BRANCH}, or ${RULES_FIX}; then start a new prep job.`;
}

module.exports = {
  ROUTER_GATE_WORKFLOW, routerGateWorkflow, ownRecordGateWorkflow, gateMissingMessage, branchPlacer, branchPlacerMessage, RULES_PROBE,
};
