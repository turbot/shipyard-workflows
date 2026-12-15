'use strict';

// `shipyard announce --output post|comments`: one of the two things that follow a release tag
// (docs/release-announce.md). The changelog page is not one of them: it is written by its own job, in the
// release environment (`shipyard changelog-page`, docs/release-announce.md):
//   post      posts the one #releases line, for every product with release notes, a product with a page too
//   comments  comments "Live in <tag>" on each issue the release closes, then closes the repo's open prep
//             jobs the release shipped (a failure there is a warning, never a failed Announce)
// The tag comes from `--tag`, or from a `push` of a tag ($GITHUB_EVENT_PATH). The release is read from
// GitHub, never from the event. A release with no release notes gets no post.
//
// An output that fails files a Bug in the product repo and exits 0: it never fails the release. A run
// again finds what was done and does the rest, and closes the Bug when it works.
// Exit 0 when the output is done, skipped, or failed with its Bug filed; 1 when the tag is no release
// that can be announced (nothing was written); 2 when it could not run (a bad option, a missing token,
// a failed call before an output starts, a Bug that could not be filed).

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { createSlackClient, SlackError } = require('./slack');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, readJson } = require('./release-args');
const { show } = require('./tag');
const { currentOf } = require('./shipyard-version');
const { parseIds, ownAccounts } = require('./openers');
const { liveHold, asksForHold } = require('./live-hold');
const { noteSuperseded } = require('./superseded');
const {
  OUTPUTS, findRelease, readTagConfig, readReleaseNotes, whereOf, retrying, isFailure, postLine, liveInComments, closeShippedJobs, fileBug, settleBug, oneLine,
} = require('./announce');

const USAGE = 'usage: shipyard announce --output post|comments [--automation-ids <id,id>] [--automation-logins <a,b>] [--tag <tag> | --event <event.json>] [--tag-prefix <prefix>] [--slack-channel <#channel>] [--area <release_area>] [--default-branch <name>] [--announce-after-ship]';
const FLAGS = {
  '--output': 'output', '--tag': 'tag', '--event': 'event', '--tag-prefix': 'tagPrefix', '--automation-logins': 'automationLogins', '--automation-ids': 'automationIds', '--slack-channel': 'slackChannel',
  '--area': 'area', '--default-branch': 'defaultBranch',
};
// `--announce-after-ship`: the router's `announce-proved` job, whose route read `announceAfterShip` at the release's commit, holds
// the outputs until the release is proved whatever the config read here comes to (lib/live-hold.js `keyed`).
const SWITCHES = { '--announce-after-ship': 'announceAfterShip' };
const REPO = /^[^/\s]+\/[^/\s]+$/;
const CHANNEL = /^(#[a-z0-9._-]{1,80}|[CG][A-Z0-9]{6,20})$/i;

// A missing token or a bad setup of the caller: the job is red, because nothing was tried.
class SetupError extends ReleaseError {}

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

// The accounts that open release PRs need no flag: with none, Shipyard trusts its own by user ID (lib/openers.js). A caller on
// repo with no shipyard.yml that names accounts with `--automation-ids`, or by login with `--automation-logins` (kept for the callers that
// pass it), trusts exactly those.
function checkOptions(opts) {
  if (!OUTPUTS.includes(opts.output)) throw new ReleaseError(`--output is required: one of ${OUTPUTS.join(', ')}`);
  if (!/^[A-Za-z0-9._-]*$/.test(opts.tagPrefix)) throw new ReleaseError(`--tag-prefix ${show(opts.tagPrefix)} is not a tag prefix`);
  parseIds(opts.automationIds);
  if (!CHANNEL.test(opts.slackChannel)) throw new ReleaseError(`--slack-channel ${show(opts.slackChannel, 40)} is not a channel name such as #releases, or a channel ID`);
  if (opts.tag !== undefined && opts.event !== undefined) throw new ReleaseError('give --tag or --event, not both');
}

// The tag a `push` event is about: a pushed tag ref. Anything else is not ours.
function tagOf(event) {
  if (!event || typeof event !== 'object') throw new ReleaseError('the event is not a JSON object');
  if (typeof event.ref !== 'string' || !event.ref.startsWith('refs/tags/')) throw new ReleaseError('the event is not a tag push: pass --tag, or call this from a push of tags');
  if (event.deleted) return null;
  return event.ref.slice('refs/tags/'.length);
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  try {
    const opts = parseOptions(argv, FLAGS, { tagPrefix: 'v', slackChannel: '#releases' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-announce.md for the two outputs, the settings and the Bug.\n`);
      return 0;
    }
    checkOptions(opts);
    const repo = env.GITHUB_REPOSITORY || '';
    if (!REPO.test(repo)) throw new ReleaseError('no repo: set GITHUB_REPOSITORY');
    let tag = opts.tag;
    if (tag === undefined) {
      const eventPath = opts.event || env.GITHUB_EVENT_PATH;
      if (!eventPath) throw new ReleaseError('no tag: pass --tag, or set GITHUB_EVENT_PATH to a tag push');
      tag = tagOf(readJson(eventPath, 'event'));
      if (tag === null) {
        say('Announce skipped: the push deleted the tag.');
        return 0;
      }
    }
    if (!tag || /[\s\u0000-\u001f]/.test(tag)) throw new ReleaseError(`--tag ${show(tag, 40)} is not a tag name`);

    const apiUrl = env.GITHUB_API_URL;
    const github = io.github || createClient({ token: env.GITHUB_TOKEN || env.GH_TOKEN, apiUrl, sleep: io.sleep });
    const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const prefix = opts.tagPrefix;
    // The config is read once, at the commit the tag names, before the release is found: on shipyard.yml it says which
    // accounts open release PRs.
    const tagConfig = await readTagConfig({
      github, repo, tag, prefix, sleep, area: opts.area, defaultBranch: opts.defaultBranch, logins: list(opts.automationLogins), ids: parseIds(opts.automationIds), warn: (line) => err.write(`${line}\n`),
    });
    const { openers } = tagConfig;
    // The comments and issues that count as the job's own: the openers' and the job token's (the Actions bot), each by ID,
    // whoever the caller names as openers (lib/openers.js).
    const trusted = ownAccounts(openers);
    const serverUrl = env.GITHUB_SERVER_URL || 'https://github.com';
    const runUrl = env.GITHUB_RUN_ID ? `${serverUrl.replace(/\/+$/, '')}/${repo}/actions/runs/${String(env.GITHUB_RUN_ID).replace(/\D/g, '')}` : null;

    // What went wrong in a courtesy that never fails the job (closing a shipped prep job): a warning
    // in the log and in the summary, and nothing else.
    const warnings = [];
    const flushWarnings = () => {
      for (const w of warnings) say(`::warning title=Announce::${escapeData(w)}`);
      return warnings.map((w) => `\n- Warning: ${w}\n`).join('');
    };

    const names = { post: 'The #releases line', comments: 'The "Live in" comments' };
    // An output that failed: its Bug (or a comment on the one already open), and exit 0.
    const reportFailure = async (message) => {
      const bug = await fileBug({
        github, repo, tag, output: opts.output, message, runUrl, trusted,
      });
      const line = `${names[opts.output]} for ${tag} did not go out: ${oneLine(message, 300)}. ${bug.created ? 'Filed' : 'Updated'} Bug #${bug.number}; the release is not affected, and the Announce job can be run again.`;
      say(`::warning title=Announce::${escapeData(line)}`);
      summary(env, `### Announce ${tag}: ${opts.output}\n\n${line}\n${flushWarnings()}`);
      return 0;
    };

    // Finding the release is reads, so a failed call is tried again; one that still fails is the
    // output's failure like any other (a Bug), while a tag that is no release is a refusal (exit 1).
    let found;
    try {
      if (!tagConfig.commit && tagConfig.error) throw tagConfig.error;
      found = await retrying(() => findRelease({
        github, repo, tag, prefix, openers, current: currentOf(io), commit: tagConfig.commit,
      }), { sleep });
    } catch (e) {
      if (e instanceof Refusal || !isFailure(e)) throw e;
      return reportFailure(e.message);
    }
    if (found.skip) {
      say(`Announce skipped: ${found.skip}.`);
      return 0;
    }
    const { release } = found;

    // A repo that sets `announceAfterShip` is live only once its test-shipped.yml has passed for the release (lib/live-hold.js):
    // until then neither output writes anything. The hold is read where the key is set: on the router's `announce-proved` job
    // (`--announce-after-ship`, its route read the key at this commit) whatever the config read here came to, and elsewhere (an
    // `announce` dispatch, a `/shipped`) when the config read here sets it. A config that could not be read is no key there, as
    // before the key existed: a repo without it is announced from the tag exactly as it always was. A report that cannot be read
    // is the output's failure (a Bug), never a pass.
    let hold;
    try {
      hold = await retrying(() => liveHold({
        github, repo, release, settings: tagConfig.settings, keyed: opts.announceAfterShip === true,
      }), { sleep });
    } catch (e) {
      if (!isFailure(e)) throw e;
      return reportFailure(`could not tell whether ${release.tag} is live yet: ${e.message}`);
    }
    if (hold.held) {
      // A warning, so a held release shows on the run's page: the job itself still passes, because the release is made.
      const line = `${names[opts.output]} held: ${hold.why}. Nothing was written; it goes out once the after-ship report says test-shipped.yml passed: ${hold.next}.`;
      say(`::warning title=Announce::${escapeData(line)}`);
      summary(env, `### Announce ${tag}: ${opts.output}\n\n${line}\n`);
      return 0;
    }

    // The release is announced, so an earlier release of its line that was held for a failed test is fixed forward: one note on its own
    // release PR says so (lib/superseded.js). A courtesy: it never holds the output back or fails it, and the comments output is its
    // one place, so the two outputs of a release do not both look.
    if (opts.output === 'comments' && (opts.announceAfterShip === true || asksForHold(tagConfig.settings))) {
      try {
        const noted = await noteSuperseded({
          github, repo, release, prefix, trusted,
        });
        if (noted.length) say(`Superseded: noted on the release PR of ${noted.join(', ')} that ${release.tag} fixes it forward.`);
      } catch (e) {
        if (!isFailure(e)) throw e;
        warnings.push(`could not note the earlier releases ${release.tag} fixes forward (${oneLine(e.message, 120)}): a later announcement of this line tries again`);
      }
    }

    // What the output does, as `{ status: 'done' | 'skipped', message }`. A failure it can name is a
    // Refusal, a ReleaseError, a GitHubError or a SlackError: those become a Bug below.
    const ctx = {
      github, repo, release, sleep,
    };
    const readNotes = () => readReleaseNotes(ctx);

    const liveIn = async () => {
      const { facts } = release.inputs;
      if (facts === null || facts === undefined) {
        throw new ReleaseError(`${whereOf(release, 'facts.json')} is not in ${release.tag}: there is no way to know which issues the release closes`);
      }
      return liveInComments({
        github, repo, release, facts, trusted, sleep,
      });
    };
    // Closes the prep jobs this release shipped. A failure is a warning, never a failed Announce: the
    // daily start still closes what this misses.
    const closePrepJobs = async () => {
      try {
        // A release the key held back closes only the jobs it holds: another release may still be held (lib/live-hold.js).
        const r = await closeShippedJobs({
          github, repo, sleep, only: hold.proved ? release.tag : null,
        });
        for (const f of r.failed) warnings.push(`could not close prep job #${f.number} (${oneLine(f.why, 120)}): a later start closes it`);
        return r;
      } catch (e) {
        if (!isFailure(e)) throw e;
        warnings.push(`could not look for prep jobs to close (${oneLine(e.message, 120)}): a later start closes a shipped job`);
        return { closed: [], failed: [] };
      }
    };

    const outputs = {
      async post() {
        const notes = await readNotes();
        if (!notes) return { status: 'skipped', message: `${release.tag} has no release notes, so it gets no #releases line` };
        const token = env.SLACK_TOKEN;
        if (!token && !io.slack) throw new SetupError('no Slack token: set SLACK_TOKEN to the release bot\'s token');
        const slack = io.slack || createSlackClient({ token, apiUrl: env.SLACK_API_URL || undefined });
        return postLine({
          github, slack, channel: opts.slackChannel, repo, release, notes, serverUrl, trusted, sleep,
        });
      },
      async comments() {
        // The "Live in" comments first, then the prep jobs the release shipped. A failure of one never
        // holds back the other: the prep jobs are looked at even when a comment could not be written.
        let live = null;
        let liveError = null;
        try {
          live = await liveIn();
        } catch (e) {
          if (!isFailure(e)) throw e;
          liveError = e;
        }
        const prep = await closePrepJobs();
        if (liveError) throw liveError;
        const counts = `commented on ${live.done.length}, already commented on ${live.already.length}${live.outside.length ? `, left ${live.outside.length} in other repos` : ''}`;
        if (live.failed.length) {
          const shown = live.failed.slice(0, 5).map((f) => `#${f.number} (${oneLine(f.why, 80)})`).join(', ');
          throw new ReleaseError(`could not comment on ${live.failed.length} issue${live.failed.length === 1 ? '' : 's'}: ${shown}${live.failed.length > 5 ? ', ...' : ''}; ${counts}`);
        }
        const jobs = prep.closed.length
          ? `closed prep job${prep.closed.length === 1 ? '' : 's'} ${prep.closed.map((j) => `#${j.number} (${j.tag} shipped it)`).join(', ')}`
          : 'no open prep job here was shipped by it';
        return { status: 'done', message: `"Live in ${release.tag}": ${counts}. Prep jobs: ${jobs}. A prep job filed in another repo is left to the daily start.` };
      },
    };

    let result = null;
    let failure = null;
    try {
      result = await outputs[opts.output]();
    } catch (e) {
      if (e instanceof SetupError || !isFailure(e)) throw e;
      failure = e.message;
    }

    if (failure !== null) return reportFailure(failure);
    let line = `${names[opts.output]}: ${result.message}`;
    if (result.status === 'done') {
      try {
        const closed = await settleBug({
          github, repo, tag, output: opts.output, trusted,
        });
        if (closed) line += ` Closed Bug #${closed}.`;
      } catch (e) {
        // Closing an old Bug is a courtesy: the output is done.
        if (!isFailure(e)) throw e;
        line += ` (could not close its earlier Bug: ${oneLine(e.message, 100)})`;
      }
    }
    say(line);
    summary(env, `### Announce ${tag}: ${opts.output}\n\n${line}\n${flushWarnings()}`);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      out.write(`::error title=Announce::${escapeData(e.message)}\n`);
      err.write(`shipyard announce: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof SlackError)) throw e;
    out.write(`::error title=Announce::${escapeData(e.message)}\n`);
    err.write(`shipyard announce: ${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no)|give --tag)/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

function summary(env, text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  } catch {
    // the summary is a courtesy; the output and the exit code are the result
  }
}

module.exports = { run, USAGE, tagOf };
