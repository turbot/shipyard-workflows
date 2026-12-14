'use strict';

// The carry rule: a scheduled start whose prep groups every PR in the range `Internal` makes no release. The range stays
// as it is (no tag, no branch, no number is used), so the next start's range begins at the same newest tag and holds these
// PRs with whatever lands after (turbot/shipyard#760).
//
// A repo chooses how much a carry needs with `carry` in `.github/shipyard.yml` (lib/config.js), read by the cut at the cut
// commit. `internal`, and a repo with no key or a config that cannot be read, is the rule above. `notShipped` also needs every
// PR in the range to change nothing but the repo's not-shipped paths (each PR's `shipsNothing` in the facts, from the repo's
// `notShipped` and `shipped`; a file list GitHub cut short counts as shipping), so one PR that changes a shipped file is cut
// whatever the prep grouped it as (turbot/shipyard#1118). The rule only ever adds a reason to cut. A bad value of the key is
// refused like a bad value of any other key (the facts and the cut exit 2, lib/release-settings.js), and the strict check on the
// PR that adds it names it (turbot/shipyard#1123).
//
// Only a start no person asked for is carried: a scheduled one (any cadence but `manual`, lib/cadence.js: `hourly`, `every-<N>h`, `daily`, `weekly`). A cut with no trigger (a caller that does not say how
// the prep job started), `release:now`, `by hand`, `re-ship` and `prepare again` cut as they always have.
// A security fix is never carried silently: any sign of one in a PR's title or line, or in the prep file's level, report, headline or changes, makes the cut
// go ahead, and so does a commit with no PR.

const { notesNeededBy } = require('./lint-prep');
const { fixesAdvisory } = require('./start');
const { TRIGGERS } = require('./prep-job');
const { SCHEDULED } = require('./cadence');
const { clean } = require('./clean');
const { formatOf } = require('./prep-format');

const CARRIED_TRIGGERS = new Set(SCHEDULED);
const SECURITY_WORDS = /\b(?:security|vulnerabilit(?:y|ies)|exploit(?:s|ed|able)?|GHSA-[0-9a-z-]+|CVE-\d{4}-\d{4,})\b/i;
const SHOWN_PRS = 10;
const TITLE_MAX = 80;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Every string a value holds, keys left out.
function stringsOf(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsOf(v, found));
  else if (isObject(value)) Object.values(value).forEach((v) => stringsOf(v, found));
  return found;
}

// Why this range is not carried although every PR is Internal, or null: a sign of a security fix in a PR's title or line, or in the prep file.
function securitySign(facts, prep) {
  for (const pr of facts.prs) {
    if (fixesAdvisory({ title: pr.title, body: pr.changelog })) return `#${pr.number} fixes a known advisory`;
    if (SECURITY_WORDS.test(String(pr.title || '')) || SECURITY_WORDS.test(String(pr.changelog || ''))) return `#${pr.number} names a security fix`;
  }
  // A format-4 prep's headline and changes are top level, a format-3 prep's words are in its report; read all three, for a prep that carries a report beside them.
  const words = formatOf(prep) === 4 ? [prep.headline, prep.changes, prep.report] : [prep.report];
  const texts = [...stringsOf(prep.level), ...words.flatMap((w) => stringsOf(w))];
  if (texts.some((t) => SECURITY_WORDS.test(t))) return 'the prep file names a security fix';
  return null;
}

// The note the carried job closes with: it names every PR that was carried (the first few with their titles, the rest by
// number), and says no version was used.
function noteFor(facts) {
  const shown = facts.prs.slice(0, SHOWN_PRS).map((pr) => {
    // A title is text from outside: one line, no secret, no markup, and `#` written out so it closes nothing.
    return `- #${pr.number} ${clean(pr.title, TITLE_MAX)}`;
  });
  const rest = facts.prs.slice(SHOWN_PRS).map((pr) => `#${pr.number}`);
  return [
    'Nothing users see; carried to the next release. No release was cut and no version number was used.',
    '',
    `Carried since ${facts.range.from}:`,
    ...shown,
    ...(rest.length > 0 ? [`- and ${rest.length} more: ${rest.join(', ')}`] : []),
    '',
  ].join('\n');
}

/**
 * Decides whether the range is carried.
 *
 * @param {object} opts
 * @param {object} opts.facts   checked facts
 * @param {object} opts.prep    a prep file that passed the lint
 * @param {string|null} opts.trigger how the prep job was started, one of the prep job's triggers, or none
 * @param {'internal'|'notShipped'} [opts.rule] the repo's `carry` setting, already checked by the command (lib/release-settings.js); `internal` (the default) is the rule for a repo without one, and only `notShipped` changes it
 * @returns {{ note: string, prs: number[] }|null} what is carried, or null when the release is cut
 */
function carryOf({
  facts, prep, trigger, rule = 'internal',
}) {
  if (trigger === null || trigger === undefined || trigger === '') return null;
  if (!TRIGGERS.includes(trigger)) throw new Error(`the trigger ${JSON.stringify(String(trigger))} is not one of ${TRIGGERS.join(', ')}`);
  if (!CARRIED_TRIGGERS.has(trigger)) return null;
  // A repo that carries only what ships nothing: one PR that changes a shipped file (or whose file list GitHub cut short) is
  // cut, whatever the prep grouped it as. Only `shipsNothing: true` counts; a missing value ships.
  if (rule === 'notShipped' && !facts.prs.every((p) => p && p.shipsNothing === true)) return null;
  // A patch ships fixes a person named.
  if (facts.patch) return null;
  const numbers = facts.prs.map((p) => p.number);
  if (!numbers.length) return null;
  // A commit with no PR is a change the prep cannot group, and may be one a user sees: the range is cut, and the note never leaves it out.
  if (Array.isArray(facts.unattributed) && facts.unattributed.length) return null;
  const groups = isObject(prep.groups) ? prep.groups : {};
  const internal = new Set(Array.isArray(groups.Internal) ? groups.Internal : []);
  if (!numbers.every((n) => internal.has(n))) return null;
  // Every PR in exactly one group (the lint holds it): none is also under one of the seven labels.
  const labelled = Object.entries(groups).some(([g, list]) => g !== 'Internal' && Array.isArray(list) && list.length);
  if (labelled) return null;
  // A release the check asks notes of (a major level, a breaking sign, an Update-Needs line) is one a user must hear about.
  if (notesNeededBy(facts, prep).length) return null;
  if (securitySign(facts, prep)) return null;
  return { note: noteFor(facts), prs: numbers };
}

module.exports = { carryOf, CARRIED_TRIGGERS, securitySign };
