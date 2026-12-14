'use strict';

// `shipyard late-announce --tag <tag> [--tag-prefix <prefix>]`: the router's `late-announce` job, run after an after-ship report that
// proves a release of a repo that sets `announceAfterShip` (docs/release-announce.md, "A later pass").
//
// The announcement of such a repo is the router's `announce-proved` job in the run the release's merge started, and it writes nothing
// until the after-ship report on the release PR says the test passed (lib/live-hold.js). That run does not wait for a test that ends
// after the `after-ship` job stopped waiting. When the report is made again and proves the release, this step starts the announcement
// itself, with no new test: the `announce` action the router takes on the default branch (as a person's dispatch of it would), whose
// `shipyard announce` holds the release again unless the report proves it. It does the post and the "Live in" comments. The changelog
// page is written by the merge run's `page-proved` job, in the `release` environment on `main`, which a run of the job token cannot
// run again (the router's allow-list refuses a bot that runs another's job again), so the step says to run that job again when it has
// already ended.
//
//   - the release is the one `announce` finds for the tag (lib/announce.js `findRelease`), and the repo's config at its commit must set
//     `announceAfterShip`: any other repo is left alone;
//   - the newest report on the release PR must prove the release (`liveHold`): this step never trusts the job that started it.
//
// A merge run that has not ended is neither looked for nor waited for: its own `announce-proved` job and this step may both start the
// announcement, which is safe because each output reads what an earlier run did before it writes.
//
// Exit 0 when the announcement was started or there was nothing to start (said in the log); 1 when the tag is no release of this repo;
// 2 when it could not run (a bad option, a read or the dispatch that failed). Starting the announcement is safe at any point: each
// output reads what an earlier run did before it writes.

const { createClient, GitHubError } = require('./github');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const { loadReaderConfig } = require('./reader-config');
const { findRelease } = require('./announce');
const { openersOf } = require('./openers');
const { currentOf } = require('./shipyard-version');
const { ROUTER_WORKFLOW } = require('./dispatch-inputs');
const { RELEASE_TAG } = require('./after-ship');
const { liveHold, KEY } = require('./live-hold');

const USAGE = 'usage: shipyard late-announce --tag <tag> [--tag-prefix <prefix>]';
const FLAGS = { '--tag': 'tag', '--tag-prefix': 'tagPrefix' };
const PREFIX = /^[A-Za-z0-9._-]{0,50}$/;
const oneLine = (value, max = 160) => {
  const text = String(value).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { tagPrefix: 'v' });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-announce.md, "Live once proved".\n`);
      return 0;
    }
    if (!opts.tag || !RELEASE_TAG.test(opts.tag)) throw new ReleaseError('--tag is required: the release tag, such as v1.5.0');
    if (!PREFIX.test(opts.tagPrefix)) throw new ReleaseError('--tag-prefix must be a short tag prefix');
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) throw new ReleaseError('GITHUB_REPOSITORY is required, as <owner>/<name>');
    const github = io.github || createClient({
      token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep,
    });

    const found = await findRelease({
      github, repo, tag: opts.tag, prefix: opts.tagPrefix, openers: openersOf(), current: currentOf(io),
    });
    if (found.skip) throw new Refusal(found.skip);
    const { release } = found;

    // Only a repo that sets the key has a held announcement: another repo's was made from the tag.
    let keyed = false;
    let page = false;
    try {
      const { config } = await loadReaderConfig({ github, repo, ref: release.sha }, { warn: () => {} });
      keyed = Boolean(config && config[KEY] === true);
      page = Boolean(config && config.announce && config.announce.page);
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      throw new ReleaseError(`the repo's config at ${release.tag} could not be read (${e.message}), so whether it holds the announcement is not known`);
    }
    if (!keyed) {
      out.write(`${repo} does not set ${KEY}: ${release.tag} was announced from its tag, so nothing is started.\n`);
      return 0;
    }

    // The newest report must prove the release: the job that started this step is not trusted.
    const hold = await liveHold({
      github, repo, release, settings: null, keyed: true,
    });
    if (hold.held) {
      out.write(`${release.tag} is still held (${hold.why}), so nothing is started.\n`);
      return 0;
    }

    const ref = await github.defaultBranch(repo);
    if (!ref) throw new ReleaseError(`the default branch of ${repo} could not be read`);
    try {
      await github.dispatchWorkflow(repo, ROUTER_WORKFLOW, ref, { action: 'announce', args: JSON.stringify({ tag: release.tag }) });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      throw new ReleaseError(`the announcement of ${release.tag} could not be started (${ROUTER_WORKFLOW} on ${ref} answered ${e.status || 'nothing'}): run the router's announce action for it by hand`);
    }
    out.write(`Started the announcement of ${release.tag}: it is proved, so the #releases post and the "Live in" comments go out.\n`);
    if (page) {
      // A plain line, never a warning: an in-time pass needs nothing done, and the report already tells a person (lib/after-ship.js).
      out.write(`${release.tag}'s changelog page is written by the merge run's page-proved job, which this step cannot run again: if that job has already ended, run it again (Re-run job on the merge's run) and the page is written.\n`);
    }
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard late-announce: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    err.write(`shipyard late-announce: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no|must))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
