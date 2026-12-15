'use strict';

// `shipyard hub-due --org <org> --area <area> --out <file> [--app-id <id>] [--tag-prefix <prefix>] [--announce] [--ask-channels <map>]`: the poll of the
// hub's central steps (docs/release-hub.md). Lists the org's repos whose `release_area` is the area, as the central start reads them,
// and for each finds the gates, the tags and the release branches that are due (lib/hub-due.js), and with `--announce` (which needs
// `--app-id`, the hub App's id) the oldest release the hub App tagged and has not announced, and with `--ask-channels` (the caller's map of repo-name prefix to Slack
// channel, which also needs `--app-id`, the App whose notes say a release PR was asked about) each open release PR of a repo the map
// names that the Slack ask would accept and the App has not asked about. Writes `[{ repo, pr, step }]` as JSON to
// `--out` (a `branch` step is `{ repo, step }`, with no PR), for the workflow to start one run of each, and writes nothing to any repo. Every call it makes to GitHub is counted and the count is
// printed, so the cost of the poll is in each run's log.
//
// Reads with GITHUB_TOKEN (or GH_TOKEN): the Start App's, which reads every repo of the org.
// Exit 0 when the list is written (a repo that could not be read is a warning, and left out); 2 when it could not run.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { dueSteps } = require('./hub-due');
const { parseAskChannels } = require('./hub-ask');
const { currentOf } = require('./shipyard-version');

const USAGE = 'usage: shipyard hub-due --org <org> --area <release_area> --out <file> [--app-id <id>] [--tag-prefix <prefix>] [--announce] [--ask-channels <map>]';
const FLAGS = {
  '--org': 'org', '--area': 'area', '--out': 'out', '--app-id': 'appId', '--tag-prefix': 'tagPrefix', '--ask-channels': 'askChannels',
};
// `--announce` takes no value: it also looks for the announce step, which only `--app-id` can name the hub bot for.
const SWITCHES = { '--announce': 'announce' };

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { tagPrefix: 'v' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-hub.md.\n`);
      return 0;
    }
    const org = need(opts, 'org', '--org');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org)) throw new ReleaseError(`--org must be an org's name, not ${JSON.stringify(org).slice(0, 60)}`);
    const area = need(opts, 'area', '--area');
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(area)) throw new ReleaseError(`--area must be a release area's name, not ${JSON.stringify(area).slice(0, 60)}`);
    const file = need(opts, 'out', '--out');
    if (opts.appId !== undefined && !/^[1-9][0-9]{0,15}$/.test(opts.appId)) throw new ReleaseError('--app-id must be the id of a GitHub App (digits)');
    if (opts.announce && opts.appId === undefined) throw new ReleaseError('--announce needs --app-id, the hub App whose Shipped comments name the releases to announce');
    // The map is read by the same parser the ask job uses. A bad line is a warning and no ask is started: the caller's map is not
    // the gate's or the tag's, and a mistake in it never stops either.
    let askChannels = null;
    try {
      askChannels = parseAskChannels(opts.askChannels);
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      out.write(`::warning title=Hub due::${escapeData(`--ask-channels: ${e.message}, so no ask is started this time`)}\n`);
    }
    if (askChannels && askChannels.length && opts.appId === undefined) throw new ReleaseError('--ask-channels needs --app-id, the hub App whose notes say a release PR was asked about');
    if (!/^[A-Za-z0-9._-]*$/.test(opts.tagPrefix)) throw new ReleaseError(`--tag-prefix ${JSON.stringify(opts.tagPrefix).slice(0, 40)} is not a tag prefix`);
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token) throw new ReleaseError('hub-due needs GITHUB_TOKEN, a token that reads the org\'s repos');

    // Every request the client sends, retries included, is one call.
    let calls = 0;
    const realFetch = io.fetch || globalThis.fetch;
    const fetchImpl = (...args) => {
      calls += 1;
      return realFetch(...args);
    };
    const github = createClient({
      token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, fetchImpl, sleep: io.sleep,
    });
    const found = await dueSteps({
      github, org, area, appId: opts.appId === undefined ? null : Number(opts.appId), tagPrefix: opts.tagPrefix, now: (io.now || Date.now)(),
      announce: opts.announce === true, askChannels, current: currentOf(io),
      warn: (line) => out.write(`::warning title=Hub due::${escapeData(line)}\n`),
    });
    const steps = found.due.map(({ repo, pr, step }) => (pr === undefined ? { repo, step } : { repo, pr, step }));
    fs.writeFileSync(file, `${JSON.stringify(steps, null, 2)}\n`);
    for (const d of found.due) out.write(`Due: ${d.step} of ${d.repo}${d.pr === undefined ? '' : `#${d.pr}`}: ${d.why}.\n`);
    for (const f of found.failed) {
      let said = `${f.repo} could not be read, so no gate or tag of it is started this time: ${f.error}`;
      if (f.step === 'branch') said = `${f.repo}'s runs could not be read, so its branch step is not started this time: ${f.error}`;
      if (f.step === 'ask') said = `${f.repo}'s open release PRs could not be read for an ask, so none is started this time: ${f.error}`;
      if (f.step === 'announce') said = `${f.repo}'s announcements could not be read, so none is started this time: ${f.error}`;
      out.write(`::warning title=Hub due::${escapeData(said)}\n`);
    }
    out.write(`hub-due: ${found.repos.length} repo${found.repos.length === 1 ? '' : 's'} in ${area}, ${steps.length} step${steps.length === 1 ? '' : 's'} due, ${calls} call${calls === 1 ? '' : 's'} to GitHub.\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    err.write(`shipyard hub-due: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
