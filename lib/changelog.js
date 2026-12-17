'use strict';

// The CHANGELOG section, the release notes file and the release PR's body for one version.
// Pure: no network and no files. A PR's `Changelog:` line goes in as the facts hold it: this
// module joins lines, it never rewrites one.

const {
  KINDS, GROUPS, BEFORE_YOU_UPGRADE, INFRASTRUCTURE, CHANGES_TABLE_HEADER, lintPrep, checkFacts, productOf,
} = require('./lint-prep');
const { Refusal } = require('./release-git');
const { clean } = require('./clean');
const light = require('./light');
const { deployRows, checkFirstRows } = require('./deploy-rows');
const { formatOf, headlineOf, ifWrongClause, checkFirstOf } = require('./prep-format');

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The release PR's page: the part a person reads to approve, then two folds. `shipyard cut` writes the top from
// the facts and the prep file, and `shipyard record` writes it again with what it found (the checks, the reviews).
const TOP_START = '<!-- shipyard:top:start -->';
const TOP_END = '<!-- shipyard:top:end -->';
// The audit record, in the second fold: the cut writes a placeholder, the record replaces it.
const RECORD_START = '<!-- shipyard:record:start -->';
const RECORD_END = '<!-- shipyard:record:end -->';
// What gets published, in the first fold: the cut writes it, and the record writes it again from the head.
const PUBLISHED_START = '<!-- shipyard:published:start -->';
const PUBLISHED_END = '<!-- shipyard:published:end -->';
// What happens on merge, after what gets published in the same fold: the cut writes it, and the record writes its Announce line again.
const MERGE_START = '<!-- shipyard:merge:start -->';
const MERGE_END = '<!-- shipyard:merge:end -->';
// A re-ship's line on what the fix changes: the cut writes the fixes it picked (or a placeholder), the record the fix PRs.
const RESHIP_FIX_START = '<!-- shipyard:reship-fix:start -->';
const RESHIP_FIX_END = '<!-- shipyard:reship-fix:end -->';

// The two folds under the top, in order, never one inside another: the summary's bold part, then what it is for.
const FOLDS = [
  ['What gets published', 'when this merges'],
  ['Evidence', 'for auditors; you do not need to open this'],
];
// The page is read by people outside the org in a public repo, so it names the changelog page's site (`example.io`), never its
// repo (`owner/example.io`, which may be private), and links no page of a private repo.
const siteOf = (page) => String(page).split('/').pop();

// Text from the prep file or the facts, as one line, so it stays in its table cell or its sentence.
const oneLine = (text) => String(text).trim().replace(/\s+/g, ' ');

// A table cell: one line, with the bar that would end it written out.
const cell = (text) => oneLine(text).replace(/\|/g, '\\|');

// A phrase with the one full stop at its end left off, and a sentence that ends in one.
const phrase = (text) => oneLine(text).replace(/(?<!\.)\.$/, '');
const sentence = (text) => {
  const t = oneLine(text);
  return /[.!?)]$/.test(t) ? t : `${t}.`;
};
const cap = (text) => String(text).replace(/^./, (c) => c.toUpperCase());

const andList = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function checkVersion(version) {
  if (!VERSION.test(version)) throw new Refusal(`the version must be X.Y.Z, not ${JSON.stringify(String(version))}`);
}

// The facts and the prep file must pass the same checks `lint-prep` makes before anything is
// built from them, whatever the prep's format: every renderer reads format 3 and format 4 (`formatOf`). Returns nothing; throws
// a Refusal naming each problem.
function assertPrepPasses(facts, prep, { names = true } = {}) {
  checkFacts(facts);
  const problems = lintPrep(prep, facts, { names });
  if (problems.length) {
    throw new Refusal(`the prep file is refused by lint-prep (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${problems.map((p) => `  ${p.at}: ${p.message} [${p.rule}]`).join('\n')}`);
  }
}

/**
 * One PR's item, as a CHANGELOG section lists it: its `Changelog:` line as it is, its link (`(#N)`), and its
 * `Update-Needs:` line under it where it has one. `pr` is `{ number, changelog, updateNeeds }`, as the facts
 * hold a PR. The one place an item is written: the section and a prerelease's body (lib/prerelease.js) both use it.
 */
function changelogItem(pr) {
  const line = updateNeedsLine(pr);
  return `- ${pr.changelog.trim()} (#${pr.number})${line ? `\n${line}` : ''}`;
}

// A PR's `Update-Needs:` line as the sub-bullet under an item, word for word, or null when the PR has no usable line
// (a non-empty string with no line break). The one place it is written: the CHANGELOG section and the notes both use it.
function updateNeedsLine(pr) {
  if (!pr || typeof pr.updateNeeds !== 'string' || !pr.updateNeeds.trim() || /[\r\n]/.test(pr.updateNeeds)) return null;
  return `  - Update needs: ${pr.updateNeeds.trim()}`;
}

// The display rule of the notes and the CHANGELOG section: labels show unless every item has the same kind and that kind
// is none of Before you upgrade, Security and Infrastructure, which always show theirs (a reader must see that an
// Infrastructure item is a production change, not a feature). `kinds` is each item's kind, in any order.
const ALWAYS_LABELLED = new Set([BEFORE_YOU_UPGRADE, 'Security', INFRASTRUCTURE]);
function labelsShown(kinds) {
  const distinct = new Set(kinds);
  return !(distinct.size === 1 && !ALWAYS_LABELLED.has([...distinct][0]));
}

// Items under their labels: `byKind` maps a label to its item lines, already in order. The labels go in KINDS order, an
// empty one left out, each as `<marks> <label>`; or, when the rule shows none, the lines alone. Null when there are none.
function labelled(byKind, marks) {
  const kinds = KINDS.filter((k) => (byKind.get(k) || []).length);
  if (!kinds.length) return null;
  if (!labelsShown(kinds)) return byKind.get(kinds[0]).join('\n');
  return kinds.map((k) => `${marks} ${k}\n\n${byKind.get(k).join('\n')}`).join('\n\n');
}

/**
 * The section for `version`: each label of the prep file's groups in turn (the notes' order and display rule, at
 * `###`), each PR in it by number, each with its own line. A PR that ships nothing, and every PR grouped Internal, is
 * left out.
 *
 * @returns {{ text: string, included: number[], left: number[] }}
 */
function buildSection({ facts, prep, version, date }) {
  checkVersion(version);
  if (!DATE.test(date || '')) throw new Refusal(`the date must be YYYY-MM-DD, not ${JSON.stringify(String(date))}`);
  assertPrepPasses(facts, prep);

  const byNumber = new Map(facts.prs.map((p) => [p.number, p]));
  const included = [];
  const left = [];
  const byKind = new Map();
  for (const group of GROUPS) {
    const numbers = [...((prep.groups && prep.groups[group]) || [])].sort((a, b) => a - b);
    const items = [];
    for (const n of numbers) {
      const pr = byNumber.get(n);
      if (group === 'Internal' || pr.shipsNothing === true) {
        left.push(n);
        continue;
      }
      // lintPrep, through assertPrepPasses, has refused a PR that ships with no valid line.
      items.push(changelogItem(pr));
      included.push(n);
    }
    byKind.set(group, items);
  }
  // With no item, the section still says what the release is: Internal PRs that ship change code no user sees,
  // which is not the same as a release that ships nothing. One sentence for both the CHANGELOG and the GitHub Release.
  const shipsCode = left.some((n) => byNumber.get(n).shipsNothing !== true);
  const empty = shipsCode ? 'This release changes only internal code, with nothing a user sees.' : 'Nothing in this release changes what ships.';
  const body = labelled(byKind, '###') || empty;
  return { text: `## [${version}] - ${date}\n\n${body}\n`, included, left };
}

const headingFor = (version) => new RegExp(`^## \\[?v?${version.replace(/\./g, '\\.')}\\]?(?:\\s|$)`, 'm');

// The CHANGELOG section for a version: its `## [x.y.z]` heading and everything under it up to the
// next `## ` heading. Null when the file has no such section.
function changelogSection(text, version) {
  const file = String(text || '').replace(/\r\n?/g, '\n');
  const start = headingFor(version).exec(file);
  if (!start) return null;
  const from = file.slice(start.index);
  const afterHeading = from.indexOf('\n') + 1;
  const next = afterHeading > 0 ? /^## /m.exec(from.slice(afterHeading)) : null;
  const section = next ? from.slice(0, afterHeading + next.index) : from;
  return `${section.trim()}\n`;
}

// The file with the section for `version` (its heading and everything under it up to the next `## ` heading) replaced by
// `section`, and nothing else changed: a prepared-again cut (lib/prepare-again-cut.js) writes this version's section again.
// A file with no section for the version is refused.
function replaceSection(existing, section, version) {
  checkVersion(version);
  const file = String(existing || '').replace(/\r\n?/g, '\n');
  const start = headingFor(version).exec(file);
  if (!start) throw new Refusal(`CHANGELOG.md has no section for ${version}`);
  const from = file.slice(start.index);
  const afterHeading = from.indexOf('\n') + 1;
  const next = afterHeading > 0 ? /^## /m.exec(from.slice(afterHeading)) : null;
  const text = `${String(section).trim()}\n`;
  if (!next) return `${file.slice(0, start.index)}${text}`;
  return `${file.slice(0, start.index)}${text}\n${from.slice(afterHeading + next.index)}`;
}

// Puts a section above the newest one already in the file. A file with this version's heading
// already in it is refused: a release is cut once, and a second run must not bury the first.
function insertSection(existing, section, version) {
  checkVersion(version);
  const file = String(existing || '').replace(/\r\n?/g, '\n');
  if (!file.trim()) return `# Changelog\n\n${section}`;
  if (headingFor(version).test(file)) throw new Refusal(`CHANGELOG.md already has a section for ${version}`);
  const m = /^## /m.exec(file);
  if (!m) return `${file.replace(/\s+$/, '')}\n\n${section}`;
  return `${file.slice(0, m.index)}${section}\n${file.slice(m.index)}`;
}

// One item of the published notes: `- **<name>:** <text>` when it has a name, else `- <text>`.
const renderNotesItem = (i) => `- ${typeof i.name === 'string' && i.name.trim() ? `**${i.name.trim()}:** ` : ''}${i.text.trim()}`;

// The links to the PRs an item covers, as a public repo's notes end the item with them: `([#1](<url>), [#2](<url>))`, in
// `covers` order, each PR once. Only a PR the facts hold is linked, and only when the facts say the repo is public
// (`repo.private` is exactly false): a private repo's notes, and a call with no facts, link nothing. The #releases post
// takes this suffix off before it reads an item (`withoutPrLinks`), so the line reads the same with or without it.
function prLinks(i, facts, byNumber) {
  if (!byNumber || !facts.repo || facts.repo.private !== false || typeof facts.repo.name !== 'string' || !Array.isArray(i.covers)) return '';
  const numbers = [...new Set(i.covers)].filter((n) => Number.isInteger(n) && byNumber.has(n));
  if (!numbers.length) return '';
  return ` (${numbers.map((n) => `[#${n}](https://github.com/${facts.repo.name}/pull/${n})`).join(', ')})`;
}

// The text of a notes item with the PR links `prLinks` ended it with taken off: only a trailing group of GitHub PR links
// in that exact shape, so any other link or parenthesis in the item stays.
const PR_LINKS_SUFFIX = / \(\[#\d+\]\(https:\/\/github\.com\/[^\s/()]+\/[^\s/()]+\/pull\/\d+\)(?:, \[#\d+\]\(https:\/\/github\.com\/[^\s/()]+\/[^\s/()]+\/pull\/\d+\))*\)\s*$/;
const withoutPrLinks = (text) => String(text).replace(PR_LINKS_SUFFIX, '');

// An item as the notes show it. A public repo's item ends with the links to the PRs it covers (`prLinks`). With the
// facts, a `Before you upgrade` item is followed by each PR it covers whose
// facts hold an `Update-Needs:` line, in `covers` order, as the CHANGELOG writes it (`  - Update needs: <line>`).
// The indented line is never an item to the #releases post (lib/announce.js) or to `hasNoteItems`. Without facts, or
// for any other kind, the item is its own line alone.
function renderNotesItemWith(i, byNumber, facts = null) {
  const lines = [`${renderNotesItem(i)}${prLinks(i, facts || {}, byNumber)}`];
  if (byNumber && i.kind === BEFORE_YOU_UPGRADE && Array.isArray(i.covers)) {
    for (const n of i.covers) {
      const line = updateNeedsLine(byNumber.get(n));
      if (line) lines.push(line);
    }
  }
  return lines.join('\n');
}

// The published notes, from `prep.notes`: title, summary, then the items under their `## ` labels or as bullets alone
// (the display rule), then the reference block after a `---` line, each list under its `### ` title. `facts` is
// optional: with it, a public repo's item ends with links to the PRs it covers, and each `Before you upgrade` item carries its covered PRs' own `Update-Needs:` lines (above);
// without it the text is the notes alone.
//
// `title` is the `# ` line's text: the notes' own `title` unless the caller gives one (`renderPrepNotes` does for a format-4 prep,
// which has no `notes.title`). A format-4 prep's `notes` holds no `items`: its items are its `changes` (`renderPrepNotes` passes
// them), each written as the approver's table writes it (`changeText`, with `product` the repo's product name), so the notes
// carry the words of the one list and keep no copy of them. Without `changes` the items are `notes.items`, as ever.
function renderReleaseNotes(notes, facts = null, { title = notes.title, changes = null, product = '' } = {}) {
  const parts = [`# ${title.trim()}`, notes.summary.trim()];
  const byNumber = facts && Array.isArray(facts.prs) ? new Map(facts.prs.map((p) => [p.number, p])) : null;
  const listed = Array.isArray(changes)
    ? changes.map((c) => ({ kind: c.kind, name: c.name, text: changeText(c, product), covers: c.covers }))
    : (Array.isArray(notes.items) ? notes.items : []);
  const byKind = new Map(KINDS.map((k) => [k, listed.filter((i) => i.kind === k).map((i) => renderNotesItemWith(i, byNumber, facts))]));
  const items = labelled(byKind, '##');
  if (items) parts.push(items);
  const reference = Array.isArray(notes.reference) ? notes.reference : [];
  if (reference.length) {
    parts.push('---');
    for (const r of reference) parts.push(`### ${r.title.trim()}\n\n${r.entries.map((e) => `- ${oneLine(e)}`).join('\n')}`);
  }
  return `${parts.join('\n\n')}\n`;
}

// The `# ` line of a release's notes, which the changelog page takes as its title and the #releases post as its first line. A
// format-3 prep writes it in `notes.title`; a format-4 prep has one headline, so the line is made from it, in the same shape:
// `<Product> v<version> - <headline>`. The shape is kept because `shipyard release-check` reads the version out of this line,
// and the page's title and the post show the line whole, so the headline is in both in its own words.
function notesTitleOf(prep, facts, tag) {
  if (formatOf(prep) !== 4) return prep.notes.title;
  return `${productOf(facts)} v${versionOf(tag, facts.tagPrefix)} - ${headlineOf(prep)}`;
}

// The release notes a cut stores for a prep of either format: `renderReleaseNotes` with the title `notesTitleOf` gives and, for
// a format-4 prep, its `changes` as the items. For a format-3 prep it is exactly `renderReleaseNotes(prep.notes, facts)`.
function renderPrepNotes(prep, facts, tag) {
  const title = notesTitleOf(prep, facts, tag);
  if (formatOf(prep) !== 4) return renderReleaseNotes(prep.notes, facts, { title });
  return renderReleaseNotes(prep.notes, facts, { title, changes: Array.isArray(prep.changes) ? prep.changes : [], product: productOf(facts) });
}

// The release notes file, quoted as it is: every line behind `> `.
const quote = (text) => text.replace(/\s+$/, '').split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');

// Stored notes text has an item when a `- ` line comes before any line that is exactly `---`, the reference block's rule:
// bullets alone, under a label, or under a heading of the notes written before format 3 (`## Fixes`) all count, and
// the reference lists never do.
function hasNoteItems(text) {
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trimEnd() === '---') return false;
    if (/^- \S/.test(line)) return true;
  }
  return false;
}

// The release notes have something to publish when they hold an item (as the release check reads them).
const hasNotes = hasNoteItems;

// The release notes as the changelog page and the GitHub Release show them: `title` is the `# ` line's text (the page's
// front matter title, null when there is none) and `body` is everything under it, the reference block included. Null when
// the notes hold no item. The one place the split is made, so the page and the Release are the same text.
function splitNotes(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).replace(/\r\n?/g, '\n');
  if (!hasNoteItems(text)) return null;
  const m = /^# (.+)$/m.exec(text);
  const body = m ? text.replace(/^# .+\n+/m, '') : text;
  return { title: m ? m[1] : null, body: body.replace(/^\n+/, '') };
}

// The GitHub Release's text: a full release's approved release notes as the changelog page shows them (the page's body,
// with no front matter), else, for a release with no notes, its CHANGELOG section. `releaseNotes` is the notes file's text,
// `section` the CHANGELOG section. Null when neither is there.
function releaseText({ releaseNotes, section }) {
  const notes = splitNotes(releaseNotes);
  if (notes) return notes.body;
  return typeof section === 'string' && section.trim() ? section : null;
}
// A tag without its prefix: `v0.5.1` is 0.5.1.
const versionOf = (tag, prefix) => (prefix && String(tag).startsWith(prefix) ? String(tag).slice(prefix.length) : String(tag));

// A fold: a summary line a reader opens, and what is under it.
const fold = ([bold, rest], inner) => `<details>\n<summary><b>${bold}</b> · ${rest}</summary>\n\n${inner}\n\n</details>`;

// The decision table before anything is checked, as the cut writes it: its header row, then each row.
const NOT_CHECKED = {
  header: '⏳ Not yet: checks still running',
  rows: [['Checks', '⏳ Not checked yet'], ['Approved by', '⏳ No one yet'], ['Still needed', '⏳ The checks finish. Then 1 approval']],
};

// The decision table, straight under the heading: the decision, then Checks, Production setup (when the repo turns
// the production plan on), During the deploy and A person's step (when the report sets them), Check first (when a format-4
// prep sets one), Approved by and Still needed.
// The icons are this table's alone.
function decisionTable(decision) {
  return [`| Ready to approve? | ${cell(decision.header)} |`, '|:--|:--|', ...decision.rows.map(([k, v]) => `| ${k} | ${cell(v)} |`)].join('\n');
}

// The kind of a change, the label of the groups of the PRs it covers: the first label in KINDS order wins, and a change
// that covers none of them is an improvement.
function kindOf(change, groups) {
  for (const k of KINDS) {
    if ((groups[k] || []).some((n) => change.covers.includes(n))) return k;
  }
  return 'Improvements';
}

// Names for a line, three at most: "a · b · c and 2 more".
const dotted = (items, max, more = (n) => `and ${n} more`) => (items.length > max ? `${items.slice(0, max).join(' · ')} ${more(items.length - max)}` : items.join(' · '));

// Whom the release is for, as the page's What changes heading names them: `audience` in the repo's `.github/shipyard.yml`, as the facts carry it.
const audienceOf = (facts) => (typeof facts.audience === 'string' && facts.audience.trim() ? oneLine(facts.audience) : 'users');

// A format-4 change's text as the approver's table shows it: the notes' own text, and for an Infrastructure change what
// customers would notice if it went wrong, as `ifWrong` says it after "If it went wrong,". `product` is the repo's product name.
const changeText = (c, product) => `${sentence(c.text)}${c.ifWrong ? ` If it went wrong, ${sentence(ifWrongClause(c.ifWrong, product))}` : ''}`;

// What changes. Some change a user sees: a table, a row each, then one line for the changes no user sees. None: the
// internal changes as bullets, a security fix first. A format-3 prep's table is its `report.changes`, Before | Now, five
// rows at most, with the rest counted as "Also N more changes". A format-4 prep's is its `changes`: Kind, Name, Before, Now and
// the change's text, one row for every change. Nothing is capped or counted away, so the approver sees all of them. The rows
// are not trimmed either: a Before and a Now cell are the 15 words the lint allows, and the text is the notes' own text.
function whatChanges(prep, facts) {
  const { report } = prep;
  const groups = prep.groups || {};
  const audience = audienceOf(facts);
  const internal = report.internal || [];
  const security = new Set(groups.Security || []);
  const isSecurity = (x) => x.covers.some((n) => security.has(n));
  const four = formatOf(prep) === 4;
  const listed = four ? (prep.changes || []) : report.changes;
  if (listed.length) {
    const after = [];
    let table;
    if (four) {
      const rows = listed.map((c) => `| **${c.kind}** | ${cell(phrase(c.name || ''))} | ${cell(phrase(c.before))} | ${cell(phrase(c.after))} | ${cell(changeText(c, productOf(facts)))} |`);
      table = [`| ${CHANGES_TABLE_HEADER.join(' | ')} |`, '|:--|:--|:--|:--|:--|', ...rows];
    } else {
      const rows = report.changes.map((c) => `| **${kindOf(c, groups)}** | ${cell(phrase(c.before))} | ${cell(phrase(c.after))} |`);
      table = ['| | Before | Now |', '|:--|:--|:--|', ...rows];
      const covered = new Set(report.changes.flatMap((c) => c.covers));
      const left = GROUPS.filter((g) => g !== 'Internal').flatMap((g) => groups[g] || []).filter((n) => !covered.has(n) && !internal.some((x) => x.covers.includes(n)));
      if (left.length) after.push(`Also ${left.length} more change${left.length === 1 ? '' : 's'}, in Evidence`);
    }
    if (internal.length) after.push(`Also ${internal.length} internal change${internal.length === 1 ? '' : 's'}: ${dotted(internal.map((x) => phrase(x.text)), 3)}`);
    return [`### What changes for ${audience}`, table.join('\n'), ...after].join('\n\n');
  }
  const heading = `### What changes: nothing ${audience} see`;
  if (!internal.length) return `${heading}\n\nNo changes.`;
  const ordered = [...internal.filter(isSecurity), ...internal.filter((x) => !isSecurity(x))];
  const bullets = ordered.slice(0, 5).map((x) => `- ${isSecurity(x) ? '**Security:** ' : ''}${phrase(x.text)}`);
  if (ordered.length > 5) bullets.push(`- and ${ordered.length - 5} more, in Evidence`);
  return `${heading}\n\n${internal.length} internal change${internal.length === 1 ? '' : 's'}:\n\n${bullets.join('\n')}`;
}

// The version to go back to, and the row that says why when it is not the newest tag. A repo goes back to the previous release,
// the newest tag, except an npm package whose users install from npm: the facts' `npm` (lib/facts.js) says whether that version is
// on npm, and when it is not the page names the registry's `latest` instead. A registry read that failed leaves the tag and says so.
function goBackTo(facts) {
  const tagged = versionOf(facts.range.from, facts.tagPrefix);
  const npm = facts.npm && typeof facts.npm === 'object' ? facts.npm : null;
  if (!npm || facts.firstRelease) return { version: tagged, why: null };
  if (typeof npm.unread === 'string') return { version: tagged, why: ['npm\'s registry was not read', 'The version below is the last release: check that npm lists it'] };
  if (npm.previousOnNpm !== false || typeof npm.latest !== 'string') return { version: tagged, why: null };
  return { version: npm.latest, why: [`the last release, ${tagged}, is not on npm`, `Going back is to ${npm.latest}, the latest version npm holds`] };
}

// Could it break anything, and how to go back: the answer, one line of why, then If | Then with the undo last.
function couldItBreak({ facts, report }) {
  const first = facts.firstRelease || null;
  const rows = (report.risks || []).map((r) => `| ${cell(phrase(r.if))}${r.untested ? ` (untested: ${cell(phrase(r.untested))})` : ''} | ${cell(phrase(r.then))} |`);
  const goBack = goBackTo(facts);
  if (goBack.why) rows.push(`| ${cell(phrase(goBack.why[0]))} | ${cell(phrase(goBack.why[1]))} |`);
  const back = first ? `There is no earlier version: ${phrase(report.undo.how)}` : `Go back to ${goBack.version}: ${phrase(report.undo.how)}`;
  rows.push(`| we need to undo the release | ${cell(back)}. ${cell(cap(phrase(report.undo.howLong)))} |`);
  return [`### Could it break anything? ${phrase(report.safety.answer)}`, sentence(report.safety.why), ['| If | Then |', '|:--|:--|', ...rows].join('\n')].join('\n\n');
}

/**
 * The top of the page, and nothing else: the heading, the decision table, what changes, and could it break anything
 * with how to go back. Each fact is said once; the folds below prove it.
 *
 * `status` is what `shipyard record` found, null before it runs (the cut): `{ decision: { header, rows } }`.
 * `lint` renders the cut's form with every row the record can add, for lint-prep's count of lines.
 */
function renderTop({
  facts, prep, tag, status = null, lint = false, names = null,
}) {
  if (light.isLight(facts)) return renderLightTop({ facts, tag, status });
  const { report } = prep;
  const first = facts.firstRelease || null;
  const urgent = report.urgent === true ? ' (urgent fix)' : '';
  const headline = formatOf(prep) === 4 ? headlineOf(prep) : phrase(report.headline);
  const heading = `## ${productOf(facts)} ${versionOf(tag, facts.tagPrefix)}${first ? ' (first release)' : ''}${urgent}: ${headline}`;
  let decision = status && status.decision ? status.decision : null;
  if (!decision) {
    // Before the record: the cut's rows, with the rows the prep file asks for. The lint counts every row the record can add.
    const [checks, ...rest] = NOT_CHECKED.rows;
    decision = {
      header: NOT_CHECKED.header,
      rows: [
        checks,
        ...(lint ? [['Production setup', '✅ No change']] : []),
        ...deployRows({ report, names, lint }),
        ...checkFirstRows(checkFirstOf(prep)),
        ...rest,
      ],
    };
  }
  return [heading, decisionTable(decision), whatChanges(prep, facts), couldItBreak({ facts, report })].join('\n\n');
}

// What happens on merge, after the published texts in the first fold: a flow in a code block, and no link to a tagging doc.
// `base` is the branch the PR merges into and `workBranch` the one the cut started from (null when not recorded). A re-ship
// (`reship`, lib/reship.js) is tagged at its own merge commit and comments on the release PR it finishes too, and always
// has the ship job: it exists for a release whose ship job broke.
// `announce` is null when the repo does not call Shipyard's announce.yml (no Announce line), else `{ notes, page }`: whether the release
// has release notes, and the site repo its changelog page goes to (null for a product with no page). A release with notes gets the #releases line either way.
// `shipSignal` is the repo's tag signal (lib/tag-signal.js): the ship job, `/shipped`, both, or the merge alone; null when
// the cut could not read it, and the flow then says so and names no steps. Left out, it is the ship job.
function whenThisMerges({
  tag, base, workBranch, reship = null, announce = null, shipSignal = 'ship-job',
}) {
  const signal = reship ? 'ship-job' : shipSignal;
  const merge = `merge into ${oneLine(base)}`;
  const shipped = `  -> "Shipped" comment on this PR${reship ? ` and on #${reship.releasePr}` : ''}`;
  const back = workBranch ? `  -> merge back into ${clean(workBranch, 80)}` : '  -> no merge back: this cut recorded no work branch, so merge it back by hand';
  const shipLines = {
    'ship-job': [
      `  -> the repo's ship job: deploys, then tags ${tag}${reship ? " at this PR's merge commit" : ''} and makes the GitHub Release`,
      '     (if the ship job fails, there is no tag)',
    ],
    both: [
      `  -> the repo's ship job: deploys, then tags ${tag} and makes the GitHub Release`,
      '     (if the ship job fails, there is no tag; a person with write access can comment /shipped on this PR to tag a release that is live but whose ship job cannot pass)',
    ],
    shipped: [
      '  -> nothing runs by itself: the release manager does the steps after the merge',
      `  -> a person with write access comments /shipped on this PR once they are done: ${tag} is tagged and the GitHub Release made`,
      '     (until then there is no tag)',
    ],
    merge: [`  -> ${tag} is tagged on the merge, and the GitHub Release made (a library: the tag is the publish)`],
  }[signal];
  // A repo whose signal could not be read gets no steps: any would be another repo's flow.
  const flow = shipLines
    ? [merge, ...shipLines, shipped, ...announceLines(announce), back]
    : [merge, "  -> this cut could not read how the repo's workflows tag a release, so this page does not say what the merge sets off"];
  return `#### When this merges\n\n\`\`\`\n${flow.join('\n')}\n\`\`\``;
}

// The Announce step of the flow: its "Live in" comments always, then what a release with notes publishes: the #releases line, and
// the changelog page too for a product with one. A release with no notes gets neither.
function announceLines(announce) {
  if (!announce) return [];
  const { page } = announce;
  let notes;
  if (page) notes = announce.notes ? `     (and the ${siteOf(page)} changelog page and a #releases line: this release has release notes)` : '     (neither a changelog page nor a #releases line: this release has no release notes)';
  else notes = announce.notes ? '     (and a #releases line: this release has release notes)' : '     (no #releases line: this release has no release notes)';
  return ['  -> Announce: "Live in" comment on each issue this closes', notes];
}

// The flow the cut wrote, with its Announce step written again for what the record found at the head: the lines between
// the "Shipped" comment and the merge back are replaced and nothing else moves, so a re-ship keeps its own wording.
// A block with no such lines (one a person edited) is returned as it is.
function withAnnounce(block, announce) {
  const lines = block.split('\n');
  const shipped = lines.findIndex((l) => l.startsWith('  -> "Shipped" comment'));
  const back = lines.findIndex((l, i) => i > shipped && /^  -> (?:no )?merge back/.test(l));
  if (shipped === -1 || back === -1) return block;
  return [...lines.slice(0, shipped + 1), ...announceLines(announce), ...lines.slice(back)].join('\n');
}

// What the release publishes, first in the first fold: where each text goes, then each text, word for word.
// `releaseBody` is the CHANGELOG section (as lib/tag.js `releaseTexts` reads it); `releaseNotes` is the release notes the cut
// rendered (the release PR's data block). A release with notes publishes them, as the changelog page shows them, as its GitHub
// Release too (`releaseText`); one with none publishes the CHANGELOG section as its Release and has no page or post.
// The table has one row for each place the release publishes to, and none for a place it does not: the GitHub Release always;
// the changelog page when `page` is set (the site repo of a product's page, lib/announce-called.js, a plain owner/name) and there are notes;
// the #releases post when `announces` (the repo's announcement runs) and there are notes, a product with a page included.
function published({
  tag, releaseBody, releaseNotes, page = null, announces = false,
}) {
  const notes = hasNotes(releaseNotes);
  const rows = [`| GitHub Release \`${tag}\` | ${notes ? 'The release notes below, word for word, without their title line' : 'The text below, word for word'} |`];
  if (notes && page) rows.push(`| The ${siteOf(page)} changelog page | The release notes below, word for word |`);
  if (notes && announces) rows.push('| The #releases post | Every item of the release notes below, whole, under the same labels, each Before you upgrade item as an Action needed block, then a link to the GitHub Release |');
  const table = ['| Where | What |', '|:--|:--|', ...rows].join('\n');
  return [table, ...(notes ? ['Release notes:', quote(releaseNotes)] : [`GitHub Release \`${tag}\`:`, quote(releaseBody)])].join('\n\n');
}

/**
 * The release PR's body, as `shipyard cut` writes it: the top, then two folds, never one inside another: what gets
 * published with what happens on merge after it, and the evidence (which `shipyard record` fills in). The notes for the
 * release manager are a comment the record posts, never part of the body.
 *
 * `releaseBody` is the CHANGELOG section, and `releaseNotes` the release notes
 * the cut rendered (`renderReleaseNotes`): the notes, when there are any, else the section, are quoted word for word as the GitHub Release's text (`published`). `announces` is whether the repo calls Shipyard's
 * announce.yml (lib/announce-called.js), which adds the Announce step to what happens on merge, `announcePage` the site repo its
 * changelog page goes to (null for a product with none), and `shipSignal` the repo's tag
 * signal (lib/tag-signal.js), which says what the merge sets off. `names` maps a lowercase
 * login to a profile name, for the person steps of the report (lib/deploy-rows.js).
 */
function renderPrBody({
  tag, facts, prep, releaseBody, releaseNotes, base = 'main', workBranch = null, reship = null, announces = false, announcePage = null, shipSignal = 'ship-job', names = null,
}) {
  if (typeof releaseBody !== 'string' || !releaseBody.trim()) throw new Refusal('the release PR needs the CHANGELOG section, the Release text when there are no release notes, to show it');
  const evidence = `${RECORD_START}\nWho reviewed each change, the checks and the files are written here once the tests have finished.\n${RECORD_END}`;
  const merge = whenThisMerges({
    tag, base, workBranch, reship, announce: announces ? { notes: hasNotes(releaseNotes), page: announcePage } : null, shipSignal,
  });
  const parts = [
    `<!-- shipyard:release-pr ${tag} -->`,
    ...(reship ? [renderReshipPart({ tag, facts, reship })] : []),
    `${TOP_START}\n${renderTop({ facts, prep, tag, names })}\n${TOP_END}`,
    fold(FOLDS[0], `${PUBLISHED_START}\n${published({ tag, releaseBody, releaseNotes, page: announcePage, announces })}\n${PUBLISHED_END}\n\n${MERGE_START}\n${merge}\n${MERGE_END}`),
    fold(FOLDS[1], evidence),
  ];
  const body = `${parts.join('\n\n')}\n`;
  // Text from the prep file must not hold a marker the record finds its places by.
  for (const marker of [TOP_START, TOP_END, PUBLISHED_START, PUBLISHED_END, MERGE_START, MERGE_END, RECORD_START, RECORD_END, ...(reship ? [RESHIP_FIX_START, RESHIP_FIX_END] : [])]) {
    if (body.split(marker).length - 1 !== 1) throw new Refusal(`the report or the release notes hold ${marker}, which the release PR's body uses as a marker: reword the text`);
  }
  return body;
}

/**
 * The top of a light release's page (lib/light.js): the heading with the number of changes, the decision table, what
 * changes as the merged PRs' titles, and the fixed could-it-break line. No Before | Now table: a light release has no
 * prep file to write one from.
 */
function renderLightTop({ facts, tag, status = null }) {
  const decision = status && status.decision ? status.decision : NOT_CHECKED;
  return [
    light.heading({ facts, tag, productOf, versionOf }), decisionTable(decision), light.whatChanges(facts), light.couldItBreak(facts),
  ].join('\n\n');
}

// What happens on merge for a light release: the deployment (where the repo has one) is the ship signal, and the #releases
// line is left out, since a light release has no release notes.
function lightWhenThisMerges({ tag, base, workBranch, announces }) {
  const flow = [
    `merge into ${oneLine(base)}`,
    `  -> the production deployment of the merge commit reports success, then ${tag} is tagged and the GitHub Release made`,
    '     (a repo with no deployments is tagged on the merge; a failed deployment makes no tag)',
    '  -> "Shipped" comment on this PR',
    ...(announces ? ['  -> Announce: "Live in" comment on each issue this closes', '     (no #releases line: a light release has no release notes)'] : []),
    workBranch ? `  -> merge back into ${clean(workBranch, 80)}` : '  -> no merge back: this cut recorded no work branch, so merge it back by hand',
  ];
  return `#### When this merges\n\n\`\`\`\n${flow.join('\n')}\n\`\`\``;
}

/**
 * The release PR's body for a light release, as `shipyard cut` writes it: the same page as the full release's, with the
 * merged PRs where the CHANGELOG section and the notes would be. The record fills the same places.
 */
function renderLightPrBody({
  tag, facts, base = 'main', workBranch = null, announces = false,
}) {
  const evidence = `${RECORD_START}\nWho reviewed each change, the checks and the files are written here once the tests have finished.\n${RECORD_END}`;
  const releaseText = `GitHub Release \`${tag}\`:\n\n${quote(light.lightReleaseBody(facts))}`;
  const table = ['| Where | What |', '|:--|:--|', `| GitHub Release \`${tag}\` | The list below, word for word |`].join('\n');
  const parts = [
    `<!-- shipyard:release-pr ${tag} -->`,
    `${TOP_START}\n${renderLightTop({ facts, tag })}\n${TOP_END}`,
    fold(FOLDS[0], `${PUBLISHED_START}\n${table}\n\n${releaseText}\n${PUBLISHED_END}\n\n${MERGE_START}\n${lightWhenThisMerges({ tag, base, workBranch, announces })}\n${MERGE_END}`),
    fold(FOLDS[1], evidence),
  ];
  return `${parts.join('\n\n')}\n`;
}

// The text above the first fold of a body: the part a lint and a test count and check for plain words.
function aboveFolds(body) {
  const text = String(body);
  const at = text.indexOf('<details>');
  return at === -1 ? text : text.slice(0, at);
}

// The ordinal of a try at a version: the first cut is the first try, so a re-ship is at least the second.
const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const tryName = (n) => `${ORDINALS[n] || `${n}th`} try`;
// What a re-ship's content is compared with: the first try, or, from the third, the try right before it (it may have carried fixes
// that the base now holds).
const sinceTry = (tries) => (tries === 2 ? 'the first try' : 'the try before it');
const asTries = (n) => (Number.isSafeInteger(n) && n >= 2 ? n : 2);

/**
 * A re-ship's part, first in its body: that this is a second try at a version that merged and did not ship,
 * which run failed and where, and what changed since the try before. `reship` is `{ releasePr, mergedAt, failedRun: { id, url, failedAt }, tries? }`
 * (`tries` is which try this is, 2 for the first re-ship); a fix that merges into the branch after the cut is not known then,
 * so `shipyard record` fills the line again.
 */
function renderReshipPart({ tag, facts, reship }) {
  const version = versionOf(tag, facts.tagPrefix);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(reship.mergedAt || ''));
  const run = reship.failedRun;
  const tries = asTries(reship.tries);
  return [
    `## Re-ship of ${version}`,
    `**This is a re-ship: the ${tryName(tries)} at ${version}.** ${version} merged${day ? ` on ${day[0]}` : ''} as #${reship.releasePr} but did not ship: its ship failed at ${clean(run.failedAt, 160)} ([run ${run.id}](${run.url})), so ${tag} was never made. This PR finishes ${version}: the same version, tagged at this PR's merge commit once the ship job passes. #${reship.releasePr}'s approval does not carry over, so this PR needs its own.`,
    `**What changed since ${sinceTry(tries)}:**\n${RESHIP_FIX_START}\n${reshipFixText(reship.fixes || [], tries)}\n${RESHIP_FIX_END}`,
  ].join('\n\n');
}

// Which try a re-ship's page says it is (2 for the first re-ship), read back from its first line, or 2 when it does not say.
function reshipTriesOf(body) {
  const m = /\*\*This is a re-ship: the (\S+) try at /.exec(String(body ?? ''));
  if (!m) return 2;
  const numbered = /^(\d+)th$/.exec(m[1]);
  return asTries(numbered ? Number(numbered[1]) : ORDINALS.indexOf(m[1]));
}

// The fix PRs a re-ship holds, one line each: `{ number, title, changelog, review? }`. A fix cherry-picked
// onto the branch by the cut, or merged into it since, is the same line; `review` says what its own PR's
// reviews are. With none, the content is the earlier try's: a fix outside this repo (the ship job, a workflow of Shipyard's)
// needs nothing on this branch. `tries` is which try the page is (2 for the first re-ship).
const RESHIP_NO_FIX_START = 'No fix is on this branch, so the content is the same as ';
function reshipFixText(fixes, tries = 2) {
  if (!fixes.length) return `${RESHIP_NO_FIX_START}${sinceTry(asTries(tries))}. A fix outside this repo (the ship job, a workflow Shipyard owns) needs nothing here. A fix that belongs here comes with the cut (\`fixes\`), as a PR into it, or as a commit a person cherry-picks onto it (a workflow fix), and the record names it here.`;
  return fixes.map((f) => `- #${f.number}: ${clean(f.title, 160)}${f.changelog ? ` (Changelog: ${clean(f.changelog, 200)})` : ' (no Changelog line: the fix ships nothing users see)'}${f.review ? `. Review: ${clean(f.review, 160)}.` : ''}`).join('\n');
}

/**
 * The fix PR numbers a re-ship's page lists, from its body: `[]` where the page says no fix is on the branch, the numbers
 * of the fixes it lists, or `null` when the page has no such block or it reads as neither (a body edited by hand).
 */
function reshipFixNumbers(body) {
  const text = String(body ?? '');
  const a = text.indexOf(RESHIP_FIX_START);
  const b = text.indexOf(RESHIP_FIX_END);
  if (a === -1 || b < a || a !== text.lastIndexOf(RESHIP_FIX_START) || b !== text.lastIndexOf(RESHIP_FIX_END)) return null;
  const block = text.slice(a + RESHIP_FIX_START.length, b).trim();
  if (block.startsWith(RESHIP_NO_FIX_START)) return [];
  const lines = block.split('\n');
  const numbers = lines.map((l) => /^- #([1-9][0-9]{0,9}): /.exec(l)).map((m) => (m ? Number(m[1]) : null));
  return numbers.length && numbers.every((n) => n !== null) ? numbers : null;
}

// The words of a text as a reader counts them: anything with a letter or a digit.
const wordCount = (text) => String(text).split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

module.exports = {
  splitNotes, releaseText, buildSection, changelogItem, updateNeedsLine, withoutPrLinks, insertSection, replaceSection, changelogSection, renderReleaseNotes, renderPrepNotes, notesTitleOf, renderPrBody, renderLightPrBody, renderLightTop, lightWhenThisMerges, renderTop, assertPrepPasses, checkVersion, headingFor, wordCount, aboveFolds,
  productOf, versionOf, audienceOf, whenThisMerges, withAnnounce, hasNotes, hasNoteItems, labelsShown, published, decisionTable, kindOf, TOP_START, TOP_END, PUBLISHED_START, PUBLISHED_END, MERGE_START, MERGE_END, RECORD_START, RECORD_END, RESHIP_FIX_START, RESHIP_FIX_END, reshipFixText, reshipFixNumbers, reshipTriesOf, tryName, sinceTry, FOLDS, NOT_CHECKED, oneLine, cell, phrase, sentence, cap, andList,
};
