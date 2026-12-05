'use strict';

// Whether a check run has finished. GitHub gives a check run its `status` and its `conclusion` in the
// one call that ends it, and a re-run makes a new check run with a new id, so a run holding both a
// `conclusion` and a `completed_at` never changes again. GitHub has been seen to leave the `status` of
// such a run at `in_progress` (a release PR held pending, #883), and a step that waited on `status` alone
// waited on a run that had ended. Every step that reads a check run to ask "is it still going?" asks
// here, and reads a finished run by its `conclusion`.
//
// A run with `status: in_progress` and no conclusion, or a conclusion and no `completed_at`, is still
// read as running: a conclusion alone is not the end GitHub records.
// The jq filter of the record workflow's wait step (workflows/record.yml) says the same in jq. Workflow runs are another API (their `status` and `conclusion` are set together) and do not use this.

const isText = (v) => typeof v === 'string' && v.trim() !== '';

function checkRunFinished(run) {
  if (!run || typeof run !== 'object') return false;
  return run.status === 'completed' || (isText(run.conclusion) && isText(run.completed_at));
}

module.exports = { checkRunFinished };
