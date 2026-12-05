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

module.exports = { ROUTER_GATE_WORKFLOW, routerGateWorkflow, ownRecordGateWorkflow, gateMissingMessage };
