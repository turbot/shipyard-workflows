'use strict';

// The start setting of a repo: which branch starts a release, how often, and who to ask when a prep job gets no answer.
// It comes from the repo's `.github/shipyard.yml`: `startOf` (below) takes it from the resolved config (lib/resolve.js), whose
// one branch is the repo's default branch, on the config's `cadence`, with the config's `greenCheck`, the tag prefix `v` and the
// area's approvers team. A repo with no file has no start setting.

const { ReleaseError } = require('./release-git');
const { loadRepoConfigAt, NoConfigError, YAML_FILE } = require('./repo-config');
const { resolveConfig, ConfigResolveError } = require('./resolve');

const CADENCES = ['daily', 'weekly', 'manual'];
// A branch name git accepts, narrowed to what a title, a path and a comment can carry safely.
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/;
// A login (`alice-example`) or a team (`example-org/release-approvers`), with or without `@`.
const APPROVER = /^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;

/**
 * The start setting from a resolved `shipyard.yml` (`resolveConfig`'s `settings`): the one branch it starts is the
 * work branch, on the file's cadence (its kind's when the file has none).
 */
function startFromSettings(settings) {
  return {
    branches: [{ name: settings.workBranch, cadence: settings.cadence }],
    tagPrefix: settings.tagPrefix,
    greenCheck: typeof settings.greenCheck === 'string' && settings.greenCheck.trim() ? settings.greenCheck.trim() : null,
    approvers: [`@${settings.approversTeam}`],
  };
}

// The loader is lenient: a key the validator refuses is left out of the config with a warning. The start cannot go on
// without the ones it reads: a dropped `greenCheck` would file the
// job without waiting for the check, a dropped `cadence` would start on the kind's, a dropped `notShipped` or `shipped`
// would judge what ships by the wrong list, and a dropped `profile`, `light` or `firstRelease` would file a full prep
// job where the repo asked for a light release or a first one.
function checkNothingDropped(errors) {
  const hit = (errors || []).filter((m) => /^(?:cadence|greenCheck|notShipped|shipped|profile|light|firstRelease)(?![A-Za-z0-9_])/.test(m));
  if (hit.length) {
    throw new ReleaseError(`${YAML_FILE}: ${hit.join(' ')} The start cannot run until this is fixed.`);
  }
}

/**
 * Where a repo's start setting comes from, for the checkout at `rev`: `.github/shipyard.yml`, resolved with `area` (the repo's
 * `release_area` property) and `defaultBranch`. With no file there is no start setting.
 *
 * Returns `{ start, config, file }`: `start` is null when the repo has none; `config` is the file's settings (the
 * reader's `notShipped`, `profile`, `firstRelease`), `{}` with no file; `file` names the file read, or null.
 *
 * @param {object} opts
 * @param {string} opts.dir
 * @param {string} opts.rev
 * @param {string} opts.repo         `<owner>/<name>`
 * @param {string|(() => Promise<string|null>|string|null)} [opts.area] the area, or a function answering it (asked only when this has no area to give)
 * @param {() => Promise<string>|string} [opts.defaultBranch]
 * @param {(line: string) => void} [opts.warn]
 */
async function startOf({
  dir, rev, repo, area, defaultBranch, warn = () => {},
}) {
  let loaded;
  try {
    loaded = loadRepoConfigAt({ dir, rev }, { warn });
  } catch (e) {
    if (!(e instanceof NoConfigError)) throw e;
    return { start: null, config: {}, file: null };
  }
  const { config, file, errors } = loaded;
  checkNothingDropped(errors);

  const theArea = typeof area === 'function' ? await area() : area;
  if (theArea === undefined || theArea === null || theArea === '') {
    throw new ReleaseError(`${repo} is on ${YAML_FILE}: it has no \`release_area\` property, which names its release area and so its approvers; set the property on GitHub, or give the area with --area`);
  }
  const branch = defaultBranch ? await defaultBranch() : null;
  if (!branch) throw new ReleaseError(`${repo} is on ${YAML_FILE}: its work branch is its default branch, and none was given or found (--default-branch)`);
  try {
    const { settings, warnings } = resolveConfig(config, { repo, area: theArea, facts: { defaultBranch: branch } });
    for (const w of warnings) warn(`${YAML_FILE}: ${w}`);
    return { start: startFromSettings(settings), config, file };
  } catch (e) {
    if (e instanceof ConfigResolveError) throw new ReleaseError(`${YAML_FILE}: ${e.problems.join(' ')}`);
    throw e;
  }
}

module.exports = {
  CADENCES, BRANCH, APPROVER, startFromSettings, startOf, checkNothingDropped,
};
