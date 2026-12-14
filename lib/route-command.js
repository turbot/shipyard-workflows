'use strict';

// `shipyard route --event <name> --repo <owner>/<name> --area <area> --default-branch <branch> [--dir <checkout>]`:
// print, as JSON, the release flows to run for an event (lib/route.js). It reads the repo's `.github/shipyard.yml` and
// its workflow files at `--rev` (default HEAD) of the checkout, resolves the settings (lib/resolve.js), and never lists a
// flow the repo owns. The decision carries `inputs`, what the router's jobs pass to the flows that run (lib/router-inputs.js),
// with `--pr` the PR of a pull_request or pull_request_review event, and `--facts` a JSON file of what GitHub holds about the repo
// (description, homepage, license), which a Go CLI's Homebrew settings default to. `--candidate-test present|absent` says whether the
// repo's default branch holds `.github/workflows/test-candidate.yml` (lib/candidate-test.js), which the router's route job reads there
// through GitHub: the checkout it routes from is the event's commit, on a PR event the PR's merge commit, whose release branch could
// add or drop the file. Without the flag (a person running the command by hand) the checkout's workflow files at `--rev` say.
// `--pr-action`, `--sender-id` and `--sender` are a pull_request event's action and its sender's account ID and login (#929 decision 12):
// a `synchronize` whose sender's ID is the `--area`'s release App runs nothing, as the run that had the App move the head records it.
// Each is optional, and empty is none (a push or a dispatch has no action, and a run by hand gives no sender): nothing changes without them.
// Exit 0 with the decision printed (an empty `flows` list
// and a `message` when nothing runs), 2 when it could not decide: a malformed `args`, args that lack what a flow that runs
// needs (`pr`, or a prep's `commit` and `prep`), a repo with no `shipyard.yml`, a config that does not resolve, a bad option.

const fs = require('node:fs');
const path = require('node:path');
const { loadRepoConfigAt, YAML_FILE } = require('./repo-config');
const { REFUSED_KEYS } = require('./config');
const { escapeData } = require('./changelog-line-command');
const { resolveConfig, ConfigResolveError } = require('./resolve');
const { workflowFiles } = require('./workflow-texts');
const {
  route, ownedByWorkflows, branchRunOf, RouteError,
} = require('./route');
const { callerSignal, shippedMergesBack } = require('./tag-signal');
const { routerInputs, ciWorkflowsOf } = require('./router-inputs');
const { ReleaseError, git } = require('./release-git');
const { FILE: GORELEASER_FILE } = require('./goreleaser');
const { parseOptions, need } = require('./release-args');
const { PATH: CANDIDATE_TEST_FILE } = require('./candidate-test');

const USAGE = 'usage: shipyard route --event <name> --repo <owner>/<name> --area <area> --default-branch <branch> [--action <action>] [--args <json>] [--ref <ref>] [--base <branch>] [--pr <number>] [--dir <checkout>] [--rev <commit>] [--facts <file>] [--candidate-test present|absent] [--test-shipped] [--ship-hook] [--pr-action <action>] [--sender-id <id>] [--sender <login>]';
const FLAGS = {
  '--event': 'event',
  '--action': 'action',
  '--args': 'args',
  '--ref': 'ref',
  '--base': 'base',
  '--pr': 'pr',
  '--repo': 'repo',
  '--area': 'area',
  '--default-branch': 'defaultBranch',
  '--dir': 'dir',
  '--rev': 'rev',
  '--facts': 'facts',
  '--candidate-test': 'candidateTest',
  '--pr-action': 'prAction',
  '--sender-id': 'senderId',
  '--sender': 'sender',
};
const PRESENCE = { present: true, absent: false };
// `--test-shipped`: the repo's default branch holds `.github/workflows/test-shipped.yml`, the file the `after-ship` job starts. The caller
// says so, as the file is read on the default branch, which the event's commit (a release branch) may not be.
// `--ship-hook`: the pushed release branch holds `.github/workflows/ship.yml`, the repo's own deploy, which the router's `ship-hook` job starts
// for a service, docs site or Shipyard-kind repo that owns neither `ship` nor `tag` (lib/route.js `shipHookApplies`). The caller reads
// the file on that branch and says so.
const SWITCHES = { '--test-shipped': 'testShipped', '--ship-hook': 'shipHook' };

// What GitHub holds about the repo that a setting may default to, from the JSON file `--facts` names: `{description, homepage,
// license}`, each a string or null (the router's `gh api repos/<repo> --jq` projection, which also holds the default branch and the
// area for its own shell, and route ignores them). A license
// GitHub could not name (`NOASSERTION`, `null`) is no license. No `--facts` is no facts; a file that cannot be read or is not that JSON is an error.
function readFacts(file) {
  if (!file) return {};
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ReleaseError(`--facts ${file} is not the repo's facts as JSON: ${String(e.message).split('\n')[0]}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new ReleaseError(`--facts ${file} must hold a JSON map of description, homepage and license`);
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const license = text(data.license);
  return { description: text(data.description), homepage: text(data.homepage), license: license && !/^NOASSERTION$/i.test(license) ? license : undefined };
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { dir: '.', rev: 'HEAD' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nPrints the flows to run for the event as JSON: {event, action, branch, args, flows, skipped, message, inputs}, inputs being what the router's jobs pass to the flows that run. A flow the repo owns (its \`own\` list, or a workflow of its own that runs it) is never listed. With --test-shipped (the default branch holds .github/workflows/test-shipped.yml) a push also starts that file after the ship. Pass --ship-hook when the pushed branch holds .github/workflows/ship.yml: a push of a service, docs-site or shipyard repo that owns neither ship nor tag then starts it (the ship-hook flow), and tags once it passes. See README § The router's decision.\n`);
      return 0;
    }
    const event = need(opts, 'event', '--event');
    const repo = opts.repo || env.GITHUB_REPOSITORY;
    if (!repo) throw new ReleaseError('--repo is required, as <owner>/<name> (or set GITHUB_REPOSITORY)');
    const area = need(opts, 'area', '--area');
    const defaultBranch = need(opts, 'defaultBranch', '--default-branch');
    const dir = path.resolve(opts.dir);
    if (opts.candidateTest !== undefined && !Object.hasOwn(PRESENCE, opts.candidateTest)) {
      throw new ReleaseError(`--candidate-test must be present or absent, not ${JSON.stringify(String(opts.candidateTest).slice(0, 40))}`);
    }

    // Warnings are the loader's own to print on the steps that read the file for its values; the router only reads `kind`
    // and the lists, so it says nothing of them. The one thing it says is the refusal of a key that is no longer read (below).
    const loaded = loadRepoConfigAt({ dir, rev: opts.rev }, { warn: () => {} });
    if (loaded.file !== YAML_FILE) throw new ReleaseError(`${YAML_FILE} is not in ${opts.rev} of ${dir}: only a repo that holds it is routed`);
    // A refused key (`REFUSED` in lib/config.js) is left out of the config, so nothing acts on it; the job's log says why.
    for (const e of loaded.errors) {
      if (REFUSED_KEYS.some((key) => e.startsWith(`${key} `))) err.write(`::warning title=Release router::${escapeData(`${YAML_FILE}: ${e}`)}\n`);
    }
    const facts = { defaultBranch, ...readFacts(opts.facts) };
    const { settings } = resolveConfig(loaded.config, { repo, area, facts });
    const files = workflowFiles(dir, opts.rev);
    const owned = ownedByWorkflows(files.map((f) => f.text));
    const candidateTest = opts.candidateTest !== undefined ? PRESENCE[opts.candidateTest] : files.some((f) => f.file === CANDIDATE_TEST_FILE);

    // The event's sender, by account ID: empty (an event with none, or a run by hand) is none.
    let senderId = null;
    if (opts.senderId !== undefined && opts.senderId !== '') {
      if (!/^[1-9][0-9]{0,15}$/.test(opts.senderId)) throw new ReleaseError(`--sender-id must be the sender's account ID, a positive whole number, not ${JSON.stringify(String(opts.senderId).slice(0, 40))}`);
      senderId = Number(opts.senderId);
    }
    const decision = route({
      event,
      action: opts.action,
      args: opts.args,
      ref: opts.ref,
      base: opts.base,
      settings,
      owned,
      candidateTest,
      testShipped: opts.testShipped === true,
      shipHook: opts.shipHook === true,
      prAction: opts.prAction || undefined,
      senderId,
      senderLogin: opts.sender || null,
      area,
    });
    // `announceAfterShip` holds the announcement until test-shipped.yml passes; with no such file on the default branch it holds
    // nothing, and the announcement follows the tag as it always did. The push's log says so, as the config check does.
    if (settings.announceAfterShip === true && event === 'push' && decision.flows.includes('announce') && !decision.flows.includes('after-ship')) {
      err.write(`::warning title=Release router::${escapeData(`${YAML_FILE}: announceAfterShip has no effect: ${defaultBranch} holds no .github/workflows/test-shipped.yml, so the release is announced from its tag, as without the key`)}\n`);
    }
    // A `branch` dispatch that runs names its asking run, and nothing else.
    if (decision.flows.includes('branch')) branchRunOf(decision.args);
    // The goreleaser file names the Homebrew archive when the config does not: read as text, from git, never run. With
    // build.environments, each environment's file (lib/config.js holds each to a path inside the repo), as each builds its own targets.
    const needsArchive = settings.kind === 'go-cli' && settings.homebrew && !settings.homebrew.archive;
    const readFile = (file) => git(dir, ['show', `${opts.rev}:${file}`], { allowFail: true }) || null;
    const envs = settings.build && Array.isArray(settings.build.environments) ? settings.build.environments : [];
    const goreleaserFiles = envs.length ? [...new Set(envs.map((e) => (e && typeof e.goreleaser === 'string' && e.goreleaser) || GORELEASER_FILE))] : [GORELEASER_FILE];
    const goreleaser = needsArchive ? (envs.length ? goreleaserFiles.map((file) => ({ file, text: readFile(file) })) : readFile(GORELEASER_FILE)) : null;
    const inputs = routerInputs({
      decision, settings, repo, pr: opts.pr, ciWorkflows: ciWorkflowsOf(files), goreleaser, owned, tagFromShipped: callerSignal(dir, opts.rev) === 'shipped' && shippedMergesBack(dir, opts.rev), candidateTest,
    });
    out.write(`${JSON.stringify({ ...decision, inputs }, null, 2)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof RouteError || e instanceof ReleaseError || e instanceof ConfigResolveError) {
      const text = String(e.message).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :');
      err.write(`shipyard route: ${text}\n${e instanceof ReleaseError && /^(unknown option|unexpected argument|--)/.test(e.message) ? `${USAGE}\n` : ''}`);
      return 2;
    }
    throw e;
  }
}

module.exports = { run, USAGE };
