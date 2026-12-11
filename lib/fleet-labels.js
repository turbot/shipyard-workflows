'use strict';

// The fleet's labels, the one place Shipyard spells them.

// The prep job: the issue the start files for a release, which a fleet worker takes.
const RELEASE = 'fleet:release';
// A job the fleet gave up on: a worker stopped and left a note, and a person must look.
const BLOCKED = 'fleet:blocked';
// A PR the fleet merged past a reviewer's call for a person.
const RELEASE_GATED = 'fleet:release-gated';
// The label a person puts on an issue to arm it: whoever did counts as having driven the change.
const READY = 'fleet:ready';

// The label whose `labeled` event makes its actor a driver: a caller's own `--armed-label`, or the fleet's ready label when it
// passed nothing.
function armedLabelOf(given) {
  const label = typeof given === 'string' ? given.trim() : '';
  return label === '' ? READY : label;
}

module.exports = {
  RELEASE, RELEASE_GATED, READY, BLOCKED, armedLabelOf,
};
