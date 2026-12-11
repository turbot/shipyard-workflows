'use strict';

// `shipyard hub-announce --output resolve|page|post|comments --repo <owner>/<name> --pr <n> --app-id <id>`: what follows the tag of a
// hub plugin release, done from turbot/shipyard's `hub-release` workflow (docs/release-hub.md), which the poll starts for the oldest
// release the hub App tagged and has not announced (`hub-due --announce`, lib/hub-due.js). It does for one merged release PR of a
// plugin what `changelog-page` and `announce` do for a CLI, from outside the plugin repo:
//   resolve   says whether the release is due and, from the caller's site map (`--site-map`), the site its page goes to, so the job
//             makes a token for that site alone
//   page      writes the changelog page into the site as a PR the hub App merges (lib/hub-page.js `writePluginPage`)
//   post      posts the release's #releases message (lib/announce.js `postLine`), with a `Shipped <date>.` line for a catch-up
//   comments  comments "Live in <tag>" on each issue the release closes, then writes the hub bot's done marker on the release PR
//             when the page and the post are done (`--page-done true --post-done true`), or its held marker when the page was
//             refused (`--page-done refused`), so the poll moves on to the repo's next release
//
// Every output first checks the release: the repo is of `--area` and `--kind` (`checkHubRepo`), the PR merged into `main` from a
// release branch of the repo, the hub App's Shipped comment names its bot (`hubBotOf`), the tag is an annotated tag that bot made,
// the release PR is the one the tag names (`findRelease`), and its GitHub Release is published. A release the hub App did not tag is
// refused and nothing is written; one the bot has marked done or held, or whose Release is still a draft, is not due.
//
// The release is read from the data its cut stored, whichever Shipyard cut it: a release the hub App has tagged and published cannot be cut
// again, so the guard that refuses an older cut to every step before the tag (lib/shipyard-version.js) is not applied here. Data this
// Shipyard cannot read (a body that does not match its cut commit, a payload of another shape, no facts) is no later poll's to clear: the
// resolve step fails once with the reason, the post and the page do nothing, and the comments step writes the held marker, so the poll
// moves on.
//
// A part with nothing to write is done: a release with no release notes has no page and no post, and one that closes no issue has
// every "Live in" comment. What the hub App cannot do yet (a token it could not make, a permission GitHub refuses, no Slack token) is
// one `::warning` naming the person's step that fixes it, exit 0, and the part is not done: a later poll tries again. A page
// `openPage` refuses (a page at the path with other text, a page PR closed unmerged) answers `done=refused` and exits 1.
//
// Answers go to $GITHUB_OUTPUT: `due`, `page`, `site-owner`, `site-name` (resolve) and `done` (page, post, comments). Nothing this
// writes on a plugin repo names a site repo: the plugin repos are public.
//
// Tokens: GITHUB_TOKEN reads the plugin repo; RELEASE_TOKEN writes (the hub App's token for the site with `page`, for the plugin
// with `post` and `comments`); SLACK_TOKEN posts. Exit 0 when done, not due, or warned; 1 when refused; 2 when it could not run.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { createSlackClient, SlackError } = require('./slack');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const { commitOfRef, show } = require('./tag');
const { ReleaseDataRefusal } = require('./release-data');
const { loadReaderConfig, settingsOf } = require('./reader-config');
const { openersFor } = require('./openers');
const { KINDS } = require('./config');
const {
  checkHubRepo, hubBotOf, announcedMarker, heldMarker, isReleasePr, RELEASE_BASE,
} = require('./hub-due');
const { parseSiteMap, siteFor, writePluginPage } = require('./hub-page');
const {
  findRelease, readReleaseNotes, retrying, postLine, markerOf, hasMarker, liveInComments, oneLine,
} = require('./announce');

const USAGE = 'usage: shipyard hub-announce --output resolve|page|post|comments --repo <owner>/<name> --pr <number> --app-id <id> [--area <release_area>] [--kind <kind>] [--site-map <text>] [--slack-channel <#channel>] [--tag-prefix <prefix>] [--page-done true|false|refused] [--post-done true|false]';
const FLAGS = {
  '--output': 'output', '--repo': 'repo', '--pr': 'pr', '--app-id': 'appId', '--area': 'area', '--kind': 'kind', '--site-map': 'siteMap',
  '--slack-channel': 'slackChannel', '--tag-prefix': 'tagPrefix', '--page-done': 'pageDone', '--post-done': 'postDone',
};
const OUTPUTS = ['resolve', 'page', 'post', 'comments'];
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CHANNEL = /^(#[a-z0-9._-]{1,80}|[CG][A-Z0-9]{6,20})$/i;
const RELEASE_HEAD = /^release\/(\d+\.\d+\.\d+)$/;
// A tagger email GitHub gives an account, `<id>+<login>@users.noreply.github.com`: the tag is the hub bot's when the id is its own.
const NOREPLY = /^([1-9][0-9]{0,15})\+[^@\s]+@users\.noreply\.github\.com$/i;
// A post this long after the tag says when the release shipped.
const CATCH_UP_MS = 24 * 60 * 60 * 1000;
// What lib/hub-page.js says when the site has no such branch or folder: the caller's site-map line is wrong, which is the same for
// every release of the repo, so it is an error to fix and never a refused page that holds one release.
const SITE_MAP_WRONG = /the site-map line for it is wrong$/;
// The statuses that say the hub App's token cannot reach the site, or lacks the permission: the install is missing.
const NO_ACCESS = [401, 403, 404];

// The person's steps that fix a warning (docs/release-hub.md).
const STEP_SITE = "person's step 1: the hub App installed on the site repo, with contents and pull requests write";
const STEP_PLUGIN = "person's step 2: the hub App's issues and pull requests write on the plugin repos";
const STEP_SLACK = "person's step 3: the caller passes SHIPYARD_SLACK_BOT_TOKEN to hub-release";

const positive = (value) => (/^[1-9][0-9]{0,15}$/.test(String(value ?? '')) ? Number(value) : null);

function checkOptions(opts) {
  if (!OUTPUTS.includes(opts.output)) throw new ReleaseError(`--output is required: one of ${OUTPUTS.join(', ')}`);
  if (!opts.repo) throw new ReleaseError('--repo is required, as <owner>/<name>');
  if (!REPO.test(opts.repo)) throw new ReleaseError(`--repo must be a repo, as <owner>/<name>, not ${show(opts.repo, 60)}`);
  if (opts.pr === undefined) throw new ReleaseError('--pr is required, the number of the merged release PR');
  if (!positive(opts.pr)) throw new ReleaseError(`--pr must be a PR number, not ${show(opts.pr, 30)}`);
  if (opts.appId === undefined) throw new ReleaseError('--app-id is required, the hub App whose Shipped comment names the release');
  if (!positive(opts.appId)) throw new ReleaseError('--app-id must be the id of a GitHub App (digits)');
  if (opts.area !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.area)) throw new ReleaseError(`--area must be a release area's name, not ${show(opts.area, 60)}`);
  if (opts.kind !== undefined && !KINDS.includes(opts.kind)) throw new ReleaseError(`--kind must be one of ${KINDS.join(', ')}, not ${show(opts.kind, 40)}`);
  if (!/^[A-Za-z0-9._-]*$/.test(opts.tagPrefix)) throw new ReleaseError(`--tag-prefix ${show(opts.tagPrefix)} is not a tag prefix`);
  if (!CHANNEL.test(opts.slackChannel)) throw new ReleaseError(`--slack-channel ${show(opts.slackChannel, 40)} is not a channel name such as #releases, or a channel ID`);
  if (!['', 'true', 'false', 'refused'].includes(opts.pageDone)) throw new ReleaseError(`--page-done takes true, false or refused, not ${show(opts.pageDone, 30)}`);
  if (!['', 'true', 'false'].includes(opts.postDone)) throw new ReleaseError(`--post-done takes true or false, not ${show(opts.postDone, 30)}`);
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const say = (text) => out.write(`${text}\n`);
  const warning = (text) => say(`::warning title=Hub announce::${escapeData(oneLine(text, 900))}`);
  // What the job learns, for the steps after this one.
  const answer = (lines) => {
    if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  };
  // A mistake in the flags is printed with the usage.
  let inFlags = true;
  try {
    const opts = parseOptions(argv, FLAGS, {
      tagPrefix: 'v', slackChannel: '#releases', siteMap: '', pageDone: '', postDone: '',
    });
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-hub.md.\n`);
      return 0;
    }
    checkOptions(opts);
    inFlags = false;
    const { repo, output } = opts;
    const number = positive(opts.pr);
    const appId = positive(opts.appId);
    const prefix = opts.tagPrefix;
    const readToken = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!io.github && !readToken) throw new ReleaseError('hub-announce needs GITHUB_TOKEN, a token that reads the plugin repo');
    const apiUrl = env.GITHUB_API_URL;
    const graphqlUrl = env.GITHUB_GRAPHQL_URL;
    const sleep = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const github = io.github || createClient({
      token: readToken, apiUrl, graphqlUrl, sleep: io.sleep,
    });
    // The hub App's writing token: for the site with `page`, for the plugin with `post` and `comments`. Null when the job could not make it.
    const writer = () => io.writer || (env.RELEASE_TOKEN ? createClient({
      token: env.RELEASE_TOKEN, apiUrl, graphqlUrl, sleep: io.sleep,
    }) : null);
    const logWarn = (line) => err.write(`${line}\n`);

    // ---- The release, checked the same way for every output, before anything is written.
    const facts = await checkHubRepo({
      github, repo, area: opts.area, kind: opts.kind, warn: logWarn,
    });
    const pr = await retrying(() => github.getPull(repo, number), { sleep });
    if (!pr || !pr.merged_at) throw new Refusal(`#${number} of ${repo} is not merged: there is nothing to announce`);
    if (!isReleasePr(pr, repo)) throw new Refusal(`#${number} of ${repo} is not a release PR of the repo merged into ${RELEASE_BASE}: there is nothing to announce`);
    const tag = `${prefix}${RELEASE_HEAD.exec(pr.head.ref)[1]}`;
    const comments = await retrying(() => github.listIssueComments(repo, number), { sleep });
    const bot = hubBotOf(comments, tag, appId);
    if (!bot) throw new Refusal(`#${number} of ${repo} has no Shipped comment for ${tag} made by the hub App (${appId}): nothing is written for a release the hub App did not tag`);
    const ref = await retrying(() => github.getTagRef(repo, tag), { sleep });
    if (!ref) throw new Refusal(`${tag} is not a tag of ${repo}: the announcement follows the tag`);
    if (ref.type !== 'tag') throw new Refusal(`${tag} of ${repo} is not an annotated tag, so the hub App did not make it: nothing is written`);
    const object = await retrying(() => github.getTagObject(repo, ref.sha), { sleep });
    const by = NOREPLY.exec(String((object.tagger && object.tagger.email) || ''));
    if (!by || Number(by[1]) !== Number(bot.id)) throw new Refusal(`${tag} of ${repo} was not tagged by the hub App's bot: nothing is written for a release the hub App did not tag`);
    // Only the bot's own comments count: a marker anyone else pasted stops nothing.
    const own = comments.filter((c) => c && c.user && Number(c.user.id) === Number(bot.id));
    const holds = (marker) => own.some((c) => String(c.body || '').includes(marker));
    if (holds(announcedMarker(tag)) || holds(heldMarker(tag))) {
      say(`${tag} of ${repo} is already ${holds(announcedMarker(tag)) ? 'announced' : 'held (the held comment on the release PR says why; deleting it tries again)'}: nothing to do.`);
      answer(['due=false']);
      return 0;
    }
    // A release whose GitHub Release is still a draft is not announced yet. Read before the release data: a draft is not due, and
    // the data of one that is not due is never held.
    const published = await retrying(() => github.getPublishedRelease(repo, tag), { sleep });
    if (!published) {
      say(`${tag} of ${repo} has no published GitHub Release yet: it is announced once the Release is published, and the poll tries again.`);
      answer(['due=false']);
      return 0;
    }
    // The accounts that open release PRs, as the central tag trusts them: Shipyard's own, by ID, for a repo on shipyard.yml.
    const loaded = await loadReaderConfig({ github, repo, ref: RELEASE_BASE }, { warn: logWarn });
    const settings = await settingsOf(loaded, {
      repo, area: opts.area, defaultBranch: facts ? facts.defaultBranch : undefined, github, warn: logWarn,
    });
    const openers = openersFor({ settings, warn: logWarn });
    const sha = await retrying(() => commitOfRef(github, repo, ref), { sleep });
    // Data this Shipyard cannot read holds the release: the resolve step reports it, the comments step writes the held marker.
    const unreadable = async (why) => {
      const reason = oneLine(why, 400);
      if (output === 'resolve') {
        out.write(`::error title=Hub announce::${escapeData(oneLine(`${tag} of ${repo} is held: the release data stored for it cannot be read by this Shipyard (${reason}). It is not announced, and the held marker keeps the poll from listing it again`, 900))}\n`);
        answer(['due=true', 'page=false']);
        return 1;
      }
      if (output !== 'comments') {
        say(`${output === 'page' ? 'Changelog page' : '#releases post'}: the release data of ${tag} cannot be read by this Shipyard, so nothing is written (${reason}).`);
        answer(['done=false']);
        return 0;
      }
      const plugin = writer();
      if (!plugin) {
        warning(`the hub App could not make a token that writes to ${repo}, so the held marker for ${tag} cannot be written (${STEP_PLUGIN}); the release data cannot be read (${reason}). A later poll tries again.`);
        answer(['done=false']);
        return 0;
      }
      try {
        await retrying(() => plugin.createIssueComment(repo, number, `Announcing ${tag} is held: the release data stored for it cannot be read by this Shipyard (${reason}). Nothing was written for it. Delete this comment to try again.\n\n${heldMarker(tag)}`), { sleep });
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        warning(`the held marker for ${tag} could not be written on #${number}: ${oneLine(e.message, 300)} (${STEP_PLUGIN}); the release data cannot be read (${reason}). A later poll tries again.`);
        answer(['done=false']);
        return 0;
      }
      say(`${tag} is held: its release data cannot be read by this Shipyard (${reason}), so the held marker is on #${number} and the poll moves on to the repo's next release.`);
      answer(['done=false']);
      return 0;
    };
    let found;
    try {
      // `current: null`: the Shipyard that cut the release is not checked against this one (see the header).
      found = await retrying(() => findRelease({
        github, repo, tag, prefix, openers, current: null, commit: { sha, ref },
      }), { sleep });
    } catch (e) {
      // The refusal ends in the advice to cut the release again, which cannot be done for a tagged one: the held reason leaves it off.
      if (e instanceof ReleaseDataRefusal) return await unreadable(e.message.replace(/:?\s*cut the release again\s*$/, ''));
      throw e;
    }
    if (found.skip) throw new Refusal(found.skip);
    const { release } = found;
    if (release.number !== number) throw new Refusal(`${tag} names release PR #${release.number}, not #${number}: nothing is announced`);
    // Which issues the release closes is read from its facts: a release with none cannot be finished, however often it is tried.
    const { facts: releaseFacts } = release.inputs;
    if (!releaseFacts || !Array.isArray(releaseFacts.prs)) return await unreadable('its facts list no pull requests, so there is no way to know which issues it closes');
    const notes = await readReleaseNotes({ release });
    const now = io.clock ? io.clock() : new Date();
    const date = found.date || now.toISOString().replace(/\.\d+Z$/, 'Z');
    const trusted = { ids: [Number(bot.id)], logins: [] };
    const ownerOf = (name) => name.split('/')[0].toLowerCase();
    // The site for the repo from the caller's map: a malformed map, or a site in another org, is refused.
    const siteOfRepo = () => {
      const map = parseSiteMap(opts.siteMap);
      const where = siteFor(map, repo);
      if (where && ownerOf(where.site) !== ownerOf(repo)) {
        throw new Refusal(`the site-map line for ${repo} names ${where.site}, which is not in ${repo.split('/')[0]}: a page goes only to a site in the plugin's own org`);
      }
      return { map, where };
    };
    const noLine = (map) => warning(`the site map has ${map.length ? `no line for ${repo}` : 'no lines'}: the caller's site-map input needs a line "<repo-name prefix> <owner>/<site>:<folder>/" for ${repo.split('/')[1]}, so ${tag} gets no changelog page until one is added, and a later poll tries again.`);

    // ---- resolve
    if (output === 'resolve') {
      const { map, where } = siteOfRepo();
      if (!notes) {
        say(`${tag} has no release notes, so it has no changelog page and no #releases post.`);
        answer(['due=true', 'page=false']);
        return 0;
      }
      if (!where) {
        noLine(map);
        answer(['due=true', 'page=false']);
        return 0;
      }
      const [siteOwner, siteName] = where.site.split('/');
      say(`${tag} of ${repo} is due: its changelog page goes to ${where.site} (${where.folder}).`);
      answer(['due=true', 'page=true', `site-owner=${siteOwner}`, `site-name=${siteName}`]);
      return 0;
    }

    // ---- page
    if (output === 'page') {
      if (!notes) {
        say(`Changelog page: ${tag} has no release notes, so it has no page. Nothing to write.`);
        answer(['done=true']);
        return 0;
      }
      const { map, where } = siteOfRepo();
      if (!where) {
        noLine(map);
        answer(['done=false']);
        return 0;
      }
      const noSite = (why) => {
        warning(`the hub App could not ${why} ${where.site}, so ${tag}'s changelog page is not written (${STEP_SITE}). Report it rather than work around it: a later poll tries again once the install is there.`);
        answer(['done=false']);
        return 0;
      };
      const pageGithub = io.pageGithub || writer();
      if (!pageGithub) return noSite('make a token for');
      try {
        const site = await retrying(() => pageGithub.repoFacts(where.site), { sleep });
        if (!site) return noSite('read');
        const result = await retrying(() => writePluginPage({
          github: pageGithub, readGithub: github, repo, site: where.site, base: site.defaultBranch, folder: where.folder, name: where.name, release, notes, date, prNumber: release.number, sha,
        }), { sleep });
        say(`Changelog page: ${result.message}`);
        answer(['done=true']);
        return 0;
      } catch (e) {
        if (e instanceof GitHubError && NO_ACCESS.includes(e.status)) return noSite(`write to (GitHub answered ${e.status})`);
        // A page refused is this release's own and no later poll clears it: the comments step holds the release.
        if (e instanceof Refusal && !SITE_MAP_WRONG.test(e.message)) answer(['done=refused']);
        throw e;
      }
    }

    // ---- post
    if (output === 'post') {
      if (!notes) {
        say(`#releases post: ${tag} has no release notes, so it gets no post. Nothing to post.`);
        answer(['done=true']);
        return 0;
      }
      const marker = markerOf('post', tag);
      if (await retrying(() => hasMarker(github, repo, number, marker, trusted), { sleep })) {
        say(`#releases post: the ${opts.slackChannel} post for ${tag} was already made: nothing to do.`);
        answer(['done=true']);
        return 0;
      }
      // The post is never made unless its record can be written: without it, every poll would post the same notes again.
      const plugin = writer();
      if (!plugin) {
        warning(`the hub App could not make a token that writes to ${repo}, so the record of a post cannot be written and ${tag} is not posted (${STEP_PLUGIN}); a later poll tries again.`);
        answer(['done=false']);
        return 0;
      }
      if (!io.slack && !env.SLACK_TOKEN) {
        warning(`no Slack token, so ${tag} is not posted to ${opts.slackChannel} (${STEP_SLACK}); a later poll tries again.`);
        answer(['done=false']);
        return 0;
      }
      const slack = io.slack || createSlackClient({ token: env.SLACK_TOKEN, apiUrl: env.SLACK_API_URL || undefined });
      const tagged = Date.parse(String(found.date || ''));
      const shipped = Number.isFinite(tagged) && now.getTime() - tagged > CATCH_UP_MS ? found.date : null;
      try {
        const result = await postLine({
          github: plugin, slack, channel: opts.slackChannel, repo, release, notes, serverUrl: env.GITHUB_SERVER_URL || 'https://github.com', trusted, sleep, shipped,
        });
        say(`#releases post: ${result.message}`);
        answer(['done=true']);
        return 0;
      } catch (e) {
        if (!(e instanceof SlackError || e instanceof GitHubError)) throw e;
        if (e.posted) {
          // Slack took the post: counting it undone would post the same notes again on every poll while the record write keeps failing.
          warning(`the ${opts.slackChannel} post for ${tag} went out, but its record could not be written: ${oneLine(e.message, 400)}. It is counted done and is not posted again.`);
          answer(['done=true']);
          return 0;
        }
        warning(`the ${opts.slackChannel} post for ${tag} did not go out: ${oneLine(e.message, 400)}. A later poll tries again.`);
        answer(['done=false']);
        return 0;
      }
    }

    // ---- comments
    const plugin = writer();
    if (!plugin) {
      warning(`the hub App could not make a token that writes to ${repo}, so no "Live in ${tag}" comment is written (${STEP_PLUGIN}); a later poll tries again.`);
      answer(['done=false']);
      return 0;
    }
    let live;
    try {
      live = await liveInComments({
        github: plugin, repo, release, facts: releaseFacts, trusted, sleep,
      });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      warning(`the "Live in ${tag}" comments could not be written: ${oneLine(e.message, 300)} (${STEP_PLUGIN}); a later poll tries again.`);
      answer(['done=false']);
      return 0;
    }
    const counts = `commented on ${live.done.length}, already commented on ${live.already.length}${live.outside.length ? `, left ${live.outside.length} in other repos` : ''}`;
    if (live.failed.length) {
      const shown = live.failed.slice(0, 5).map((f) => `#${f.number} (${oneLine(f.why, 80)})`).join(', ');
      warning(`could not comment "Live in ${tag}" on ${live.failed.length} issue${live.failed.length === 1 ? '' : 's'}: ${shown}${live.failed.length > 5 ? ', ...' : ''}; ${counts} (${STEP_PLUGIN}). A later poll tries again.`);
      answer(['done=false']);
      return 0;
    }
    say(`"Live in ${tag}": ${counts}.`);
    const pageDone = opts.pageDone || 'false';
    const postDone = opts.postDone || 'false';
    const mark = async (body, line) => {
      try {
        await retrying(() => plugin.createIssueComment(repo, number, body), { sleep });
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        warning(`${line} could not be written on #${number}: ${oneLine(e.message, 300)} (${STEP_PLUGIN}); a later poll tries again.`);
        return false;
      }
      return true;
    };
    if (pageDone === 'true' && postDone === 'true') {
      const ok = await mark(`Announced ${tag}: the changelog page, the #releases post and the "Live in" comments are done.\n\n${announcedMarker(tag)}`, 'The done marker');
      if (ok) say(`Announced ${tag}: wrote the done marker on #${number}.`);
      answer([`done=${ok}`]);
      return 0;
    }
    if (pageDone === 'refused') {
      const ok = await mark(`Announcing ${tag} is held: its changelog page was refused (see the hub-release run). Delete this comment to try again.\n\n${heldMarker(tag)}`, 'The held marker');
      if (ok) say(`${tag} is held: its changelog page was refused, so the held marker is on #${number} and the poll moves on to the repo's next release.`);
      answer(['done=false']);
      return 0;
    }
    say(`${tag} is not announced yet: the page is ${pageDone === 'true' ? 'done' : 'not done'} and the post is ${postDone === 'true' ? 'done' : 'not done'}, so no done marker is written; a later poll tries again.`);
    answer(['done=false']);
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      out.write(`::error title=Hub announce::${escapeData(oneLine(e.message, 900))}\n`);
      err.write(`shipyard hub-announce: refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError || e instanceof SlackError)) throw e;
    out.write(`::error title=Hub announce::${escapeData(oneLine(e.message, 900))}\n`);
    err.write(`shipyard hub-announce: ${e.message}\n`);
    if (inFlags) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
