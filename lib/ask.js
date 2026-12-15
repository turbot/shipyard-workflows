'use strict';

// The approver ask, as pure functions: who is left to tag, the text of the ask, and the note a
// release PR keeps so a re-run never asks twice.
// No network, no files. `ask-command.js` reads GitHub and Slack and hands the answers in.

const { hasSecret } = require('./record');
const { whoCanChange } = require('./branch-review');
const { tryName, sinceTry } = require('./changelog');

const STATE_MARKER = 'shipyard:ask';
const STATE_PATTERN = /<!-- shipyard:ask (\{[^\n]*?\}) -->/;
const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
const SLACK_CHANNEL_ID = /^[A-Z0-9]{5,20}$/;
// A GitHub login is at most 39 characters. The approver list, `people.tag` and `--tag` are held to the
// same pattern and cap the note is read back with, so the ask never writes a note it cannot read.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const MAX_TAGGED = 100;
// A Slack channel, by id or by name (a `#` is optional). The one pattern for `--channel`, a repo's `ask.channel` and the hub's caller map.
const CHANNEL = /^(?:[CG][A-Z0-9]{6,20}|#?[a-z0-9][a-z0-9._-]{0,79})$/;
// `report.ask` is 70 words at most (lib/lint-prep.js); the cap here only keeps a prep file no lint read from posting a wall of text.
const ASK_MAX = 800;
// A headline is 8 words or fewer: the cap is only a bound on what a prep file could hold, never a cut of a real one.
const HEADLINE_MAX = 200;

// ---------------------------------------------------------------------------
// Text from outside

// A text from outside as one line: no control characters, no secret pattern, a length cap. The blocks use it as it is.
function cleanText(value, max = 80) {
  let text = String(value === undefined || value === null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (hasSecret(text)) text = '(redacted)';
  if ([...text].length > max) text = `${[...text].slice(0, max - 1).join('')}…`;
  return text;
}
// What Slack treats as markup in `text` is `&`, `<` and `>`: escaped, so a name can never open a link or a mention.
function slackText(value, max = 80) {
  return cleanText(value, max).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const mention = (id) => `<@${id}>`;

// Slack turns a bare domain in the `text` of a message (`guardrails.turbot.com`) into a link, and a product can be named that way.
// What people read is the `blocks` (`askPost`), where a `text` element is never linked: only a `link` element is. This `text` is the
// fallback of a notification, and a zero-width space after each dot of the name keeps it plain there too. (Escaped like any name.)
const plainName = (value, max) => slackText(value, max).replace(/\.(?=[A-Za-z0-9])/g, '.\u200b');

const nameList = (names) => {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
};

// ---------------------------------------------------------------------------
// Who to leave out

// The logins that drove every change in `driverSets` (one set of lowercase logins for each change
// that still needs an independent approval). No such change, or one nobody drove (a commit with
// no PR whose writers GitHub links to no account), leaves nobody out.
function drovesEvery(driverSets) {
  if (!driverSets.length) return new Set();
  const [first, ...rest] = driverSets;
  return new Set([...first].filter((login) => rest.every((s) => s.has(login))));
}

// ---------------------------------------------------------------------------
// The text

// The checks sentence, from the count the release PR's own page gives. It says "all" only of a count that is all of them, or
// all of those that apply: a check skipped by design (the page's `✅ 37 of 38 passed ... skipped`) is counted out, said once and
// given the page's own reason. A check still running, a partial count the page does not call skips or no count at all gets the
// sentence that claims nothing. `esc` is how the reason from outside is cleaned for where it goes.
const WHERE = 'on the build that goes live, and the evidence is linked in the PR.';
const NOT_PASSED = 'Not every check has passed yet, and the PR has the details.';
const SKIP_REASON_MAX = 200;
function checksSentence(checks, esc = cleanText) {
  if (!checks || checks.state !== 'pass' || !(checks.total > 0)) return NOT_PASSED;
  if (checks.passed === checks.total) return checks.total === 1 ? `The check passed ${WHERE}` : `All ${checks.total} checks passed ${WHERE}`;
  const skipped = checks.skipped;
  if (!(checks.passed > 0) || !Number.isInteger(skipped) || skipped !== checks.total - checks.passed) return NOT_PASSED;
  const applied = checks.passed === 1 ? `The 1 check that applies passed ${WHERE}` : `All ${checks.passed} checks that apply passed ${WHERE}`;
  const reason = skipped === 1 && checks.skipReason ? esc(String(checks.skipReason).replace(/[.\s]+$/, ''), SKIP_REASON_MAX) : '';
  const skip = skipped === 1 ? '1 was skipped' : `${skipped} were skipped`;
  return `${applied} ${reason ? `${skip}: ${reason}.` : `${skip}, and the PR says why.`}`;
}

// The sentence about PRs that merged past a reviewer's call for a person, when the release holds any: how many, and where they
// are listed. Nothing for none, or for a count that is not a whole number above zero.
function gatedSentence(count) {
  if (!Number.isInteger(count) || count < 1) return '';
  return count === 1
    ? "1 PR in this release merged past a reviewer's call for a person to look at it: it is listed at the top of the PR, so read it before you approve."
    : `${count} PRs in this release merged past a reviewer's call for a person to look at them: they are listed at the top of the PR, so read them before you approve.`;
}

// The sentence about what to check before approving, in the words of the prep file's `report.checkFirst` (one sentence, which
// the lint holds it to), ended with a full stop when it has none. Nothing for no check, or a text that is not a string.
function checkFirstSentence(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

// The note under `releaseApproval: none`: the repo asks for no approval, and this release needs a person's all the same, and why.
function noneNote({ gated, review, page = false }, esc) {
  const why = [];
  if (Number.isInteger(gated) && gated > 0) why.push(`it holds ${gated === 1 ? 'a PR' : 'PRs'} that merged past a reviewer's call for a person`);
  if (review && review.unread) why.push(`the rules GitHub applies to ${esc(review.branch, 60)} could not be read, so a review of a PR into it is taken as required`);
  else if (review) why.push(`GitHub requires ${review.count === 1 ? 'a review' : `${review.count} approving reviews`} of a PR into ${esc(review.branch, 60)}, which ${whoCanChange(review)}`);
  // The release PR's page says a person's approval is needed where this run's own read of the rules does not (the record read them once, for the page).
  if (!review && !gated && page) why.push("the release PR's page says a person's approval is needed");
  return `This repo's releases need no approval (releaseApproval: none), but this one needs a person's: ${why.join(', and ')}.`;
}

// The first lines of a re-ship's ask: that it is a second (or later) try at a version whose release PR merged and did not ship, so it needs
// its own approval, and whether its content changed. `reship` is `{ tries, previous, fixes }`: which try this is (2 for the first re-ship),
// the newest earlier release PR, and the fix PRs the page lists (`[]` for none, null where the page does not say). Nothing for a first cut.
function reshipSentences(reship, tag, esc) {
  if (!reship) return '';
  const { tries, previous, fixes } = reship;
  if (!Number.isSafeInteger(tries) || tries < 2 || !Number.isSafeInteger(previous) || previous < 1) return '';
  const first = `${tryName(tries)[0].toUpperCase()}${tryName(tries).slice(1)} at ${esc(tag, 40)}: #${previous}${tries > 2 ? ` (the ${tryName(tries - 1)})` : ''} merged but did not ship, so it needs a new approval.`;
  const since = sinceTry(tries);
  let content;
  if (Array.isArray(fixes) && fixes.length === 0) content = `The content is the same as ${since}.`;
  else if (Array.isArray(fixes)) content = `It adds ${fixes.length === 1 ? 'this fix' : 'these fixes'} to ${since}: ${nameList(fixes.map((n) => `#${n}`))}.`;
  else content = `The release PR's page says what changed since ${since}.`;
  return `${first} ${content}`;
}

// The first lines of the hub's second ask, made when the first was started and never confirmed (`askHold`): Slack may hold it already.
const REPEAT = 'This may repeat an earlier message: a first ask for this release was started and Slack never confirmed it.';

// A link for Slack: only `&`, `<` and `>` are markup, and the release PR's address holds none of the last two.
const slackUrl = (url) => String(url).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * The ask, as a person would write it, in three blocks: a greeting with the tags and the release PR's link (a bare address, which
 * Slack does not unfurl: `slack.js` posts with unfurling off), the release
 * manager's one paragraph (`report.ask`) with the checks sentence, and thanks. The page of the release PR keeps the
 * headline, the changes and the answer to "could it break anything?": the ask carries none of them.
 *
 * Returns what `postMessage` takes: `blocks` is what Slack shows, one `rich_text` block, and `text` the same words as the fallback of a
 * notification. In the blocks a name, the paragraph and the notes are `text` elements, which Slack shows as typed and never reads
 * as a link or a mention, so a product named `guardrails.turbot.com` stays plain; the tags are `user` elements and the PR's address
 * is a `link` element.
 *
 * @param {object} i
 * @param {string[]} i.mentions        Slack ids to tag
 * @param {{ product: string, tag: string, url: string, ask: string, checkFirst?: (string|null), gated?: number, checks: ({ state: 'pass', passed: number, total: number, skipped?: number, skipReason?: string } | { state: 'open' } | null) }} i.release
 *   `ask` is the prep file's `report.ask`, and `checkFirst` its `report.checkFirst` (a format-4 prep's, else none): one sentence after the paragraph
 *   `headline` is a format-4 prep's one headline (`headlineOf`), which names the release in the first line; none for a format-3 prep, which names it by product and tag alone
 * @param {string[]} i.leftOut         names (profile names, else logins) of the people who drove every change that needs an independent approval
 * @param {string[]} [i.notEnough]     names of the approvers who are not tagged because they drove some of the changes that need an independent approval, so their approval alone is not enough
 * @param {string[]|null} [i.together] names of a smallest set of approvers who between them cover every change, when no one approver can complete the release alone (all of them are tagged); null or empty otherwise
 * @param {boolean} [i.nobodyCovers]   true when the approvers listed, even together, do not cover every change
 * @param {string|false} [i.requester]  where the repo's release branch sets `releaseApproval: requester`, the words that name the
 *   setting (`releaseApproval: requester`): a note says so, so the approver knows
 *   the rule (whoever asked for a change may approve it, a person who wrote it may not)
 * @param {boolean|'some'} [i.wrote]   true where the repo lets whoever asked for a change approve it (`releaseApproval: requester`): the people
 *   left out or not enough alone wrote the changes, and the notes say so rather than that they asked for them; `'some'` where it
 *   does but a change's writers are not known in full, so who asked for it is barred too: they asked for or wrote them
 * @param {{ gated: number, review: ({ count: number, branch: string }|null), page?: boolean }|null} [i.none]  where the repo's release branch sets `releaseApproval: none` and the
 *   release is asked about all the same: why it still needs a person (`gated`, PRs merged past a reviewer's call for a person; `review`, the review GitHub's
 *   own rules require on the branch the PR goes into; `page`, the release PR's page says a person's approval is needed where neither of those does), said in one note
 * @param {{ tries: number, previous: number, fixes: (number[]|null) }|null} [i.release.reship]  a re-ship: which try it is (2 for the first re-ship), the newest earlier release PR (merged, did not ship) and the fix PRs its page lists (`[]` for none, null where the page does not say); its first lines say so (`reshipSentences`). Null for a first cut, whose ask is unchanged
 * @param {string[]} i.untagged        names (profile names, else logins) of people named (or who approved) with no entry in the approver list: named, never mentioned
 * @param {boolean} [i.again]          the hub's second ask, made because the first was never confirmed (`askHold`): its first lines say it may repeat an earlier message
 * @returns {{ text: string, blocks: object[] }}
 */
function askPost({
  mentions, release: r, leftOut, untagged, notEnough = [], together = null, nobodyCovers = false, wrote = false, requester = false, none = null, again = false,
}) {
  const asked = wrote === 'some' ? 'asked for or wrote' : wrote ? 'wrote' : 'asked for';
  const many = Boolean(together && together.length) || nobodyCovers;
  const who = mentions.length === 1 || many ? 'you' : 'one of you';
  // The words of the ask, once, with each piece from outside passed through `esc`: the text sent for a notification escapes it,
  // the blocks do not (no element of them is read as markup).
  const words = (esc, name) => {
    const ending = `please approve ${name(r.product, 80)} ${esc(r.tag, 40)}${r.headline ? ` - ${name(r.headline, HEADLINE_MAX)}` : ''}?`;
    return {
      // A re-ship's ask begins with its own lines (none for a first cut).
      reship: [reshipSentences(r.reship, r.tag, esc), again ? REPEAT : ''].filter(Boolean).join(' '),
      // What follows the tags (or is the whole greeting, with nobody to tag).
      greeting: mentions.length === 0 ? `Hi, can someone ${ending}` : `, can ${who} ${ending}`,
      body: [esc(r.ask, ASK_MAX), esc(checkFirstSentence(r.checkFirst), ASK_MAX), checksSentence(r.checks, esc), gatedSentence(r.gated)].filter(Boolean).join(' '),
      notes: [
        ...(leftOut.length ? [`It needs an approver other than ${nameList(leftOut.map((n) => esc(n)))}, who ${asked} these changes.`] : []),
        ...(notEnough.length ? [`${nameList(notEnough.map((n) => esc(n)))} ${notEnough.length === 1 ? '' : 'each '}${asked} some of these changes, so an approval from ${notEnough.length === 1 ? 'them' : 'one of them'} alone is not enough.`] : []),
        ...(together && together.length ? [`It needs more than one approval: ${nameList(together.map((n) => esc(n)))} together cover every change.`] : []),
        ...(nobodyCovers ? [`It needs more than one approval, and everyone listed ${asked} some of these changes, so it also needs an approver outside the list.`] : []),
        ...(untagged.length ? [`Not tagged, no entry in the approver list: ${untagged.map((n) => esc(n)).join(', ')}.`] : []),
        ...(none ? [noneNote(none, esc)] : []),
        ...(requester ? [`This repo lets whoever asked for a change approve it (${typeof requester === 'string' ? esc(requester, 40) : 'releaseApproval: requester'}); a person who wrote it cannot.`] : []),
      ],
    };
  };

  const e = words(slackText, plainName);
  const hello = mentions.length === 0 ? e.greeting : `Hi ${mentions.map(mention).join(' ')}${e.greeting}`;
  const text = [...(e.reship ? [[e.reship]] : []), [hello, `\u2022 ${slackUrl(r.url)}`], [e.body], e.notes, ['Thanks!']].filter((p) => p.length).map((p) => p.join('\n')).join('\n\n');

  const t = (value) => ({ type: 'text', text: value });
  const p = words(cleanText, cleanText);
  const greeting = mentions.length === 0
    ? [t(p.greeting)]
    : [t('Hi '), ...mentions.flatMap((id, i) => [...(i ? [t(' ')] : []), { type: 'user', user_id: String(id) }]), t(p.greeting)];
  // A blank line is "\n" at the start of the section after the list, which has no line end of its own.
  const rest = ['\n', p.body, '\n\n', ...(p.notes.length ? [p.notes.join('\n'), '\n\n'] : []), 'Thanks!'].join('');
  const blocks = [{
    type: 'rich_text',
    elements: [
      { type: 'rich_text_section', elements: [...(p.reship ? [t(`${p.reship}\n\n`)] : []), ...greeting, t('\n')] },
      { type: 'rich_text_list', style: 'bullet', elements: [{ type: 'rich_text_section', elements: [{ type: 'link', url: String(r.url) }] }] },
      { type: 'rich_text_section', elements: [t(rest)] },
    ],
  }];
  return { text, blocks };
}

// The text of the ask alone: the fallback `askPost` sends with its blocks.
const askText = (input) => askPost(input).text;

// ---------------------------------------------------------------------------
// The note on a release PR

// Whether a comment was made by the GitHub App with this id (`performed_via_github_app`) through its bot account. Someone who can comment
// on a release PR cannot be taken for the App: the id is GitHub's, never the comment's text. A central ask (lib/hub-ask-command.js)
// trusts the notes of the hub App alone, as the poll's own look at the hub's Shipped comment does (lib/hub-due.js `hubBotOf`).
function madeByApp(comment, appId) {
  const app = Number(appId);
  return Boolean(comment && Number.isSafeInteger(app) && app > 0 && comment.performed_via_github_app
    && Number(comment.performed_via_github_app.id) === app && comment.user && comment.user.type === 'Bot');
}

const isoDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) && !Number.isNaN(Date.parse(v));

// The fields every note holds (the channel asked in, the time and the logins), or null when any is out of shape.
function readNote(body) {
  const m = STATE_PATTERN.exec(String(body || ''));
  if (!m) return null;
  let s;
  try {
    s = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object' || s.v !== 1) return null;
  if (typeof s.asked !== 'string' || !s.asked || s.asked.length > 100) return null;
  if (!isoDate(s.sentAt)) return null;
  if (!Array.isArray(s.tagged) || s.tagged.length > MAX_TAGGED || s.tagged.some((l) => typeof l !== 'string' || !LOGIN.test(l))) return null;
  return s;
}

// The state in a comment body, checked field by field, or null when there is none or any of it
// is out of shape (a comment a person edited into something else is not trusted).
function parseState(body) {
  const s = readNote(body);
  if (!s) return null;
  // A claim Slack refused (`refused`, lib/ask-command.js "The hub's claim") is no ask: nothing is in the channel.
  if (s.refused !== undefined) return null;
  // A claim (`pending`): the hub's ask writes it before it posts, so a note that cannot be written after the post cannot repeat the
  // ask every poll. It holds no thread yet. It holds the ask back for an hour, then one more ask follows (`askHold`), and a note with
  // the thread replaces it. `again` marks the claim of that second ask.
  const pending = s.pending === true;
  if (!pending) {
    if (typeof s.channel !== 'string' || !SLACK_CHANNEL_ID.test(s.channel)) return null;
    if (typeof s.ts !== 'string' || !SLACK_TS.test(s.ts)) return null;
  }
  // The logins the ask tagged (checked by `readNote`), never their Slack ids. A note written before the reminder was dropped
  // also has `remindedAt`. Nothing reads it, so it is neither checked nor kept: the note still reads,
  // and the ask is still never sent twice.
  if (pending) return { v: 1, pending: true, ...(s.again === true ? { again: true } : {}), asked: s.asked, sentAt: s.sentAt, tagged: [...s.tagged] };
  return {
    v: 1, channel: s.channel, asked: s.asked, ts: s.ts, sentAt: s.sentAt, tagged: [...s.tagged],
  };
}

// A claim Slack refused: the hub's ask edits its claim into this rather than delete it, so a Slack that refuses for a day leaves one
// comment on the PR, which the next ask edits back into its claim. It holds nothing back: `parseState` reads no ask in it.
// Returns `{ v, refused, asked, sentAt, tagged }`, or null.
function parseRefused(body) {
  const s = readNote(body);
  if (!s || s.refused !== true) return null;
  return {
    v: 1, refused: true, ...(s.again === true ? { again: true } : {}), asked: s.asked, sentAt: s.sentAt, tagged: [...s.tagged],
  };
}

// How long a claim without a thread holds the PR back. A claim older than this is a run that was killed, or a post whose answer was
// lost: nothing says whether Slack has the message, and a missing ask stops a release where a second one is a nuisance, so the PR is asked
// once more (`again`). A second claim that also ends with no thread stays held, and the poll warns.
const CLAIM_HOLDS_MS = 60 * 60 * 1000;

/**
 * Whether the notes of the hub App on a release PR hold the ask back, at `now` (ms). `notes` is `[{ id, state }]` (`parseState`'s
 * reading of each note, as `readNotes` and the poll gather them; a refused claim is no note). A PR gets at most two asks, and never none
 * without a warning:
 *   - a note with a thread: asked, held for good;
 *   - a claim no more than an hour old: being asked, held;
 *   - a claim over an hour old with no thread and no `again`: not held, and `again` is its note, which the second ask writes over;
 *   - a claim over an hour old marked `again`: the second ask also ended with no thread, so it stays held (`kind: 'stuck'`) and
 *     the poll warns (`stuckMessage`).
 * @returns {{ held: boolean, kind?: 'asked'|'claim'|'stuck', note?: object, again?: object }}
 */
function askHold(notes, now) {
  const list = notes || [];
  const asked = list.find((n) => !n.state.pending);
  if (asked) return { held: true, kind: 'asked', note: asked };
  if (!list.length) return { held: false };
  const newest = [...list].sort((a, b) => Date.parse(a.state.sentAt) - Date.parse(b.state.sentAt)).pop();
  const fresh = list.find((n) => !(now - Date.parse(n.state.sentAt) > CLAIM_HOLDS_MS));
  if (fresh) return { held: true, kind: 'claim', note: fresh };
  const stuck = list.find((n) => n.state.again);
  if (stuck) return { held: true, kind: 'stuck', note: stuck };
  return { held: false, again: newest };
}

// What the poll says of a PR held by a second claim with no thread: which PR, what happened, and what a person does.
function stuckMessage(repo, prNumber, state) {
  return `${repo}#${prNumber} may have no ask: two asks were started (the second at ${state.sentAt}) and neither has a Slack thread in its note, so no poll asks again. `
    + `Look in ${state.asked} for the message; if it is not there, delete the note "Asking the approvers in Slack" on the PR and the next poll asks again`;
}

// The comment: a line for people, then the state where only a machine reads it (the channel, the
// thread, the times and the logins tagged: no Slack user id goes into a comment). `>` is escaped so
// nothing in the state can close the comment early. A claim (`pending`) says the ask is being posted, a refused one that it was not.
function stateComment(state) {
  const seen = state.refused ? `Not asked yet: Slack did not take the ask to the approvers at ${state.sentAt}, so a later poll asks again.`
    : state.pending ? `Asking the approvers in Slack${state.again ? ' again' : ''}, started at ${state.sentAt}.` : `Asked the approvers in Slack at ${state.sentAt}.`;
  const json = JSON.stringify({ v: 1, ...state }).replace(/>/g, '\\u003e');
  return `${seen}\n\n<!-- ${STATE_MARKER} ${json} -->\n`;
}

module.exports = {
  LOGIN, MAX_TAGGED, CHANNEL, madeByApp, slackText, drovesEvery, askText, askPost, parseState, parseRefused, stateComment, askHold, stuckMessage, CLAIM_HOLDS_MS,
};
