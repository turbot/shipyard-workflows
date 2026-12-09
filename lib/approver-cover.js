'use strict';

// Who can finish a release's approvals, kept in one place for the ask and the control record's Still needed row.
//
// Rule 9 of the release check counts an approval of the release PR toward a change only when its approver did not drive
// that change (docs/release-check.md). So, of the changes that still need an independent approval:
//   - an approver who drove none of them can complete the release alone;
//   - when nobody can, the smallest set of approvers who between them did not drive any one change (each change has someone
//     in the set who did not drive it) completes it together, or no set of the listed approvers does.
//
// Pure functions: no network, no files. Logins are lowercase.

const SEARCH_BUDGET = 200000;

// The approvers left to cover `open` (the driver sets of the changes not yet covered), smallest first: an approver covers a
// change when they did not drive it, so what a chosen approver leaves open is the changes they drove. Branching on the first
// open change finds the smallest set, deepening one size at a time. A budget bounds a long approver list; past it, a greedy
// pick stands in (not always the smallest).
function search(open, approvers, left, chosen, budget) {
  if (!open.length) return chosen;
  if (left === 0 || budget.n-- <= 0) return null;
  for (const a of approvers) {
    if (open[0].has(a) || chosen.includes(a)) continue;
    const found = search(open.filter((d) => d.has(a)), approvers, left - 1, [...chosen, a], budget);
    if (found) return found;
  }
  return null;
}

function greedy(needing, approvers) {
  let open = needing;
  const chosen = [];
  while (open.length) {
    let best = null;
    let bestLeft = open;
    for (const a of approvers) {
      const rest = open.filter((d) => d.has(a));
      if (rest.length < bestLeft.length) {
        best = a;
        bestLeft = rest;
      }
    }
    if (best === null) return null;
    chosen.push(best);
    open = bestLeft;
  }
  return chosen;
}

function smallestCover(needing, approvers) {
  if (!needing.length) return null;
  // A change every listed approver drove cannot be covered by any set of them.
  if (needing.some((d) => approvers.every((a) => d.has(a)))) return null;
  const budget = { n: SEARCH_BUDGET };
  for (let size = 2; size <= approvers.length; size++) {
    const found = search(needing, approvers, size, [], budget);
    if (found) return approvers.filter((a) => found.includes(a));
    if (budget.n <= 0) break;
  }
  const picked = greedy(needing, approvers);
  return picked ? approvers.filter((a) => picked.includes(a)) : null;
}

/**
 * @param {object} i
 * @param {Set<string>[]} i.needing  for each change that still needs an independent approval, the lowercase logins that
 *   drove it (a commit with no PR: the accounts of its author and committer, lib/commit-writers.js)
 * @param {string[]} i.approvers  lowercase logins of the approvers to choose from, in the order to keep
 * @returns {{ alone: string[], notAlone: string[], together: string[] | null }}
 *   `alone` can complete it by themselves (everyone, when no change needs an approval); `notAlone` drove at least one of the
 *   changes; `together` is the smallest set that between them covers every change, only when `alone` is empty and a set
 *   exists (else null)
 */
function whoCanFinish({ needing, approvers }) {
  const alone = approvers.filter((a) => needing.every((d) => !d.has(a)));
  const notAlone = approvers.filter((a) => !alone.includes(a));
  const together = alone.length ? null : smallestCover(needing, approvers);
  return { alone, notAlone, together };
}

module.exports = { whoCanFinish };
