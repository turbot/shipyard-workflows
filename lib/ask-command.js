'use strict';

// `shipyard ask (--pr <number> | --head-branch <release/X.Y.Z> | --all)`: once a release PR's control record, with the
// release run's results, is in, post the ask in the area's Slack channel, tagging the area's approvers (the logins and Slack
// user ids of the `SHIPYARD_APPROVERS` variable). As rule 9 of the release check counts an approval only from a person who did not
// drive a change, it tags (in every repo) only the approvers who drove none of the changes that still need an independent
// approval, when any can; else everyone, with the smallest set who cover every change between them. Where the repo asks for a
// second approver (`askSecondApprover`), anyone who drove every such change is also left out. The ask never asks twice, and
// nothing follows it: no reminder.
// The release's facts and prep file are the
// ones `shipyard cut` put in the release PR's body (lib/release-data.js; for a release cut before that, in
// `releases/<tag>/` at the PR's head); the repo is `GITHUB_REPOSITORY`. `--head-branch` names the release
// PR by its branch (a record run dispatched by hand names no PR, or one that has nothing to do with the release, but its
// head branch is the release's): the open PR of this repo from that branch, or nothing to ask. `--all` looks at every open
// release PR of the repo, each on its own. Exit 0 when it asked or had nothing to do; 1 when refused
// (the PR is not ready to be asked about: no record yet, or still a draft); 2 when it could not run. A missing or unusable approver
// list is exit 2, naming the variable: nothing is posted, and nothing falls back to "any person's
// approval".

const { createClient, GitHubError } = require('./github');
const { createSlackClient, SlackError } = require('./slack');
const { LintError, checkFacts } = require('./lint-prep');
const { checkRange } = require('./cut');
const { assertPrepPasses, productOf, reshipFixNumbers } = require('./changelog');
const { ReleaseError, Refusal } = require('./release-git');
const { YAML_FILE } = require('./repo-config');
const { parseOptions } = require('./release-args');
const { loadReaderConfig, settingsOf } = require('./reader-config');
const { changesRow, approvalRow, tagOf } = require('./record');
const { isLight, lightPrepFor } = require('./light');
const { checkFirstOf, headlineOf } = require('./prep-format');
const { readReleaseInputs, commitsFromGitHub } = require('./release-data');
const { currentOf } = require('./shipyard-version');
const { checkReleasePr, readRecord } = require('./release-pr');
const { gatedCount } = require('./release-gated');
const { reviewRequiredOn } = require('./branch-review');
const { driversOf, writersOfPull, releaseApprovalOf } = require('./drivers');
const { commitWriters } = require('./commit-writers');
const { whoCanFinish } = require('./approver-cover');
const { escapeData } = require('./changelog-line-command');
const { releaseApproval } = require('./release-approval');
const { fleetLoginsOf } = require('./openers');
const {
  LOGIN, MAX_TAGGED, CHANNEL, madeByApp, askPost, parseState, parseRefused, stateComment, drovesEvery, askHold, stuckMessage,
} = require('./ask');

const USAGE = 'usage: shipyard ask (--pr <number> | --head-branch <release/X.Y.Z> | --all) [--channel <channel>] [--tag <login,login>] [--note-author <login,login>] [--armed-label <label>] [--note-app <app id>] [--fleet-logins <a,b>] [--area <release_area>] [--default-branch <name>]';
const FLAGS = {
  '--pr': 'pr', '--head-branch': 'headBranch', '--channel': 'channel', '--tag': 'tag',
  '--note-author': 'noteAuthor', '--armed-label': 'armedLabel', '--fleet-logins': 'fleetLogins',
  '--area': 'area', '--default-branch': 'defaultBranch', '--note-app': 'noteApp',
};
const SWITCHES = { '--all': 'all' };
const RELEASE_BRANCH = /^release\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const TAG = /^[A-Za-z0-9._-]+$/;
const SLACK_USER = /^[UW][A-Z0-9]{2,19}$/;
const AUTHOR = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/;

const list = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
const iso = (date) => date.toISOString().replace(/\.\d+Z$/, 'Z');

// ---------------------------------------------------------------------------
// The repo's settings

// `ask.channel`, `people.tag` and `askSecondApprover` of the repo's config, read at the PR's base branch: a release PR
// cannot change who it asks. The file is `.github/shipyard.yml` (lib/reader-config.js).
// `askSecondApprover` is the record's own setting (off by default): only where it is on does a change need an approval
// from a person who did not drive it. The one exception is a repo's first release, which is the release that brings the
// file to the base: with no file on the base at all, it is read from the release PR's head commit (`headSha`, a PR the
// caller has already checked is the release PR `shipyard cut` opened, from a release branch of this repo). A file on the
// base always wins. On shipyard.yml the settings are resolved too (`--area`, `--default-branch`), so the file's own
// warnings are printed and a bad page or area fails as it does for the record; the approvers stay `SHIPYARD_APPROVERS`.
// `releaseApproval` (rule 9, lib/drivers.js) is the one setting a first release never takes from its head: it is read from the
// base's file alone, so a release cannot relax its own check (with no file on the base it is the default, independent).
async function loadAt({ github, repo, ref, warn }) {
  return loadReaderConfig({ github, repo, ref }, { warn });
}

async function readConfig({
  github, repo, baseRef, headSha, opts = {}, warn = () => {},
}) {
  let loaded = await loadAt({ github, repo, ref: baseRef, warn });
  const fromBase = loaded.file !== null;
  if (loaded.file === null && headSha) loaded = await loadAt({ github, repo, ref: headSha, warn });
  const file = loaded.file || YAML_FILE;
  // Resolved only for shipyard.yml (null otherwise, and GitHub is asked nothing); its warnings go to `warn`.
  await settingsOf(loaded, {
    repo, area: opts.area, defaultBranch: opts.defaultBranch, github, warn,
  });
  const json = loaded.config;
  const ask = json.ask !== undefined ? json.ask : {};
  const people = json.people !== undefined ? json.people : {};
  if (!ask || typeof ask !== 'object' || Array.isArray(ask)) throw new ReleaseError(`${file}: ask must be an object`);
  if (!people || typeof people !== 'object' || Array.isArray(people)) throw new ReleaseError(`${file}: people must be an object`);
  if (ask.channel !== undefined && (typeof ask.channel !== 'string' || !CHANNEL.test(ask.channel))) throw new ReleaseError(`${file}: ask.channel must be a Slack channel id or name`);
  if (people.tag !== undefined && (!Array.isArray(people.tag) || !people.tag.length || people.tag.some((l) => typeof l !== 'string' || !LOGIN.test(l)))) {
    throw new ReleaseError(`${file}: people.tag must be a list of GitHub logins`);
  }
  if (json.askSecondApprover !== undefined && typeof json.askSecondApprover !== 'boolean') {
    throw new ReleaseError(`${file}: askSecondApprover must be true or false`);
  }
  const releaseApproval = fromBase ? releaseApprovalOf(json, file) : 'independent';
  return {
    config: {
      channel: ask.channel || null,
      tag: people.tag || null,
      askSecondApprover: json.askSecondApprover === true,
      releaseApproval,
    },
    file,
  };
}

// ---------------------------------------------------------------------------
// What the release was cut from

// `shipyard cut` puts the facts and the prep file in the release PR's body (lib/release-data.js), pinned by the
// cut commit's `Release-Data` trailer; a release cut before that has them in `releases/<tag>/` on the release
// branch. Both are read at the PR's head commit, so a push between the reads cannot mix two heads, and only after
// the body's tag has matched a plain name. Everything read is checked again below, as when `shipyard record`
// reads it: the facts must be of this repo, and the PR must be the one they make. A body that does not match its
// cut commit is refused, and nothing is asked, as is a release cut two or more minor versions before `current`.
async function readInputs({
  github, repo, prNumber, current = null,
}) {
  const pr = await github.getPull(repo, prNumber);
  const tag = tagOf(pr.body);
  if (!tag || !TAG.test(tag) || tag.includes('..')) throw new Refusal(`#${prNumber} is not a release PR \`shipyard cut\` opened: its body names no release tag`);
  const head = pr.head && pr.head.sha;
  if (!/^[0-9a-f]{40}$/.test(String(head))) throw new ReleaseError(`#${prNumber} names no head commit`);
  // The ask has no use for the notes, so a folder's are not read.
  const readFolderFile = async (name) => (name === 'release-notes.md' ? null : github.getFileText(repo, `releases/${tag}/${name}`, head));
  let inputs;
  try {
    inputs = await readReleaseInputs({
      body: pr.body, tag, headSha: head, getCommit: commitsFromGitHub(github, repo), prNumber, readFolderFile, current,
    });
  } catch (e) {
    // A file of the folder that is not JSON, in the words this command has always used for it.
    const bad = !(e instanceof Refusal) && e instanceof ReleaseError ? /^releases\/[^/]+\/(facts|prep)\.json is not valid JSON$/.exec(e.message) : null;
    if (bad) throw new ReleaseError(`the ${bad[1] === 'facts' ? 'facts' : 'prep file'} at releases/${tag}/${bad[1]}.json on #${prNumber} is not valid JSON`);
    throw e;
  }
  const missing = (name, what) => new Refusal(`#${prNumber} has no ${inputs.source === 'body' ? `${what} in its release data` : `releases/${tag}/${name} at ${head.slice(0, 7)}`}: only a release \`shipyard cut\` made is asked about`);
  if (inputs.facts === null) throw missing('facts.json', 'facts');
  const { facts } = inputs;
  // A light release (lib/light.js) has no prep file: its headline, "<n> changes", is made from the facts.
  if (!isLight(facts) && inputs.prep === null) throw missing('prep.json', 'prep file');
  const prep = isLight(facts) ? lightPrepFor(facts) : inputs.prep;
  checkFacts(facts);
  const fromTag = checkRange(facts);
  // A release cut before names were required has none: only the cut asks for them, as the record and a re-ship read it.
  if (!isLight(facts)) assertPrepPasses(facts, prep, { names: false });
  if (String(facts.repo.name).toLowerCase() !== repo.toLowerCase()) {
    throw new Refusal(`the facts on #${prNumber} are for ${facts.repo.name}, not ${repo}: nothing is asked`);
  }
  return {
    pr, facts, prep, fromTag, source: inputs.source, reships: inputs.reships,
  };
}

// ---------------------------------------------------------------------------
// The note a release PR keeps

// The notes this job wrote: by the login the token belongs to (a personal access token), or by a login
// `--note-author` names (the Actions bot, which `GET /user` cannot tell). With `--note-app` (the hub's central ask, whose token is a
// GitHub App's), by that App: a comment its bot made (lib/ask.js `madeByApp`), and `GET /user` is not asked. A comment by anyone else,
// a bot included, never counts: anyone who can comment could otherwise stop the ask. With `refused` (an array), `{ id, again }` of the hub
// App's claims Slack refused (lib/ask.js `parseRefused`), which count as no ask, are added to it.
async function readNotes({
  github, u, authors, appId = null, refused = null,
}) {
  const own = appId ? null : await github.viewerLogin();
  const trusted = new Set([...(own ? [own] : []), ...authors].map((l) => l.toLowerCase()));
  if (!trusted.size && !appId) throw new ReleaseError('cannot tell which comments are this job\'s own notes: the token has no login, so pass --note-author <the login its comments carry>');
  const found = [];
  for (const c of await github.listIssueComments(u.repo, u.prNumber)) {
    if (!c || !c.user) continue;
    if (!trusted.has(String(c.user.login).toLowerCase()) && !madeByApp(c, appId)) continue;
    const state = parseState(c.body);
    if (state) found.push({ id: c.id, state });
    else if (refused && madeByApp(c, appId)) { const r = parseRefused(c.body); if (r) refused.push({ id: c.id, again: r.again === true }); }
  }
  found.sort((a, b) => Date.parse(a.state.sentAt) - Date.parse(b.state.sentAt));
  return found;
}

// ---------------------------------------------------------------------------
// Who to tag

// The approver list: `SHIPYARD_APPROVERS`, a JSON object of GitHub login to Slack user id (the
// `slack` environment holds it, set from the area's approver team). Slack ids are not secrets, but
// they name people, so they are never printed. Returns `Map<lowercase login, { login, id }>`. A list
// that is missing, empty, not valid JSON, not an object or with no usable entry is a ReleaseError
// naming the variable (exit 2): nothing is posted, and nothing falls back to "any person's approval".
// The ask is its own workflow, so a failure here never blocks the release. An entry that is not a
// login with a Slack id is skipped with a warning, never echoed.
function readApprovers(text, warn, where = 'the slack environment') {
  const name = 'SHIPYARD_APPROVERS';
  if (text === undefined || text === null || !String(text).trim()) {
    throw new ReleaseError(`${name} is not set: set it in ${where}, as a JSON object of GitHub login to Slack user id`);
  }
  let json;
  try {
    json = JSON.parse(String(text));
  } catch {
    throw new ReleaseError(`${name} is not valid JSON: it must be an object of GitHub login to Slack user id`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new ReleaseError(`${name} must be a JSON object of GitHub login to Slack user id`);
  }
  const list = new Map();
  for (const [login, id] of Object.entries(json)) {
    if (!LOGIN.test(login) || typeof id !== 'string' || !SLACK_USER.test(id)) {
      warn(`${name}: the entry for ${JSON.stringify(login.slice(0, 40))} is not a GitHub login with a Slack user id, so it is not used`);
      continue;
    }
    list.set(login.toLowerCase(), { login, id });
  }
  if (!list.size) throw new ReleaseError(`${name} lists no approver: it needs at least one GitHub login with a Slack user id`);
  if (list.size > MAX_TAGGED) throw new ReleaseError(`${name} lists ${list.size} approvers: at most ${MAX_TAGGED} are kept`);
  return list;
}

// The release's changes that still need an independent approval, each with the people who drove it (`drivers`: whose approval
// does not cover it, which with the base's `releaseApproval: requester` is only the people who wrote it).
// A commit with no PR needs one too, from a person who did not write it (its author and committer drove it,
// lib/commit-writers.js). Read once per run, and only when needed.
// Read in every repo, whatever `askSecondApprover` says: rule 9 of the release check counts only an approval from a
// person who did not drive a change, so who can finish the release depends on it everywhere.
async function loadChanges({ github, u, fleetLogins, armedLabel }) {
  if (u.needing) return u.needing;
  const reviewsByPr = new Map();
  const driversByPr = new Map();
  const headsByPr = new Map();
  const writersByPr = new Map();
  const may = u.config.releaseApproval === 'requester';
  // Each commit writer's write access, read once however many changes name them (lib/drivers.js `writersOfPull`).
  const access = new Map();
  for (const change of u.facts.prs) {
    // As `shipyard record` reads each change: its reviews, the last head it had before it merged
    // (an approval counts only of that), and the issues GitHub links to it (their authors drove it).
    const [reviews, merged, linked] = await Promise.all([
      github.listPullReviews(u.repo, change.number),
      github.getPull(u.repo, change.number),
      github.listClosingIssues(u.repo, change.number),
    ]);
    reviewsByPr.set(change.number, reviews);
    headsByPr.set(change.number, merged.head && /^[0-9a-f]{40}$/.test(String(merged.head.sha)) ? merged.head.sha : null);
    driversByPr.set(change.number, await driversOf({ github, repo: u.repo, pr: change, issues: [...linked, ...(change.issues || [])], armedLabel }));
    // With the base's `releaseApproval: requester`, who wrote it, as `shipyard record` reads them: from the PR GitHub answers now
    // (its author and its commits' writers), never the cut's facts.
    if (may) {
      writersByPr.set(change.number, await writersOfPull({
        github, repo: u.repo, number: change.number, pull: merged, fleetLogins, access,
      }));
    }
  }
  const writersBySha = new Map();
  for (const c of u.facts.unattributed || []) {
    if (c && /^[0-9a-f]{40}$/.test(String(c.sha)) && !writersBySha.has(c.sha)) writersBySha.set(c.sha, await commitWriters({ github, repo: u.repo, sha: c.sha }));
  }
  // The release PR's own approvals are not passed: they are what `releaseApproval` weighs next.
  const changes = changesRow({
    facts: u.facts, reviewsByPr, driversByPr, headsByPr, fleetLogins, writersBySha, requesterMayApprove: may, writersByPr,
  });
  const barredByPr = new Map(changes.lines.map((l) => [l.pr, new Set(l.barred)]));
  // `wrote`: everyone barred from the change wrote it. Off, or where GitHub cannot vouch for every writer of a PR (lib/drivers.js
  // `writersOfPull`), its drivers are barred too, and someone who only asked for it must never be told they wrote it.
  const unsure = new Set(changes.unsure || []);
  u.needing = [
    ...changes.failing.map((n) => ({ ref: `#${n}`, drivers: barredByPr.get(n) || new Set(), wrote: may && !unsure.has(n) })),
    ...changes.unattributed.map((c) => ({ ref: `commit ${c.sha}`, drivers: new Set(c.drivers), wrote: true })),
  ];
  return u.needing;
}

// A person as the page names them: their GitHub profile name, else their login. A name that cannot be read is
// the login: the ask is a courtesy, and never stops for a name.
async function nameOf(github, login) {
  try {
    return (await github.getUserName(login)) || login;
  } catch {
    return login;
  }
}

// Who to tag: the approver list, narrowed to `people.tag` where the repo names it, less (where the repo asks for a
// second approver) anyone who drove every change that still needs an independent approval, then (in every repo) only those
// who drove none of them, when any did not (lib/approver-cover.js). A login that is named (by `people.tag`)
// or approved the release PR but has no entry is named in plain text, with no mention: it is `untagged`.
async function resolveApprovers({
  github, u, approvers, tagOverride, fleetLogins, armedLabel, unlisted, warn, open = null,
}) {
  const candidates = new Map(); // lowercase login -> { login, id }
  const untagged = new Map(); // lowercase login -> login
  const wanted = tagOverride || u.config.tag;
  if (!wanted) {
    for (const [key, entry] of approvers) candidates.set(key, entry);
  } else {
    for (const login of wanted) {
      const entry = approvers.get(login.toLowerCase());
      if (entry) candidates.set(login.toLowerCase(), entry);
      else {
        untagged.set(login.toLowerCase(), login);
        warn(`${login} has no entry in SHIPYARD_APPROVERS, so is named and not tagged`);
      }
    }
  }
  for (const login of unlisted) {
    if (!untagged.has(login.toLowerCase())) {
      untagged.set(login.toLowerCase(), login);
      warn(`${login} approved the release PR but has no entry in SHIPYARD_APPROVERS, so is named and not tagged`);
    }
  }

  // The changes that still need an independent approval, each with the people who drove it (rule 9 of the release check).
  const changes = await loadChanges({ github, u, fleetLogins, armedLabel });
  const needing = changes.map((c) => c.drivers);

  // Where the repo asks for a second approver, everyone who drove every change that still needs an independent approval
  // is left out. A commit with no PR was driven by its author and committer, who are left out as for any change. Where it does not,
  // nobody is left out for that.
  const excluded = u.config.askSecondApprover ? drovesEvery(needing) : new Set();
  const leftOut = [];
  const left = new Map();
  for (const [key, entry] of candidates) {
    if (excluded.has(key)) leftOut.push(entry.login);
    else left.set(key, entry);
  }

  // Of those left, an approver who drove none of the changes can complete the release alone: only they are tagged, and
  // the others (who drove some) are named as not enough alone. When nobody can, everyone left is tagged, with the
  // smallest set who cover every change between them (or the fact that no set does).
  // `open`: when a counted approval of the release PR is already in, only the changes it leaves uncovered are still to be covered.
  const stillOpen = open ? changes.filter((c) => open.has(c.ref)).map((c) => c.drivers) : needing;
  const fit = whoCanFinish({ needing: stillOpen, approvers: [...left.keys()] });
  const tagged = (fit.alone.length ? fit.alone : [...left.keys()]).map((key) => left.get(key));
  const notEnough = fit.alone.length ? fit.notAlone.map((key) => left.get(key).login) : [];
  const together = fit.together ? fit.together.map((key) => left.get(key).login) : null;
  const nobodyCovers = !fit.alone.length && left.size > 0 && stillOpen.length > 0 && !fit.together;
  if (!tagged.length) warn('nobody is tagged: the ask is posted with no mention');
  return {
    tagged, untagged: [...untagged.values()], leftOut, notEnough, together, nobodyCovers,
  };
}

// ---------------------------------------------------------------------------
// The hub's claim

// The hub's poll runs the ask again every 15 minutes, so a note that cannot be written after the post would post the same ask
// every time. The hub's ask therefore writes its note first, as a claim (`pending`, lib/ask.js), and posts second:
//   - a claim that cannot be written posts nothing, and the next poll tries again (a claim GitHub saved and answered an error to is
//     found again and deleted, or set back to refused when it was written over one; one saved after that look is named in the error,
//     for a person to delete);
//   - Slack refusing the message, or never being reached (`notPosted`), edits the claim into a refused one (`refused`, lib/ask.js
//     `parseRefused`), which holds nothing back, so a later poll asks again. That poll writes its claim over the same comment, so a
//     Slack that refuses for a day leaves one comment on the PR, and its subscribers are not told of it again on every poll;
//   - any other Slack failure (a timeout, a dropped connection, a 5xx: the message may be there), a run killed before the claim is
//     marked, and a lost answer all keep the claim, which holds the ask back for an hour (lib/ask.js `askHold`). Nothing says whether
//     Slack has the message, and a missing ask stops a release where a second is a nuisance, so a claim over an hour old with no thread
//     is asked about once more: the second claim is written over the first (`again`), and its ask says it may repeat an earlier message.
//     A second claim that also ends with no thread stays held, and the poll warns, naming the PR and what a person does. A PR gets at
//     most two asks, and never none without a warning;
//   - the note with the thread replaces the claim after the post. A note that cannot be written then is tried as a new comment, so the
//     thread is known, and only when that fails too does the claim, with no thread, give the second ask an hour later.
// A repo's own ask (no `--note-app`) is run again by a person and writes its note after the post, as it always did.
const NOTE_WAITS_MS = [1000, 3000];
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// A write to the claim (an edit or a delete, which is the same however often it is made: lib/github.js `deleteIssueComment` takes a note already gone as deleted), tried again after each wait of `waits`.
async function writeNote(write, { sleep = pause, waits = NOTE_WAITS_MS } = {}) {
  for (let i = 0; ; i++) {
    try {
      return await write();
    } catch (e) {
      if (i >= waits.length) throw e;
      await sleep(waits[i]);
    }
  }
}

const NOTE_NAME = 'the note "Asking the approvers in Slack"';

// The claim, as Slack refused it: the same channel, time and logins, holding nothing back.
const refusedOf = ({
  asked, sentAt, tagged, again,
}) => ({
  v: 1, refused: true, ...(again ? { again: true } : {}), asked, sentAt, tagged,
});

// ---------------------------------------------------------------------------
// One release PR

// A re-ship, as the ask tells it: the release data's `reships` list holds every re-ship of the version up to this one, oldest first (the
// re-ship cut adds its own entry last), so a release PR with n of them is the (n + 1)th try, and the newest earlier release PR (merged,
// did not ship) is the last entry's `releasePr`. What it changes is the fix
// list its page holds (null where the page does not say). Null for a first cut, and for a release whose data has no list (cut before it).
function reshipOf({ reships, body }) {
  if (!Array.isArray(reships) || !reships.length) return null;
  return { tries: reships.length + 1, previous: reships[reships.length - 1].releasePr, fixes: reshipFixNumbers(body) };
}

// What the ask holds of the release: the product as the page's heading names it, the release's tag, the release PR, the manager's
// paragraph, what a format-4 prep asks the approver to check first (none for a format-3 prep or a prep with no `checkFirst`),
// the checks count from the record's decision table and how many PRs the page lists as merged past a reviewer's call for a person, and,
// for a re-ship, which try it is and what it changes (`reshipOf`).
function releaseForAsk({
  facts, prep, tag, url, record, reship = null,
}) {
  return {
    reship,
    product: productOf(facts),
    tag,
    url,
    ask: prep.report.ask,
    checkFirst: checkFirstOf(prep),
    headline: headlineOf(prep),
    checks: record.checks,
    gated: record.gated,
  };
}

// Asks about one release PR, or finds nothing to do. Returns 0, or throws a Refusal (exit 1)
// or an error (exit 2). `say` and `warn` write what the run prints.
async function askRelease({ github, getSlack, repo, prNumber, opts, approvers, tagOverride, authors, fleetLogins, now, say, warn, current = null, sleep = pause }) {
  const {
    pr: found, facts, prep, fromTag, source, reships,
  } = await readInputs({
    github, repo, prNumber, current,
  });
  const { pr, tag } = await checkReleasePr({ github, repo, prNumber, facts, prep, fromTag, pr: found });
  if (!pr.base || typeof pr.base.ref !== 'string' || !pr.base.ref) throw new ReleaseError(`#${prNumber} names no base branch`);
  const { config, file: configFile } = await readConfig({
    github, repo, baseRef: pr.base.ref, headSha: pr.head.sha, opts, warn,
  });
  const url = typeof pr.html_url === 'string' && /^https:\/\/[^\s<>|]+$/.test(pr.html_url) ? pr.html_url : `https://github.com/${repo}/pull/${prNumber}`;
  const u = { facts, prep, repo, prNumber, pr, tag, config, url };

  // A repo whose release branch says no approval is required (`releaseApproval: none`) is not asked for one, unless the release still needs
  // a person: it holds a PR merged past a reviewer's call for a person (its page lists it), or GitHub's own rules on the base branch require
  // a review, which `none` cannot lift. Then it is asked as any release is, with a note that says why, and nothing about the changes'
  // own approvals is read: under none no change needs one. The need comes from the page as well as from this run's own read of GitHub's rules
  // (lib/release-pr.js `needsApproval`): the record reads them once for the page, so a release whose page says a person's approval is still
  // needed is asked about even where this run's read of the rules answers otherwise, and the ask is never skipped for a release the page parks.
  let stillNeeded = null;
  if (config.releaseApproval === 'none') {
    const gated = gatedCount(pr.body);
    const review = await reviewRequiredOn({ github, repo, branch: pr.base.ref, warn });
    const page = (readRecord(pr.body) || {}).needsApproval === true;
    if (!gated && !review && !page) {
      say(`Not asked: releaseApproval is none in ${configFile} on ${pr.base.ref}, so the release needs no approval.\n`);
      return 0;
    }
    stillNeeded = { gated, review, page };
    u.needing = [];
  }

  const channel = opts.channel || config.channel;
  // No channel on the base is a notice, not a failure: the first release after `ask.channel` is added to a work branch
  // has none on the base yet, and an ask is a courtesy that must never turn a run red or hold a release. A channel that
  // is set but malformed was refused by readConfig above (exit 2).
  if (!channel) {
    say(`Not asked: ${pr.base.ref} has no ask.channel in ${configFile} yet.\n`);
    return 0;
  }

  const refusedNotes = [];
  const notes = await readNotes({
    github, u, authors, appId: opts.noteApp === undefined ? null : Number(opts.noteApp), refused: refusedNotes,
  });
  const earliest = notes[0] || null;
  if (earliest && earliest.state.asked !== channel) {
    throw new Refusal(`the ask was posted in ${earliest.state.asked}, not ${channel}: nothing more is sent`);
  }
  const at = now();
  // The ask is never sent twice, and nothing follows it. Nothing about the approvals is read for a
  // release PR already asked about. The hub's claim with no thread holds it back for an hour only, and once (`askHold`).
  const hold = askHold(notes, at.getTime());
  if (hold.held) {
    if (hold.kind === 'stuck') {
      warn(stuckMessage(repo, prNumber, hold.note.state));
      say(`Not asked again: both asks of ${repo}#${prNumber} were started and neither has a Slack thread, so a person looks in ${hold.note.state.asked}.\n`);
    } else if (hold.kind === 'claim') say(`Already asking, since ${hold.note.state.sentAt}: nothing more is asked.\n`);
    else say(`Already asked at ${hold.note.state.sentAt}: nothing more is asked.\n`);
    return 0;
  }
  // The second ask: the first claim, with no thread for over an hour, is written over.
  const second = hold.again || null;
  // A claim Slack refused that was itself a second claim leaves an earlier ask that may be in the channel: still a second ask.
  const again = second !== null || (refusedNotes.length > 0 && refusedNotes[0].again);

  // A prep file cut before `report.ask` existed has none, and the ask has no paragraph of its own to post: the headline and
  // the changes are not the manager's words for an approver, so nothing is posted until the file holds it. A release already
  // asked about (above) is never refused for it.
  if (typeof prep.report.ask !== 'string' || !prep.report.ask.trim()) {
    throw new Refusal(source === 'body'
      ? `the prep file the cut of #${prNumber} used has no report.ask, the one paragraph the ask posts: add it to the prep file (docs/prep-file.md) and cut the release again; nothing is asked`
      : `the prep file on #${prNumber} has no report.ask, the one paragraph the ask posts: add it to releases/${tag}/prep.json on the release branch (docs/prep-file.md), then run \`shipyard record --update\`; nothing is asked`);
  }

  // A release PR is a draft until its record says SHIP, then it is marked ready for review. An approval
  // cannot count on a draft, so a draft is not asked about: the record run that marks it ready asks.
  if (pr.draft === true) throw new Refusal(`#${prNumber} is a draft: a release PR is asked about once it is ready for review (its record says SHIP)`);

  // The release PR is the one `shipyard cut` opened, and its record is in, for its current commit.
  const record = readRecord(pr.body);
  if (!record) throw new Refusal(`#${prNumber} has no control record yet: run \`shipyard record --update\` first`);
  // The record has results once it holds the build marker, which it writes whenever it read the release run's results;
  // a record from before then has an evidence link instead.
  if (!record.tested && !record.evidence) throw new Refusal(`#${prNumber}'s control record has no results from the release run yet: run \`shipyard record --update\` first`);
  if (!String(pr.head.sha).startsWith(record.head)) {
    throw new Refusal(`#${prNumber}'s control record was read for ${record.head}, but the PR is at ${String(pr.head.sha).slice(0, 7)}: run \`shipyard record --update\` again`);
  }
  u.record = record;

  // A release PR without the approval it needs (lib/release-approval.js: a listed approver, at its
  // current commit, who did not drive the changes still needing one, or with the base's releaseApproval: requester, did not
  // write them) is still to be asked about.
  const unlisted = new Set(); // logins that approved the release PR and have no entry in the list
  let open = null; // the refs of the changes a counted approval leaves uncovered, once one is in
  const reviews = await github.listPullReviews(repo, prNumber);
  // With no person's approval at the head there is nothing more to read: it waits.
  if (approvalRow({ releaseReviews: reviews, head: pr.head.sha, fleetLogins }).state === 'pass') {
    const needing = await loadChanges({ github, u, fleetLogins, armedLabel: opts.armedLabel });
    const approval = releaseApproval({
      releaseReviews: reviews, head: pr.head.sha, fleetLogins, approvers: new Set(approvers.keys()), needing,
    });
    if (approval.state === 'pass') {
      say(`Nothing to ask: the release PR is approved at its current commit by an approver${stillNeeded ? '' : ` who did not ${config.releaseApproval === 'requester' ? 'write' : 'drive'} its changes`}.\n`);
      return 0;
    }
    for (const n of approval.notCounted) {
      warn(`#${prNumber}: ${n.login}'s approval does not count: ${n.why}`);
      if (n.unlisted) unlisted.add(n.login);
    }
    if (approval.by.length) open = new Set(approval.uncovered);
    const uncovered = new Set(approval.uncovered);
    const wrote = config.releaseApproval === 'requester' && needing.filter((c) => uncovered.has(c.ref)).every((c) => c.wrote);
    if (approval.by.length) warn(`#${prNumber}: the approval of ${approval.by.join(', ')} does not cover ${approval.uncovered.join(', ')}, which ${approval.by.length === 1 ? 'they' : 'they each'} ${wrote ? 'wrote' : 'drove'}`);
  }

  const slack = getSlack();
  const people = await resolveApprovers({ github, u, approvers, tagOverride, fleetLogins, armedLabel: opts.armedLabel, unlisted, warn, open });
  // The ask holds nothing of the page but what `releaseForAsk` lists.
  const release = releaseForAsk({
    facts, prep, tag, url, record, reship: reshipOf({ reships, body: pr.body }),
  });
  const names = people.tagged.map((p) => p.login).join(', ') || 'nobody';

  // The note must read back, or a re-run would ask again: checked before anything is posted.
  const taggedLogins = people.tagged.map((p) => p.login);
  const probe = {
    v: 1, channel: 'C0000000000', asked: channel, ts: '1.1', sentAt: iso(at), tagged: taggedLogins,
  };
  if (!parseState(stateComment(probe))) throw new ReleaseError('the note for this ask would not read back (a login or the channel is out of shape): nothing is posted');

  const { text, blocks } = askPost({
    mentions: people.tagged.map((p) => p.id),
    release,
    // Named as the page names them, by profile name.
    leftOut: await Promise.all(people.leftOut.map((l) => nameOf(github, l))),
    notEnough: await Promise.all(people.notEnough.map((l) => nameOf(github, l))),
    together: people.together ? await Promise.all(people.together.map((l) => nameOf(github, l))) : null,
    nobodyCovers: people.nobodyCovers,
    untagged: await Promise.all(people.untagged.map((l) => nameOf(github, l))),
    // With the base's releaseApproval: requester, only the people who wrote a change are left out: the notes say "wrote", not "asked for",
    // or "asked for or wrote" where a change GitHub cannot vouch for every writer of bars who asked for it too.
    wrote: config.releaseApproval !== 'requester' ? false : (u.needing || []).every((c) => c.wrote) ? true : 'some',
    // The rule the approval is judged by, named where it is not the default.
    requester: config.releaseApproval === 'requester' ? 'releaseApproval: requester' : false,
    none: stillNeeded,
    again,
  });
  // The hub's ask holds the PR back before it posts (see "The hub's claim").
  const hub = opts.noteApp !== undefined;
  // What a claim left on the PR with no thread comes to (lib/ask.js `askHold`).
  const lateNote = again ? 'no poll asks again, and the poll warns' : 'a poll asks again an hour after it was written';
  let claim = null;
  const pending = {
    v: 1, pending: true, ...(again ? { again: true } : {}), asked: channel, sentAt: iso(at), tagged: taggedLogins,
  };
  if (hub) {
    if (!parseState(stateComment(pending))) throw new ReleaseError('the claim for this ask would not read back (a login or the channel is out of shape): nothing is posted');
    // A claim GitHub did not save (a 4xx) leaves nothing behind. Any other failure (a 5xx, a timeout) may have been saved after the
    // look that cleans one up, which a person's delete then undoes.
    const failed = (e, stuck) => new ReleaseError(`nothing was posted: ${NOTE_NAME} that holds the ask back could not be written on ${repo}#${prNumber} (${e.message}); ${stuck
      ? `GitHub could not say whether it was saved, or ${stuck.what} (${stuck.e.message}): if the note is on the PR, delete it, or ${lateNote}`
      : e instanceof GitHubError && e.status >= 400 && e.status < 500 ? 'the next poll tries again' : `the next poll tries again, unless GitHub saved the note late: if it shows on the PR, delete it, or ${lateNote}`}`);
    // A claim Slack refused before, or the first claim that has no thread, is written over, not added to: an edit, which tells the PR's
    // subscribers nothing. An edit that fails is set back to what the comment held.
    const reuse = second ? { id: second.id, back: second.state } : refusedNotes.length ? { id: refusedNotes[0].id, back: refusedOf(pending) } : null;
    if (reuse !== null) {
      try {
        await writeNote(() => github.updateIssueComment(repo, reuse.id, stateComment(pending)), { sleep });
        claim = { id: reuse.id };
      } catch (e) {
        // A claim a person deleted since it was read is gone: a new claim is written below.
        if (!(e instanceof GitHubError && e.status === 404)) {
          // An edit GitHub saved and answered an error to would hold every later poll back with nothing posted: it is set back.
          try {
            await writeNote(() => github.updateIssueComment(repo, reuse.id, stateComment(reuse.back)), { sleep });
          } catch (back) {
            throw failed(e, { what: 'set it back', e: back });
          }
          throw failed(e, null);
        }
      }
    }
    if (!claim) {
      try {
        claim = await github.createIssueComment(repo, prNumber, stateComment(pending));
      } catch (e) {
        // GitHub can save a comment and still answer with an error. A claim that is on the PR now, with this run's own time, is ours: it
        // is deleted, or it would hold every later poll back with nothing posted.
        let stuck = null;
        try {
          const mine = (await readNotes({ github, u, authors, appId: Number(opts.noteApp) })).filter((n) => n.state.pending && n.state.sentAt === pending.sentAt);
          for (const n of mine) await writeNote(() => github.deleteIssueComment(repo, n.id), { sleep });
        } catch (reading) {
          stuck = { what: 'delete it', e: reading };
        }
        throw failed(e, stuck);
      }
    }
  }
  const claimId = claim && claim.id !== undefined && claim.id !== null ? claim.id : null;
  let posted;
  try {
    posted = await slack.postMessage(channel, text, { blocks });
    if (!posted.ts || !posted.channel) throw new SlackError('Slack answered no message id to chat.postMessage');
  } catch (e) {
    if (!hub || !(e instanceof SlackError)) throw e;
    if (e.notPosted) {
      // Slack did not take it: the claim is edited into a refused one, which holds nothing back, so a later poll asks; that poll
      // writes its claim over it, so a Slack that keeps refusing leaves one comment, edited, never a new one for each poll.
      try {
        if (claimId === null) throw new Error('GitHub answered no id for the note');
        await writeNote(() => github.updateIssueComment(repo, claimId, stateComment(refusedOf(pending))), { sleep });
      } catch (clearing) {
        throw new SlackError(`${e.message}, so nothing was posted, but ${NOTE_NAME} on ${repo}#${prNumber} could not be marked as not asked (${clearing.message}): a person can delete it so the next poll asks, or else ${lateNote}`);
      }
      throw e;
    }
    // Slack may have taken it (a timeout, a dropped connection, a 5xx, or an answer with no message id): the claim stays, and holds the
    // ask back for an hour (a second ask follows, once: `askHold`).
    throw new SlackError(`${e.message}. The message may be in ${channel}, and ${NOTE_NAME} on ${repo}#${prNumber} holds the ask back: look in ${channel}, and if the message is not there, delete the note and the next poll asks at once; left alone, ${again ? 'no poll asks again, and the poll warns' : 'a poll asks once more an hour after it was written, saying it may repeat an earlier message'}`);
  }
  const state = {
    v: 1, channel: posted.channel, asked: channel, ts: posted.ts, sentAt: iso(at), tagged: taggedLogins,
  };
  if (hub) {
    // The thread replaces the claim. A note that cannot be written now is tried as a new comment, so the thread is on the PR: the claim
    // alone, with no thread, would give a second ask an hour later. Only when that fails too is the claim all there is.
    try {
      if (claimId === null) throw new Error('GitHub answered no id for the claim');
      await writeNote(() => github.updateIssueComment(repo, claimId, stateComment(state)), { sleep });
    } catch (e) {
      try {
        await writeNote(() => github.createIssueComment(repo, prNumber, stateComment(state)), { sleep });
        warn(`#${prNumber}: the ask was posted in ${channel}, but ${NOTE_NAME} could not be completed with its thread (${e.message}); the thread is in a new note, which stops any second ask`);
      } catch (e2) {
        warn(`#${prNumber}: the ask was posted in ${channel}, but ${NOTE_NAME} could not be completed with its thread (${e.message}), nor written as a new note (${e2.message}); ${again ? 'no poll asks again' : 'a poll asks once more an hour after it was written, saying it may repeat an earlier message'}`);
      }
    }
  } else {
    try {
      await github.createIssueComment(repo, prNumber, stateComment(state));
    } catch (e) {
      throw new ReleaseError(`the ask was posted in Slack, but the note on ${repo}#${prNumber} could not be written (${e.message}); a re-run would ask again, so remove the Slack message or write the note by hand`);
    }
  }
  say(`Asked in ${channel} for ${tag} (tagged: ${names}${people.leftOut.length ? `; left out: ${people.leftOut.join(', ')}` : ''}${people.notEnough.length ? `; not enough alone: ${people.notEnough.join(', ')}` : ''}${people.together ? `; needs together: ${people.together.join(', ')}` : ''}${people.untagged.length ? `; no entry in the approver list: ${people.untagged.join(', ')}` : ''}).\n`);
  return 0;
}

// ---------------------------------------------------------------------------

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const now = io.now || (() => new Date());
  // A warning is a workflow annotation, so it shows on the run and not only in the log. The job echoes
  // this command's stderr, which Actions reads.
  const warn = (text) => err.write(`::warning title=Ask::${escapeData(`shipyard ask: ${text}`)}\n`);
  // What an error is: a refusal is exit 1, a failure the command knows is exit 2, anything else is a bug.
  const fail = (e, label) => {
    if (e instanceof Refusal) {
      err.write(`shipyard ask: ${label}refused: ${e.message}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof LintError || e instanceof GitHubError || e instanceof SlackError)) throw e;
    err.write(`shipyard ask: ${label}${e.message}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required|takes no|must))/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  };
  try {
    const opts = parseOptions(argv, FLAGS, {}, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-ask.md for who is tagged and when it asks.\n`);
      return 0;
    }
    if (opts.all && opts.pr !== undefined) throw new ReleaseError('--pr must not be given with --all: name one release PR, or ask about every open one');
    if (opts.headBranch !== undefined && (opts.all || opts.pr !== undefined)) throw new ReleaseError('--head-branch must not be given with --pr or --all: name the release PR one way');
    if (!opts.all && opts.pr === undefined && opts.headBranch === undefined) throw new ReleaseError('--pr is required, or --head-branch, or --all');
    if (opts.headBranch !== undefined && !RELEASE_BRANCH.test(opts.headBranch)) throw new ReleaseError('--head-branch must be a release branch, release/X.Y.Z');
    const repo = env.GITHUB_REPOSITORY;
    if (!repo || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(repo)) throw new ReleaseError('GITHUB_REPOSITORY is required, as <owner>/<name>: the ask is about the repo the job runs in');
    if (opts.pr !== undefined && !/^[1-9][0-9]*$/.test(opts.pr)) throw new ReleaseError('--pr must be the release PR\'s number');
    if (opts.channel !== undefined && !CHANNEL.test(opts.channel)) throw new ReleaseError('--channel must be a Slack channel id or name');
    const tagOverride = opts.tag === undefined ? null : list(opts.tag);
    if (tagOverride && (!tagOverride.length || tagOverride.some((l) => !LOGIN.test(l)))) throw new ReleaseError('--tag must be a list of GitHub logins');
    if (opts.noteApp !== undefined && !/^[1-9][0-9]{0,15}$/.test(opts.noteApp)) throw new ReleaseError('--note-app must be the id of a GitHub App (digits)');
    const authors = list(opts.noteAuthor);
    if (authors.some((l) => !AUTHOR.test(l))) throw new ReleaseError('--note-author must be a list of GitHub logins');
    const fleetLogins = new Set(fleetLoginsOf(opts.fleetLogins));

    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });

    // The release PRs to look at: the one named, the open one of the branch `--head-branch` names, or every open one of this repo (a branch of its own
    // named `release/X.Y.Z`, as `shipyard cut` makes it). With none there is nothing to need a list for.
    let prNumbers;
    if (opts.all || opts.headBranch !== undefined) {
      const open = await github.listOpenPulls(repo);
      prNumbers = open
        .filter((p) => p && p.head && RELEASE_BRANCH.test(String(p.head.ref)) && p.head.repo && String(p.head.repo.full_name).toLowerCase() === repo.toLowerCase())
        .filter((p) => opts.headBranch === undefined || String(p.head.ref) === opts.headBranch)
        .map((p) => p.number)
        .sort((a, b) => a - b);
      if (!prNumbers.length) {
        out.write(opts.all ? 'No open release PR: nothing to ask.\n' : `No open release PR from ${opts.headBranch}: nothing to ask.\n`);
        return 0;
      }
    } else {
      prNumbers = [Number(opts.pr)];
    }

    // The ask needs the list before it posts anything.
    const approvers = readApprovers(env.SHIPYARD_APPROVERS, warn);
    let slack = io.slack || null;
    const getSlack = () => {
      if (slack) return slack;
      if (!env.SHIPYARD_SLACK_BOT_TOKEN) throw new SlackError('SHIPYARD_SLACK_BOT_TOKEN is not set');
      slack = createSlackClient({ token: env.SHIPYARD_SLACK_BOT_TOKEN, apiUrl: env.SLACK_API_URL || undefined });
      return slack;
    };

    // The Shipyard that runs: a release cut two or more minor versions before it is refused (lib/shipyard-version.js).
    const current = currentOf(io);
    // Each release PR on its own: one that is refused or fails never keeps another from being asked.
    let worst = 0;
    for (const prNumber of prNumbers) {
      const label = opts.pr === undefined ? `#${prNumber}: ` : '';
      try {
        const say = (text) => out.write(`${label}${text}`);
        const code = await askRelease({
          github, getSlack, repo, prNumber, opts, approvers, tagOverride, authors, fleetLogins, now, say, warn, current, sleep: io.sleep || pause,
        });
        worst = Math.max(worst, code);
      } catch (e) {
        worst = Math.max(worst, fail(e, label));
      }
    }
    return worst;
  } catch (e) {
    return fail(e, '');
  }
}

module.exports = {
  run, USAGE, readNotes, readApprovers, CHANNEL, releaseForAsk,
};
