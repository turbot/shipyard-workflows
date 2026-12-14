'use strict';

// `shipyard after-ship-report --tag <tag> --results <json> [--wait-minutes <n>]`: the report of the repo's `test-shipped.yml`, run on the
// default branch, where the `slack` environment lets it post (workflows/after-ship-report.yml). The router's `after-ship` job started
// the workflow and waited for it (lib/after-ship-command.js); this step says what became of it:
//
//   - one reply in the Slack thread of the release's ask (the channel and thread the ask's note on the release PR keeps); a repo that
//     was never asked has no thread, and the reply goes to `ask.channel` as a message of its own, or, with no channel either, nowhere;
//   - one comment on the release PR, which also keeps the run from reporting twice.
//
// A pass is one short reply with no tag. Anything else (a failure, a time-out, a workflow that did not start) tags the area's approvers:
// the logins of `people.tag` where the repo names them, else every entry of `SHIPYARD_APPROVERS`. The repo is `GITHUB_REPOSITORY`.
//
// The dispatch's tag and results are read as untrusted: the release is the one `announce` finds for the tag (lib/announce.js
// `findRelease`), and each result is read from its run on GitHub (`backedResults`), so the report states nothing GitHub does not hold.
//
// Exit 0 when reported (or already reported, or nowhere to report to); 1 when the tag is no release of this repo or a result names
// a workflow or run GitHub does not back, with nothing posted; 2 when it could not run
// (a bad option, no Slack token, Slack or GitHub refusing a write). A missing approver list on a failure still posts the reply, with no
// tags, and then exits 2 naming the variable.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { createSlackClient, SlackError } = require('./slack');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const { loadReaderConfig } = require('./reader-config');
const { findRelease } = require('./announce');
const { openersOf } = require('./openers');
const { currentOf } = require('./shipyard-version');
const { LOGIN, slackText } = require('./ask');
const { readNotes, readApprovers, CHANNEL } = require('./ask-command');
const {
  RELEASE_TAG, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, resultsOf, runMisfit, resultOfRun, newestRun, tiedRun, passedAll, reportText, reportComment,
} = require('./after-ship');
const { reportOf } = require('./live-hold');

const USAGE = 'usage: shipyard after-ship-report --tag <tag> --results <json> [--wait-minutes <1-180>] [--tag-prefix <prefix>] [--note-author <login,login>]';
const FLAGS = {
  '--tag': 'tag', '--results': 'results', '--wait-minutes': 'wait', '--tag-prefix': 'tagPrefix', '--note-author': 'noteAuthor',
};
const MARKER_PATTERN = /<!-- shipyard:after-ship (\{[^\n]*?\}) -->/;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;
const PREFIX = /^[A-Za-z0-9._-]{0,50}$/;
// The repo's own post-ship test, the one workflow the `after-ship` job starts, when the default branch holds it.
const SHIPPED_FILE = 'test-shipped.yml';

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

// One short code for the results, so a run again with the same runs is the same report and a new run (a job run again) is a new one.
// For a repo that sets `announceAfterShip` the digest also holds whether the results prove the release, so a read of the same run that
// ties it to the release (or no longer does) is a new report, never "already reported".
const digestOf = (tag, results, proved) => crypto.createHash('sha256').update(JSON.stringify(proved === undefined ? [tag, results] : [tag, results, proved])).digest('hex').slice(0, 16);

// The comment on the release PR is `reportComment`'s (lib/after-ship.js), the one shape lib/live-hold.js reads as a report.

// Whether a comment of the job's own already holds this report.
const reported = (comments, trusted, digest) => comments.some((c) => {
  if (!c || !c.user || !trusted.has(String(c.user.login).toLowerCase())) return false;
  const m = MARKER_PATTERN.exec(String(c.body || ''));
  if (!m) return false;
  try {
    return JSON.parse(m[1]).digest === digest;
  } catch {
    return false;
  }
});

// The people to tag: `people.tag` of the repo's config where it names some, else every approver. A login the config names with no
// entry in the list is not tagged. Throws a ReleaseError naming `SHIPYARD_APPROVERS` when the list is unusable.
function mentionsOf({ approversText, wanted, warn }) {
  const approvers = readApprovers(approversText, warn);
  const entries = wanted && wanted.length ? wanted.map((l) => approvers.get(l.toLowerCase())).filter(Boolean) : [...approvers.values()];
  return entries.map((e) => e.id);
}

/**
 * The results as GitHub holds them, in the order given; a Refusal naming the first that GitHub does not back. Each workflow must be
 * the one the repo runs after a ship: `test-shipped.yml`, where the default branch holds that file. A result that names a run is read
 * from that run, which must be one the `after-ship` job could have started (`runMisfit`), and states what the run came to, whatever the dispatch said. A result with no run (`run: 0`, whatever its result: no
 * run appeared in the job's wait) is read from the newest run of the workflow that fits whose name names the release's tag, else from
 * the newest that fits, which may have appeared since, and is `not-started` only when there is none; it never refuses the report.
 * Returns `{ checked, tied }`: the results, and the workflows whose result is of a run that is this release's for sure: one the job
 * named (`run > 0`), or one found by a later look that names the tag. Any other late look may be another release's run, so it ties
 * to nothing. A read that fails is thrown, and nothing is posted.
 */
async function backedResults({
  github, repo, results, release,
}) {
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new ReleaseError(`the default branch of ${repo} could not be read, so no result can be checked: nothing is posted`);
  const since = await github.commitDate(repo, release.sha);
  if (!Number.isFinite(Date.parse(String(since)))) throw new ReleaseError(`GitHub gave no date for ${release.sha.slice(0, 7)}, the commit ${release.tag} names, so no run can be checked: nothing is posted`);
  let shippedHeld = null;
  const seen = new Set();
  const checked = [];
  const tied = new Set();
  for (const [i, r] of results.entries()) {
    const name = `results[${i}] (${r.workflow})`;
    if (seen.has(r.workflow)) throw new Refusal(`${name} names a workflow an earlier result names, and each is reported once: nothing is posted`);
    seen.add(r.workflow);
    let listed = false;
    if (r.workflow === SHIPPED_FILE) {
      if (shippedHeld === null) shippedHeld = Boolean(await github.getFile(repo, `.github/workflows/${SHIPPED_FILE}`, defaultBranch));
      listed = shippedHeld;
    }
    if (!listed) {
      const shipped = r.workflow === SHIPPED_FILE ? `${defaultBranch} holds no .github/workflows/${SHIPPED_FILE}` : `only .github/workflows/${SHIPPED_FILE} on ${defaultBranch} is`;
      throw new Refusal(`${name} is not a workflow ${repo} runs after a ship: ${shipped}. Nothing is posted`);
    }
    const at = {
      repo, workflow: r.workflow, defaultBranch, since,
    };
    if (r.run > 0) {
      const run = await github.getWorkflowRun(repo, r.run);
      if (!run) throw new Refusal(`${name} names run ${r.run}, which is not a run of ${repo}: nothing is posted`);
      const misfit = runMisfit(run, at);
      if (misfit) throw new Refusal(`${name} names run ${r.run}, which ${misfit}: nothing is posted`);
      checked.push(resultOfRun(r.workflow, { ...run, id: r.run }));
      tied.add(r.workflow);
      continue;
    }
    let runs;
    try {
      runs = await github.listDispatchedRuns(repo, r.workflow);
    } catch (e) {
      // GitHub has no such workflow file: it has no run either.
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      runs = [];
    }
    const list = Array.isArray(runs) ? runs : [];
    const named = tiedRun(list, at, release.tag);
    const late = named || newestRun(list, at);
    checked.push(late ? resultOfRun(r.workflow, late) : { workflow: r.workflow, result: 'not-started', run: 0 });
    if (named) tied.add(r.workflow);
  }
  return { checked, tied };
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const warn = (text) => err.write(`::warning title=after-ship report::${escapeData(text)}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, { tagPrefix: 'v' });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-gate.md, "What test-shipped.yml reports".\n`);
      return 0;
    }
    if (!opts.tag || !RELEASE_TAG.test(opts.tag)) throw new ReleaseError('--tag is required: the release tag, such as v1.5.0');
    if (!PREFIX.test(opts.tagPrefix)) throw new ReleaseError('--tag-prefix must be a short tag prefix');
    if (opts.results === undefined) throw new ReleaseError('--results is required: the results as JSON');
    let results;
    try {
      results = resultsOf(JSON.parse(opts.results));
    } catch (e) {
      throw new ReleaseError(e instanceof TypeError ? `--results ${e.message}` : '--results must be JSON');
    }
    if (opts.wait !== undefined && (!/^[0-9]{1,3}$/.test(opts.wait) || Number(opts.wait) < 1 || Number(opts.wait) > MAX_WAIT_MINUTES)) {
      throw new ReleaseError(`--wait-minutes is a number of minutes, 1 to ${MAX_WAIT_MINUTES}`);
    }
    const authors = list(opts.noteAuthor === undefined ? 'github-actions[bot]' : opts.noteAuthor);
    if (authors.some((l) => !AUTHOR.test(l))) throw new ReleaseError('--note-author must be a list of GitHub logins');
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) throw new ReleaseError('GITHUB_REPOSITORY is required, as <owner>/<name>');

    const github = io.github || createClient({
      token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep,
    });

    // The release, checked as the announcement checks it (lib/announce.js `findRelease`): a real tag at the merge commit of a merged
    // release PR whose title and marker name the tag, opened by one of the release automation's accounts, with its release data.
    // The report runs only through the router, so the repo is on shipyard.yml and the openers are Shipyard's own (lib/openers.js).
    const found = await findRelease({
      github, repo, tag: opts.tag, prefix: opts.tagPrefix, openers: openersOf(), current: currentOf(io),
    });
    if (found.skip) throw new Refusal(found.skip);
    const { release } = found;
    const u = { repo, prNumber: release.number };

    // The repo's config, at the release PR's base: where it asks (`ask.channel`) and whom it tags (`people.tag`).
    let channelOfRepo = null;
    let wanted = null;
    // Whether the repo's config at its release base sets `announceAfterShip`: the one thing known of the key when the config at the
    // tag cannot be read (below), so a repo without it is told nothing about it.
    let keyAtBase = false;
    try {
      const { config } = await loadReaderConfig({ github, repo, ref: release.base }, { warn });
      keyAtBase = Boolean(config && config.announceAfterShip === true);
      if (config && config.ask && typeof config.ask.channel === 'string' && CHANNEL.test(config.ask.channel)) channelOfRepo = config.ask.channel;
      if (config && config.people && Array.isArray(config.people.tag) && config.people.tag.every((l) => typeof l === 'string' && LOGIN.test(l))) wanted = config.people.tag;
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      warn(`the repo's config could not be read (${e.message}), so every approver is tagged and no channel is assumed`);
    }

    // Every result, read from GitHub: nothing is posted until each one is. Only a pass of a run that is this release's for sure proves
    // it live (`passed` in the comment's state, lib/live-hold.js): one the `after-ship` job named, or one a later look finds by the
    // tag in its name. A run found by that look otherwise may be another release's.
    const backed = await backedResults({
      github, repo, release, results,
    });
    results = backed.checked;
    const named = results.every((r) => backed.tied.has(r.workflow));

    const waitMinutes = opts.wait === undefined ? DEFAULT_WAIT_MINUTES : Number(opts.wait);

    // Whether the release is live only once proved: `announceAfterShip` at the commit the tag names, as the announcement reads it
    // (lib/live-hold.js). The workflow is test-shipped.yml on the default branch, or backedResults above refused the report. A config
    // that cannot be read says nothing of the key: only a repo whose config at its release base sets it is told the report cannot
    // say whether the release is live; any other repo is told nothing new.
    let liveAfterShip = false;
    let page = false;
    try {
      const { config } = await loadReaderConfig({ github, repo, ref: release.sha }, { warn: () => {} });
      liveAfterShip = Boolean(config && config.announceAfterShip === true);
      page = Boolean(config && config.announce && config.announce.page);
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      if (keyAtBase) warn(`the repo's config at ${release.tag} could not be read (${e.message}), so the report does not say whether the release is live`);
    }

    const proved = named && passedAll(results);
    // `proved-now` tells the router that the release is proved: its `late-announce` job then starts the announcement (the post and the "Live in" comments),
    // whatever the merge's own run is doing (lib/late-announce-command.js). The page is not started: the merge run's `page-proved` job writes it.
    // It is set by the first report that proves the release and by the same report run again (it is already on the PR): starting the announcement
    // again is safe. A second, different report of a release an earlier report proved leaves it empty.
    const askLateAnnounce = () => {
      if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, 'proved-now=true\n');
    };
    const digest = digestOf(opts.tag, results, liveAfterShip ? proved : undefined);
    const trusted = new Set(authors.map((l) => l.toLowerCase()));
    const comments = await github.listIssueComments(repo, release.number);
    if (reported(comments, trusted, digest)) {
      out.write(`Already reported on #${release.number}: nothing more is posted.\n`);
      // A report that proved the release but failed after its comment (Slack refused the reply) was never followed by the held
      // announcement: run again, it asks for it, which is safe at any time because each output reads what an earlier run did.
      if (liveAfterShip && proved) askLateAnnounce();
      return 0;
    }
    // A pass that proves the release after an earlier report did not (a test that was still running when Shipyard stopped waiting, or
    // none had a report yet): the held announcement is run again by the router (`proved-now` below).
    const newlyProved = liveAfterShip && proved && !comments.some((c) => {
      const earlier = reportOf(c, opts.tag);
      return earlier && earlier.passed === true;
    });
    // A run still running that is this release's for sure (the job named it): the one whose later pass proves the release when the
    // report is read again. A run found by a later look that names no tag may be another release's, so no re-run can prove it.
    const pending = liveAfterShip ? results.find((r) => r.result === 'timed-out' && r.run > 0 && backed.tied.has(r.workflow)) : null;
    const { headline, lines } = reportText({
      tag: opts.tag, results, repo, serverUrl: env.GITHUB_SERVER_URL || 'https://github.com', waitMinutes, liveAfterShip, proved, pending, page,
    });

    // Who to tag: nobody for a pass. A list that cannot be read still lets the reply go, untagged, and fails the run at the end.
    let mentions = [];
    let listProblem = null;
    if (!passedAll(results)) {
      try {
        mentions = mentionsOf({ approversText: env.SHIPYARD_APPROVERS, wanted, warn });
      } catch (e) {
        if (!(e instanceof ReleaseError)) throw e;
        listProblem = e;
        warn(`${e.message}: the reply names no one`);
      }
    }

    let slackProblem = null;
    // The Slack reply: in the ask's thread, else in the repo's channel, else nowhere.
    const notes = await readNotes({ github, u, authors });
    const thread = notes[0] ? { channel: notes[0].state.channel, threadTs: notes[0].state.ts } : null;
    const target = thread ? thread.channel : channelOfRepo;
    if (!target) {
      warn('the release has no Slack thread (it was never asked about) and the repo sets no ask.channel, so nothing is posted in Slack; the comment on the release PR is the report');
    } else {
      try {
        const token = env.SHIPYARD_SLACK_BOT_TOKEN;
        if (!io.slack && !token) throw new SlackError('SHIPYARD_SLACK_BOT_TOKEN is not set');
        const slack = io.slack || createSlackClient({ token, apiUrl: env.SLACK_API_URL || undefined });
        const hello = mentions.length ? `Hi ${mentions.map((id) => `<@${id}>`).join(' ')}, ` : '';
        const said = slackText(headline, 300);
        const text = `${hello}${hello ? said.charAt(0).toLowerCase() + said.slice(1) : said}\n${lines.map((l) => `• ${l}`).join('\n')}`;
        await slack.postMessage(target, text, thread ? { threadTs: thread.threadTs } : {});
        out.write(`Reported in Slack${thread ? ' in the release\'s thread' : ` in ${target}`}.\n`);
      } catch (e) {
        // For a repo that sets `announceAfterShip` the comment is the proof the announcement reads (lib/live-hold.js): a Slack that
        // fails never keeps it from the release PR. The run still fails, naming Slack's error, once the comment is made.
        if (!liveAfterShip || !(e instanceof SlackError)) throw e;
        slackProblem = e;
        warn(`the Slack reply failed (${e.message}); the comment on the release PR is made anyway, because the announcement reads it`);
      }
    }

    // A named run still running when the report is made is the one that proves the release once it passes: the comment keeps its id, so
    // a hold says what proves it with no new test (lib/live-hold.js).
    await github.createIssueComment(repo, release.number, reportComment({
      headline, lines, tag: opts.tag, digest, passed: proved, late: pending ? pending.run : undefined,
    }));
    out.write(`Reported on #${release.number}.\n`);
    if (newlyProved) askLateAnnounce();
    if (slackProblem) throw slackProblem;
    if (listProblem) throw listProblem;
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard after-ship-report: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof SlackError)) throw e;
    err.write(`shipyard after-ship-report: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no|must))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
