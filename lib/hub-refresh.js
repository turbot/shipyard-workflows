'use strict';

// How a hub lists a new mod version at once (`shipyard hub-announce --output refresh`, #1196): the caller's `hub-refresh` map says,
// for each hub a mod is listed on, which workflow of the hub's repo rebuilds it and, when that workflow takes the mod by name, which
// input does. A line with no input starts the workflow with no inputs (#1208): the Flowpipe hub's build has no "force this mod" input,
// and rebuilds any mod whose newest tag differs from its cache. The published workflow names no hub repo and no workflow, so this file
// reads the map as data and never guesses a hub's inputs.

const { Refusal } = require('./release-git');
const { show } = require('./tag');
const { HUBS } = require('./config');

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.ya?ml$/;
const INPUT = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/**
 * The caller's `hub-refresh` input as text, one line per hub: `<hub> <owner>/<hub repo> <workflow file> [<input>]`, as
 * `powerpipe example-org/hub.example.io rebuild.yml mods`, or with no input for a hub whose workflow takes none:
 * `flowpipe example-org/hub.example.io build.yml`. Blank lines and lines starting `#` are skipped. A malformed line, a hub that
 * is not one of `powerpipe` or `flowpipe`, or a repeated hub is a Refusal naming the line. Returns `[{ hub, repo, owner, name, workflow, input }]`, `input` null for a line that names none.
 */
function parseHubRefresh(text) {
  const map = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const where = `hub-refresh line ${i + 1} (${show(line, 80)})`;
    const m = /^(\S+)[ \t]+(\S+)[ \t]+(\S+)(?:[ \t]+(\S+))?$/.exec(line);
    if (!m) throw new Refusal(`${where} is not "<hub> <owner>/<hub repo> <workflow file> [<input>]"`);
    const [, hub, repo, workflow, input] = m;
    if (!HUBS.includes(hub)) throw new Refusal(`${where}: ${show(hub, 40)} is not a hub, one of ${HUBS.join(', ')}`);
    if (!REPO.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) throw new Refusal(`${where}: ${show(repo, 60)} is not <owner>/<hub repo>`);
    if (!WORKFLOW.test(workflow)) throw new Refusal(`${where}: ${show(workflow, 60)} is not a workflow file name such as rebuild.yml`);
    if (input !== undefined && !INPUT.test(input)) throw new Refusal(`${where}: ${show(input, 40)} is not the name of a workflow input`);
    if (map.some((x) => x.hub === hub)) throw new Refusal(`${where} repeats the hub ${hub}`);
    const [owner, name] = repo.split('/');
    map.push({
      hub, repo, owner, name, workflow, input: input === undefined ? null : input,
    });
  });
  return map;
}

/**
 * The value the hub's workflow input takes for a mod: `github.com/<owner>/<name>`, the form the hub's mod builder compares it against
 * (ModDocsBuilder.js:225 of the Powerpipe hub), never the bare repo name, which matches nothing and forces no rebuild (#1204).
 */
const modInputValue = (repo) => `github.com/${repo}`;

/**
 * The inputs a hub's workflow is started with for a mod: the line's input set to the mod, or none when the line names no input. Nothing
 * else is ever named: the Flowpipe hub's `rebuild_all` is a boolean, which GitHub would refuse a string for, and a refused start is
 * recorded once and not tried again (#1208).
 */
const hubDispatchInputs = (line, repo) => (line.input ? { [line.input]: modInputValue(repo) } : {});

/** The line for a hub, or null when the map has none. */
const refreshFor = (map, hub) => map.find((x) => x.hub === hub) || null;

module.exports = {
  parseHubRefresh, refreshFor, modInputValue, hubDispatchInputs,
};
