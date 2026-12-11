'use strict';

// `shipyard ship-version`: the first job of a repo's own `.github/workflows/ship.yml`, run by the published reusable workflow
// `turbot/shipyard-workflows/.github/workflows/ship-version.yml@v0` (workflows/ship-version.yml). It takes no options: everything it
// reads is the run's own environment and GitHub (lib/ship-version.js says what it checks and in which order).
//
//   GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_TRIGGERING_ACTOR (else GITHUB_ACTOR), and
//   GH_TOKEN or GITHUB_TOKEN (contents: read and pull-requests: read).
//
// A release merge it lets ship writes `version`, `tag`, `pr` and `redeploy` (`true` or `false`) as `key=value` lines to stdout
// and, when GITHUB_OUTPUT is set, to that file, and prints a notice saying whether this is the release's ship or a redeploy
// (after which no tag follows: the release is tagged already). Exit 0.
// Any other start prints `::error::<why>` and exits 1, so no later step of the job runs.
// Exit 2: it could not run (no repo, no token, GitHub could not be read).

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { ReleaseError } = require('./release-git');
const { escapeData } = require('./changelog-line-command');
const { shipVersion } = require('./ship-version');
const { currentOf } = require('./shipyard-version');

const USAGE = 'usage: shipyard ship-version\n'
  + '       takes no options: it reads GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_TRIGGERING_ACTOR\n'
  + '       (else GITHUB_ACTOR) and GH_TOKEN or GITHUB_TOKEN, as the version job of a repo\'s ship.yml';

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    if (argv.length) throw new ReleaseError(`unexpected argument ${JSON.stringify(String(argv[0]).slice(0, 60))}: ship-version takes no options`);
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('ship-version needs GITHUB_REPOSITORY, as <owner>/<name>');
    const token = env.GH_TOKEN || env.GITHUB_TOKEN;
    // The client is made only with a token; with none, the checks that need no GitHub still refuse a wrong start.
    const github = io.github || (token ? createClient({ token, apiUrl: env.GITHUB_API_URL, sleep: io.sleep }) : null);

    const result = await shipVersion({
      github,
      repo,
      event: env.GITHUB_EVENT_NAME,
      ref: env.GITHUB_REF,
      sha: env.GITHUB_SHA,
      actor: env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR,
      current: currentOf(io),
    });
    if (!result.ok) {
      out.write(`::error::${escapeData(result.why)}\n`);
      err.write(`shipyard ship-version: ${result.why}\n`);
      return 1;
    }
    const answer = [`version=${result.version}`, `tag=${result.tag}`, `pr=${result.pr}`, `redeploy=${result.redeploy}`];
    out.write(result.redeploy
      ? `::notice title=Ship version::A redeploy of ${result.tag} (release PR #${result.pr}), which is tagged already: no tag follows this run.\n`
      : `::notice title=Ship version::The ship of ${result.tag} (release PR #${result.pr}), which is not tagged yet: Shipyard tags it once its ship passes.\n`);
    out.write(`${answer.join('\n')}\n`);
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${answer.join('\n')}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    out.write(`::error title=Ship version::${escapeData(e.message)}\n`);
    err.write(`shipyard ship-version: ${e.message}\n`);
    if (/^unexpected argument/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
