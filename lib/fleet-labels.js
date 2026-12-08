'use strict';

// The fleet's labels, the one place Shipyard spells them. The fleet renamed its labels from `agent:` to `fleet:` in place,
// repo by repo, so for a while a repo has either name, and a `labeled` event made before the move keeps the old one. Each
// reader accepts both names (`hasRole`, `isRole`, `armedNames`); a prep job is filed under the name the repo has now
// (`jobLabel`). The old names go in a later change, once the move is complete everywhere.

const ROLES = {
  // The prep job: the issue the start files for a release, which a fleet worker takes.
  release: { current: 'fleet:release', old: 'agent:release' },
  // A PR the fleet merged past a reviewer's call for a person.
  releaseGated: { current: 'fleet:release-gated', old: 'agent:release-gated' },
  // The label a person puts on an issue to arm it: whoever did counts as having driven the change.
  ready: { current: 'fleet:ready', old: 'agent:ready' },
};

// Both names of a role, the new one first.
const namesOf = (role) => [ROLES[role].current, ROLES[role].old];

// Whether a label name is one of the role's two names.
const isRole = (role, name) => typeof name === 'string' && namesOf(role).includes(name);

// Whether a list of labels (names, or `{ name }` objects as the API gives them) holds one of the role's names.
const hasRole = (role, labels) => Array.isArray(labels) && labels.some((l) => isRole(role, l && typeof l === 'object' ? l.name : l));

// The label names whose `labeled` event makes its actor a driver. `--armed-label` is kept: a caller's own label counts alone,
// but nothing, or either of the ready names (what a caller passed when it had only the old one), reads both.
function armedNames(given) {
  const label = typeof given === 'string' ? given.trim() : '';
  return label === '' || isRole('ready', label) ? namesOf('ready') : [label];
}

// What a repo's release label is called now, and which names its prep jobs can sit under. Read once per client and repo (a
// failed read is not kept, so a run again reads it afresh), from the repo's one list of labels: the new name once the repo
// has it (the fleet renamed it there, or a repo with neither), the old name while the repo has only that. A repo with both
// (an old Shipyard filed a job and GitHub made the old label again) files under the new name and lists both.
const known = new WeakMap();
function jobLabels({ github, repo }) {
  let byRepo = known.get(github);
  if (!byRepo) {
    byRepo = new Map();
    known.set(github, byRepo);
  }
  const key = String(repo).toLowerCase();
  if (!byRepo.has(key)) {
    const read = github.listLabelNames(repo).then((names) => {
      const has = new Set(names.map((n) => n.toLowerCase()));
      const hasNew = has.has(ROLES.release.current);
      const hasOld = has.has(ROLES.release.old);
      const file = hasOld && !hasNew ? ROLES.release.old : ROLES.release.current;
      return { file, list: hasNew && hasOld ? [ROLES.release.current, ROLES.release.old] : [file] };
    });
    byRepo.set(key, read);
    read.catch(() => { if (byRepo.get(key) === read) byRepo.delete(key); });
  }
  return byRepo.get(key);
}

// The label a new prep job is filed under.
const jobLabel = async (where) => (await jobLabels(where)).file;

// A list of the repo's prep jobs: `read(name)` once for each name the jobs can sit under (one name, in a repo with one),
// the issues of each, once by number, the newest number first when there is more than one list.
async function listJobs(where, read) {
  const { list } = await jobLabels(where);
  if (list.length === 1) return read(list[0]);
  const byNumber = new Map();
  for (const name of list) for (const issue of await read(name)) byNumber.set(issue.number, issue);
  return [...byNumber.values()].sort((a, b) => b.number - a.number);
}

module.exports = {
  ROLES, namesOf, isRole, hasRole, armedNames, jobLabels, jobLabel, listJobs,
};
