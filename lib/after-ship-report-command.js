'use strict';

// `shipyard after-ship-report --tag <tag> --results <json> [--wait-minutes <n>]`: the report of the repo's `afterShip` workflows, run on the
// default branch, where the `slack` environment lets it post (workflows/after-ship-report.yml). The router's `after-ship` job started
// the workflows and waited for them (lib/after-ship-command.js); this step says what became of them:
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
  RELEASE_TAG, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, resultsOf, runMisfit, resultOfRun, newestRun, passedAll, reportText,
} = require('./after-ship');

const USAGE = 'usage: shipyard after-ship-report --tag <tag> --results <json> [--wait-minutes <1-180>] [--tag-prefix <prefix>] [--note-author <login,login>]';
const FLAGS = {
  '--tag': 'tag', '--results': 'results', '--wait-minutes': 'wait', '--tag-prefix': 'tagPrefix', '--note-author': 'noteAuthor',
};
const MARKER = 'shipyard:after-ship';
const MARKER_PATTERN = /<!-- shipyard:after-ship (\{[^\n]*?\}) -->/;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;
const PREFIX = /^[A-Za-z0-9._-]{0,50}$/;
// The repo's own post-ship test, which the `after-ship` job starts beside `afterShip` when the default branch holds it.
const SHIPPED_FILE = 'test-shipped.yml';

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

// One short code for the results, so a run again with the same runs is the same report and a new run (a job run again) is a new one.
const digestOf = (tag, results) => crypto.createHash('sha256').update(JSON.stringify([tag, results])).digest('hex').slice(0, 16);

// The comment on the release PR: the lines for a person, then the state only a machine reads. `>` is escaped so nothing in it
// can close the comment early.
function commentBody({ headline, lines, tag, digest }) {
  const state = JSON.stringify({ v: 1, tag, digest }).replace(/>/g, '\\u003e');
  return `${headline}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n\n<!-- ${MARKER} ${state} -->\n`;
}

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
 * one the repo runs after a ship: in `afterShip`, its config's list at the release PR's base, or `test-shipped.yml` where the default
 * branch holds that file. A result that names a run is read from that run, which must be one the `after-ship` job could have started
 * (`runMisfit`), and states what the run came to, whatever the dispatch said. A result with no run (`run: 0`, whatever its result: no
 * run appeared in the job's wait) is read from the newest run of the workflow that fits, which may have appeared since, and is
 * `not-started` only when there is none; it never refuses the report. A read that fails is thrown, and nothing is posted.
 */
async function backedResults({
  github, repo, release, results, afterShip, configProblem,
}) {
  const defaultBranch = await github.defaultBranch(repo);
  if (!defaultBranch) throw new ReleaseError(`the default branch of ${repo} could not be read, so no result can be checked: nothing is posted`);
  const since = await github.commitDate(repo, release.sha);
  if (!Number.isFinite(Date.parse(String(since)))) throw new ReleaseError(`GitHub gave no date for ${release.sha.slice(0, 7)}, the commit ${release.tag} names, so no run can be checked: nothing is posted`);
  let shippedHeld = null;
  const seen = new Set();
  const checked = [];
  for (const [i, r] of results.entries()) {
    const name = `results[${i}] (${r.workflow})`;
    if (seen.has(r.workflow)) throw new Refusal(`${name} names a workflow an earlier result names, and each is reported once: nothing is posted`);
    seen.add(r.workflow);
    let listed = Boolean(afterShip && afterShip.includes(r.workflow));
    if (!listed && r.workflow === SHIPPED_FILE) {
      if (shippedHeld === null) shippedHeld = Boolean(await github.getFile(repo, `.github/workflows/${SHIPPED_FILE}`, defaultBranch));
      listed = shippedHeld;
    }
    if (!listed) {
      if (!afterShip && configProblem) {
        throw new ReleaseError(`the repo's config at ${release.base} could not be read (${configProblem.message}), so ${name} cannot be checked against its afterShip list: nothing is posted`);
      }
      const shipped = r.workflow === SHIPPED_FILE ? `, and ${defaultBranch} holds no .github/workflows/${SHIPPED_FILE}` : '';
      throw new Refusal(`${name} is not a workflow ${repo} runs after a ship: its config at ${release.base} has no such afterShip entry${shipped}. Nothing is posted`);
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
    const late = newestRun(Array.isArray(runs) ? runs : [], at);
    checked.push(late ? resultOfRun(r.workflow, late) : { workflow: r.workflow, result: 'not-started', run: 0 });
  }
  // A dispatch that leaves a workflow out cannot hide it: each `afterShip` entry, and `test-shipped.yml` where the default branch holds
  // it, is read from GitHub as a result with no run, so a failure of it still tags the approvers.
  const expected = [...(afterShip || [])];
  if (!seen.has(SHIPPED_FILE) && !expected.includes(SHIPPED_FILE)) {
    if (shippedHeld === null) shippedHeld = Boolean(await github.getFile(repo, `.github/workflows/${SHIPPED_FILE}`, defaultBranch));
    if (shippedHeld) expected.push(SHIPPED_FILE);
  }
  for (const workflow of expected) {
    if (seen.has(workflow)) continue;
    seen.add(workflow);
    let runs;
    try {
      runs = await github.listDispatchedRuns(repo, workflow);
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      runs = [];
    }
    const late = newestRun(Array.isArray(runs) ? runs : [], { repo, workflow, defaultBranch, since });
    checked.push(late ? resultOfRun(workflow, late) : { workflow, result: 'not-started', run: 0 });
  }
  return checked;
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const warn = (text) => err.write(`::warning title=afterShip report::${escapeData(text)}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, { tagPrefix: 'v' });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-gate.md, "What afterShip reports".\n`);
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

    // The repo's config, at the release PR's base: the workflows it runs after a ship (`afterShip`), where it asks (`ask.channel`)
    // and whom it tags (`people.tag`).
    let channelOfRepo = null;
    let wanted = null;
    let afterShip = null;
    let configProblem = null;
    try {
      const { config } = await loadReaderConfig({ github, repo, ref: release.base }, { warn });
      if (config && config.ask && typeof config.ask.channel === 'string' && CHANNEL.test(config.ask.channel)) channelOfRepo = config.ask.channel;
      if (config && config.people && Array.isArray(config.people.tag) && config.people.tag.every((l) => typeof l === 'string' && LOGIN.test(l))) wanted = config.people.tag;
      afterShip = config && Array.isArray(config.afterShip) ? config.afterShip.filter((f) => typeof f === 'string') : [];
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      configProblem = e;
      warn(`the repo's config could not be read (${e.message}), so every approver is tagged and no channel is assumed`);
    }

    // Every result, read from GitHub: nothing is posted until each one is.
    results = await backedResults({
      github, repo, release, results, afterShip, configProblem,
    });

    const waitMinutes = opts.wait === undefined ? DEFAULT_WAIT_MINUTES : Number(opts.wait);
    const digest = digestOf(opts.tag, results);
    const trusted = new Set(authors.map((l) => l.toLowerCase()));
    if (reported(await github.listIssueComments(repo, release.number), trusted, digest)) {
      out.write(`Already reported on #${release.number}: nothing more is posted.\n`);
      return 0;
    }

    const { headline, lines } = reportText({
      tag: opts.tag, results, repo, serverUrl: env.GITHUB_SERVER_URL || 'https://github.com', waitMinutes,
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

    // The Slack reply: in the ask's thread, else in the repo's channel, else nowhere.
    const notes = await readNotes({ github, u, authors });
    const thread = notes[0] ? { channel: notes[0].state.channel, threadTs: notes[0].state.ts } : null;
    const target = thread ? thread.channel : channelOfRepo;
    if (!target) {
      warn('the release has no Slack thread (it was never asked about) and the repo sets no ask.channel, so nothing is posted in Slack; the comment on the release PR is the report');
    } else {
      const token = env.SHIPYARD_SLACK_BOT_TOKEN;
      if (!io.slack && !token) throw new SlackError('SHIPYARD_SLACK_BOT_TOKEN is not set');
      const slack = io.slack || createSlackClient({ token, apiUrl: env.SLACK_API_URL || undefined });
      const hello = mentions.length ? `Hi ${mentions.map((id) => `<@${id}>`).join(' ')}, ` : '';
      const said = slackText(headline, 300);
      const text = `${hello}${hello ? said.charAt(0).toLowerCase() + said.slice(1) : said}\n${lines.map((l) => `• ${l}`).join('\n')}`;
      await slack.postMessage(target, text, thread ? { threadTs: thread.threadTs } : {});
      out.write(`Reported in Slack${thread ? ' in the release\'s thread' : ` in ${target}`}.\n`);
    }

    await github.createIssueComment(repo, release.number, commentBody({
      headline, lines, tag: opts.tag, digest,
    }));
    out.write(`Reported on #${release.number}.\n`);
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
