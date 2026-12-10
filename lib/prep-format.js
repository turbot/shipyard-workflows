'use strict';

// Why this file exists: a release cut before prep format 3 (its release PR's body, or its `releases/<tag>/`
// folder) holds a format-2 prep, and the lint now refuses format 2. A reader turns that prep into format 3
// in memory, so such a release still records, asks, re-ships and tags with no step by hand (decision 11 of
// project 387). The stored text is never rewritten: the digest the cut commit pins stays the digest of what
// was stored. The upgrade can go when no open release PR and no re-ship can hold a format-2 prep. `formatOf` is the
// seam a renderer reads a prep's format through, format 3 or format 4 (epic 973).

const { isBeforeYouUpdate } = require('./lint-prep');

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// The label each format-2 group becomes. A name not here is kept as it is, for the lint to refuse.
const GROUP_LABEL = {
  Added: "What's new",
  Changed: 'Improvements',
  Fixed: 'Bug fixes',
  Removed: "What's new",
  Security: 'Security',
  Internal: 'Internal',
};

// The kind of a format-2 section, from its heading.
function kindOfHeading(heading) {
  const h = String(heading ?? '');
  if (isBeforeYouUpdate(h)) return 'Before you upgrade';
  if (/secur/i.test(h)) return 'Security';
  if (/fix/i.test(h)) return 'Bug fixes';
  if (/requir/i.test(h)) return 'Requirements';
  if (/new|add/i.test(h)) return "What's new";
  return 'Improvements';
}

function upgradeGroups(groups) {
  if (!isObject(groups)) return groups;
  const out = {};
  for (const [key, list] of Object.entries(groups)) {
    const label = Object.hasOwn(GROUP_LABEL, key) ? GROUP_LABEL[key] : key;
    // Two groups that map to one label merge their lists, in the file's order.
    out[label] = Array.isArray(list) && Array.isArray(out[label]) ? [...out[label], ...list] : (Array.isArray(list) ? [...list] : list);
  }
  return out;
}

function upgradeNotes(notes) {
  if (!isObject(notes) || !Array.isArray(notes.sections)) return notes;
  const items = [];
  for (const section of notes.sections) {
    if (!isObject(section) || !Array.isArray(section.items)) continue;
    const kind = kindOfHeading(section.heading);
    for (const item of section.items) {
      if (!isObject(item)) continue;
      const next = { kind };
      if (item.name !== undefined) next.name = item.name;
      next.text = item.text;
      next.covers = Array.isArray(item.covers) ? [...item.covers] : item.covers;
      items.push(next);
    }
  }
  return { title: notes.title, summary: notes.summary, items };
}

/**
 * A format-2 prep as format 3, a new object (the input is never changed). Anything else, a format-1 or
 * format-3 prep, a light release's, null, comes back as it is.
 */
function upgradePrep(prep) {
  if (!isObject(prep) || prep.format !== 2) return prep;
  const out = JSON.parse(JSON.stringify(prep));
  out.format = 3;
  if ('groups' in out) out.groups = upgradeGroups(out.groups);
  if ('notes' in out) out.notes = upgradeNotes(out.notes);
  return out;
}

/**
 * The format a renderer reads a prep in: 4 for a format-4 prep (one `headline`, one `changes` list), 3 for a format-3
 * prep and for a format-2 one, which `upgradePrep` reads as format 3, and null for anything else (a format-1 prep, a light
 * release's null). The one seam every renderer asks: its format-3 path stays as it is, and it reads the new fields only
 * when this says 4.
 */
function formatOf(prep) {
  if (!isObject(prep)) return null;
  if (prep.format === 4) return 4;
  if (prep.format === 3 || prep.format === 2) return 3;
  return null;
}

/**
 * A format-4 prep's one headline as every message shows it: on one line, with the one full stop at its end left off
 * ("Reports download as spreadsheets." and "Reports download as spreadsheets" are the same headline). Null for a prep that is
 * not format 4, whose two texts (`notes.title` and `report.headline`) are read where they always were. The one place the
 * headline is read, so the release PR's heading, the ask, the notes' title line and the Release's first line say the same words.
 */
function headlineOf(prep) {
  if (formatOf(prep) !== 4 || typeof prep.headline !== 'string') return null;
  const text = prep.headline.trim().replace(/\s+/g, ' ').replace(/(?<!\.)\.$/, '');
  return text || null;
}

/**
 * Each change a release's approver reads, as `{ label, covers }`, whatever the format: format 3's `report.changes` (its
 * `label`) and format 4's `changes` (its `name`, or its kind for a step with no name, which is a change with no name). The
 * record names a change by its label in its Still needed row.
 */
function changeLabelsOf(prep) {
  if (!isObject(prep)) return [];
  if (formatOf(prep) === 4) return (Array.isArray(prep.changes) ? prep.changes : []).map((c) => ({ label: c.name || c.kind, covers: c.covers }));
  return isObject(prep.report) && Array.isArray(prep.report.changes) ? prep.report.changes.map((c) => ({ label: c.label, covers: c.covers })) : [];
}

/**
 * What the approver must check before approving, in the words of a format-4 prep's `report.checkFirst`, as one line; null when
 * the prep is not format 4, or says nothing to check. The one place the release PR's Check first row and the ask's sentence
 * read it, so both carry the same words.
 */
function checkFirstOf(prep) {
  if (formatOf(prep) !== 4 || !isObject(prep.report) || typeof prep.report.checkFirst !== 'string') return null;
  const text = prep.report.checkFirst.trim().replace(/\s+/g, ' ');
  return text || null;
}

/**
 * What follows "If it went wrong," for an Infrastructure change: its `ifWrong` as a clause, so the sentence reads on
 * ("Scheduled pipelines would start late." is "If it went wrong, scheduled pipelines would start late."). The first
 * letter is lowered only when the first word is an ordinary capitalised one: an acronym ("CLI"), a name with another capital
 * ("GitHub") and a word of the product's own name (`product`, "Pipes") keep it. The one place the clause is made, so the
 * approver's table and every other message say it the same way.
 */
function ifWrongClause(ifWrong, product = '') {
  const text = String(ifWrong).trim().replace(/\s+/g, ' ');
  const word = /^[A-Z][a-z]*(?![A-Za-z])/.exec(text);
  if (!word) return text;
  const names = String(product).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return names.includes(word[0].toLowerCase()) ? text : text[0].toLowerCase() + text.slice(1);
}

module.exports = { upgradePrep, formatOf, headlineOf, changeLabelsOf, checkFirstOf, ifWrongClause, GROUP_LABEL, kindOfHeading };
