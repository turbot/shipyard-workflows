'use strict';

// Which artifact of a workflow run a step reads when the run holds several of one name.
//
// A run that is run again (a lost tunnel, a flaky runner) keeps the artifacts of every attempt, and an
// artifact's name is not unique within a run: attempt 1, 2 and 3 each upload their own `results`.
// GitHub lists a run's artifacts with the highest id first, and ids are not in the order the artifacts
// were made, so "the first one with the name" can be an earlier, failed attempt's.
//
// The rule, here and nowhere else (the record, the release gate, the cut's prep, the prepared-again reads, the tag job's files
// of another run, and the prerelease's build files and its check of them all take it from here):
//
//   - the artifact made last (`created_at`) is the one; ties go to the highest id, never to the highest id alone;
//   - when that one has expired the answer is `expired`, and no older attempt's artifact is used in its place;
//   - when the artifacts of the name cannot be put in order (more than one, and one has no readable
//     `created_at`), the answer is `unordered`: a guess could be a failed attempt's results.
//
// An artifact of another name is never looked at.

/**
 * @param {Array<object>} artifacts  a run's artifacts as GitHub lists them: `id`, `name`, `created_at`, `expired`
 * @param {string} name              the artifact's name
 * @returns {{ state: 'picked', artifact: object } | { state: 'none' } | { state: 'expired', artifact: object } | { state: 'unordered' }}
 */
function pickArtifact(artifacts, name) {
  const named = (Array.isArray(artifacts) ? artifacts : []).filter((a) => a && a.name === name);
  if (!named.length) return { state: 'none' };
  const keyed = named.map((a) => ({ artifact: a, at: Date.parse(a.created_at), id: Number(a.id) }));
  if (named.length > 1 && keyed.some((k) => !Number.isFinite(k.at) || !Number.isSafeInteger(k.id))) return { state: 'unordered' };
  // An only artifact needs no order: it is read as it always was, whatever it says of its time.
  const newest = keyed.reduce((best, k) => {
    if (!best) return k;
    if (k.at !== best.at) return k.at > best.at ? k : best;
    return k.id > best.id ? k : best;
  }, null).artifact;
  return newest.expired === true ? { state: 'expired', artifact: newest } : { state: 'picked', artifact: newest };
}

module.exports = { pickArtifact };
