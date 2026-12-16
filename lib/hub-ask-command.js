'use strict';

// `shipyard hub-ask --repo <owner>/<name> --pr <number> --app-id <id> --ask-channels <map> [--area <release_area>] [--kind <kind>]
// [--armed-label <label>] [--fleet-logins <a,b>]`: the Slack ask of one open release PR of a hub plugin, run from turbot/shipyard's
// `hub-release` workflow (docs/release-hub.md, "The Slack ask"). A plugin repo has no `slack` environment and cannot see the Slack
// token, so the ask runs here, in the plugin's place: it is `shipyard ask --pr` (docs/release-ask.md) for that PR, with what the plugin
// repo cannot hold given from outside:
//   - the repo is checked first, as the gate and the tag check it: its `release_area` is `--area` and its config on `main` has `--kind`;
//   - the channel is the caller's map's line for the repo's name (`--ask-channels`, lib/hub-ask.js), never the plugin's `ask.channel`;
//   - the approvers are `SHIPYARD_APPROVERS`, a variable of the `hub-release` environment: no plugin repo keeps a copy;
//   - the notes that keep it from asking twice are the hub App's own (`--note-app`), so nobody who can comment on a release PR stops it.
// The rest is the ask's: who is tagged, what it says, that it asks at most twice (`askHold`), and that it never reads an approver from anywhere but the list.
//
// A missing or unusable approver list, or a missing Slack token, posts nothing and is exit 2, naming what is missing and where it is
// set. It never falls back to "any person's approval". The release itself is another run, so nothing here stops its gate or its tag.
//
// Tokens: GITHUB_TOKEN is the hub App's, for the one plugin repo (contents read, pull requests write for the note, issues read);
// SHIPYARD_SLACK_BOT_TOKEN posts. Exit 0 when it asked or had nothing to do; 1 when refused (the PR is not ready to be asked about, or
// the repo has no channel in the map); 2 when it could not run.

const { createClient, GitHubError } = require('./github');
const { SlackError } = require('./slack');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const { KINDS } = require('./config');
const { kindList } = require('./kinds');
const { show } = require('./tag');
const { checkHubRepo } = require('./hub-due');
const { parseAskChannels, channelFor } = require('./hub-ask');
const ask = require('./ask-command');

const USAGE = 'usage: shipyard hub-ask --repo <owner>/<name> --pr <number> --app-id <id> --ask-channels <map> [--area <release_area>] [--kind <kind>] [--armed-label <label>] [--fleet-logins <a,b>]';
const FLAGS = {
  '--repo': 'repo', '--pr': 'pr', '--app-id': 'appId', '--ask-channels': 'askChannels', '--area': 'area', '--kind': 'kind',
  '--armed-label': 'armedLabel', '--fleet-logins': 'fleetLogins',
};
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const WHERE = 'the hub-release environment of turbot/shipyard';

const positive = (value) => (/^[1-9][0-9]{0,15}$/.test(String(value ?? '')) ? Number(value) : null);

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const fail = (e) => {
    if (e instanceof Refusal) {
      err.write(`shipyard hub-ask: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof SlackError)) throw e;
    err.write(`shipyard hub-ask: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|must))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  };
  try {
    const opts = parseOptions(argv, FLAGS, { askChannels: '' });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-hub.md.\n`);
      return 0;
    }
    if (!opts.repo) throw new ReleaseError('--repo is required, as <owner>/<name>');
    if (!REPO.test(opts.repo) || opts.repo.includes('..')) throw new ReleaseError(`--repo must be a repo, as <owner>/<name>, not ${show(opts.repo, 60)}`);
    if (opts.pr === undefined) throw new ReleaseError('--pr is required, the number of the open release PR');
    if (!positive(opts.pr)) throw new ReleaseError(`--pr must be a PR number, not ${show(opts.pr, 30)}`);
    if (opts.appId === undefined) throw new ReleaseError('--app-id is required, the hub App whose notes say a release PR was asked about');
    if (!positive(opts.appId)) throw new ReleaseError('--app-id must be the id of a GitHub App (digits)');
    if (opts.area !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.area)) throw new ReleaseError(`--area must be a release area's name, not ${show(opts.area, 60)}`);
    if (opts.kind !== undefined && !kindList(opts.kind)) throw new ReleaseError(`--kind must be one of ${KINDS.join(', ')} (or several joined by commas), not ${show(opts.kind, 40)}`);

    // What the ask needs, before anything is read from GitHub or posted: each missing piece is named, with where it is set. The
    // list is checked by the ask's own reader (one that is empty, not JSON or with no usable entry fails here as it does there).
    const missing = [];
    try {
      ask.readApprovers(env.SHIPYARD_APPROVERS, () => {}, WHERE);
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      missing.push(e.message);
    }
    if (!io.slack && !env.SHIPYARD_SLACK_BOT_TOKEN) {
      missing.push('SHIPYARD_SLACK_BOT_TOKEN is not set: the caller of the hub-release workflow in turbot/shipyard must pass it by name, from the secret of that name');
    }
    if (missing.length) throw new ReleaseError(`nothing was asked: ${missing.join('; ')}`);

    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });
    // The repo is one the central steps may act on, before its channel is looked up or anything about it is read.
    const facts = await checkHubRepo({
      github, repo: opts.repo, area: opts.area, kind: opts.kind, warn: (line) => err.write(`${line}\n`),
    });
    let map;
    try {
      map = parseAskChannels(opts.askChannels);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      throw new ReleaseError(`--ask-channels: ${e.message}`);
    }
    const channel = channelFor(map, opts.repo);
    if (!channel) throw new Refusal(`${opts.repo} has no channel in the caller's ask-channels map, so nothing is asked`);

    const args = ['--pr', opts.pr, '--channel', channel, '--note-app', opts.appId];
    if (facts) args.push('--area', facts.area, '--default-branch', facts.defaultBranch);
    for (const [flag, key] of [['--armed-label', 'armedLabel'], ['--fleet-logins', 'fleetLogins']]) if (opts[key]) args.push(flag, opts[key]);
    return await ask.run(args, { ...io, github, env: { ...env, GITHUB_REPOSITORY: opts.repo } });
  } catch (e) {
    return fail(e);
  }
}

module.exports = { run, USAGE };
