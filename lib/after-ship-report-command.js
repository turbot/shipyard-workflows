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
// the logins of `people.tag` where the repo names them, else every entry of `SHIPYARD_APPROVERS`. The repo is `GITHUB_REPOSITORY`; the
// release PR is the merged one the tag names, read from GitHub.
//
// Exit 0 when reported (or already reported, or nowhere to report to); 1 when the tag is no release of this repo; 2 when it could not run
// (a bad option, no Slack token, Slack or GitHub refusing a write). A missing approver list on a failure still posts the reply, with no
// tags, and then exits 2 naming the variable.

const crypto = require('node:crypto');
const { createClient, GitHubError } = require('./github');
const { createSlackClient, SlackError } = require('./slack');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const { loadReaderConfig } = require('./reader-config');
const { tagCommit } = require('./announce');
const { isReleaseBase, isReleaseHead } = require('./tag');
const { LOGIN, slackText } = require('./ask');
const { readNotes, readApprovers, CHANNEL } = require('./ask-command');
const {
  RELEASE_TAG, DEFAULT_WAIT_MINUTES, MAX_WAIT_MINUTES, resultsOf, passedAll, reportText,
} = require('./after-ship');

const USAGE = 'usage: shipyard after-ship-report --tag <tag> --results <json> [--wait-minutes <1-180>] [--tag-prefix <prefix>] [--note-author <login,login>]';
const FLAGS = {
  '--tag': 'tag', '--results': 'results', '--wait-minutes': 'wait', '--tag-prefix': 'tagPrefix', '--note-author': 'noteAuthor',
};
const MARKER = 'shipyard:after-ship';
const MARKER_PATTERN = /<!-- shipyard:after-ship (\{[^\n]*?\}) -->/;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;
const PREFIX = /^[A-Za-z0-9._-]{0,50}$/;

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

    // The release PR: the merged one whose merge commit the tag names.
    const at = await tagCommit({
      github, repo, tag: opts.tag, prefix: opts.tagPrefix,
    });
    if (at.skip) throw new Refusal(at.skip);
    const found = (await github.listPullsOfCommit(repo, at.sha))
      .filter((p) => p && p.merged_at && p.merge_commit_sha === at.sha && p.base && isReleaseBase(p.base.ref) && p.head && isReleaseHead(p.head.ref));
    if (!found.length) throw new Refusal(`${opts.tag} is not the merge of a release PR of ${repo}: there is nothing to report on`);
    const pr = found[0];
    const u = { repo, prNumber: pr.number };

    const waitMinutes = opts.wait === undefined ? DEFAULT_WAIT_MINUTES : Number(opts.wait);
    const digest = digestOf(opts.tag, results);
    const trusted = new Set(authors.map((l) => l.toLowerCase()));
    if (reported(await github.listIssueComments(repo, pr.number), trusted, digest)) {
      out.write(`Already reported on #${pr.number}: nothing more is posted.\n`);
      return 0;
    }

    // The repo's config, at the release PR's base: where the repo asks (`ask.channel`) and whom it tags (`people.tag`).
    let channelOfRepo = null;
    let wanted = null;
    try {
      const { config } = await loadReaderConfig({ github, repo, ref: pr.base.ref }, { warn });
      if (config && config.ask && typeof config.ask.channel === 'string' && CHANNEL.test(config.ask.channel)) channelOfRepo = config.ask.channel;
      if (config && config.people && Array.isArray(config.people.tag) && config.people.tag.every((l) => typeof l === 'string' && LOGIN.test(l))) wanted = config.people.tag;
    } catch (e) {
      if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
      warn(`the repo's config could not be read (${e.message}), so every approver is tagged and no channel is assumed`);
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

    await github.createIssueComment(repo, pr.number, commentBody({
      headline, lines, tag: opts.tag, digest,
    }));
    out.write(`Reported on #${pr.number}.\n`);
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
