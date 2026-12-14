'use strict';

// The cadences a repo's `shipyard.yml` can name, in one place: how often the central schedule may start the repo.
//
//   hourly, every-2h, every-3h, every-4h, every-6h, every-8h, every-12h
//                 several starts a day; every N hours from the area's start time. N divides 24, so the times are the
//                 same every day (an area that starts at 21:00 UTC starts `every-6h` at 03:00, 09:00, 15:00 and 21:00)
//   daily         once a day, at the area's start time
//   weekly        once a week, at that time on the area's weekly day
//   manual        never by the schedule
//
// A start of any cadence but `manual` is a scheduled start: it is the trigger a prep job names ("Started by: every-6h"),
// it leaves a commit alone once a person closed its prep job, and a range of only Internal changes is carried (in a repo that
// sets `carry: notShipped`, only when every PR also changes nothing but its not-shipped paths; lib/carry.js).

const HOUR_STEPS = Object.freeze([2, 3, 4, 6, 8, 12]);
const REPEATING = Object.freeze(['hourly', ...HOUR_STEPS.map((n) => `every-${n}h`)]);
const CADENCES = Object.freeze([...REPEATING, 'daily', 'weekly', 'manual']);
// Every cadence the schedule starts a repo on (all but `manual`).
const SCHEDULED = Object.freeze([...REPEATING, 'daily', 'weekly']);

// Hours between two starts of a day, for a cadence that starts more than once a day; null for the others.
function stepHours(cadence) {
  if (cadence === 'hourly') return 1;
  const m = /^every-(\d+)h$/.exec(String(cadence));
  return m && REPEATING.includes(cadence) ? Number(m[1]) : null;
}

module.exports = { CADENCES, REPEATING, SCHEDULED, stepHours };
