'use strict';

// The nine kind presets: what a repo's `kind` decides before its own `.github/shipyard.yml` says anything. A
// preset holds a default, never a trust value, and `resolveConfig` (lib/resolve.js) lays the file over it.
//
//   cadence   how often the central schedule starts the repo (the area gives the time and, for `weekly`, the day; lib/cadence.js lists them)
//   runs      the flows Shipyard has an implementation of for the kind. A Go CLI's ship is go-cli-ship.yml and an npm
//             package's npm-package-ship.yml (the router picks the job by kind). A kind with no `ship` has none to run: a Go
//             library's tag is its publish, and a service, a docs site and Shipyard itself deploy through the repo's
//             own `.github/workflows/ship.yml`, which the router starts after the merge and tags on (the ship hook,
//             lib/route.js `shipHookApplies`), or own `ship` in their file and deploy in a workflow of their own
//   own       the flows that are the repo's own whatever its file says. A file adds to this list, never takes from it
//   build     go-cli only: the file's `build` settings go over these
//   homebrew  go-cli only: a setting the file leaves out is the repo's own description, homepage or licence, which a
//             reader passes to `resolveConfig` as `facts` (GitHub holds them)
//   central   plugin and mod only: the steps turbot/shipyard's `hub-release` workflow runs for the repo, which holds no key and no `release`
//             or `slack` environment of its own. The router runs none of them, nor any other flow that needs a key or one of those
//             environments (lib/route.js)
//
// The weekly defaults for `go-cli` and `go-library` and the daily defaults for the next three are the plan's choice
// (the epic 503 plan, item config-resolve); a `plugin` is weekly, the handbook's cadence for the hub's plugins, and an
// `npm-package` weekly as a Go CLI is (#1058), and a `terraform-provider` weekly as a Go CLI is (#1211). The README § The config file shows them in a table.

const deepFreeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
};

const KIND_PRESETS = deepFreeze({
  'go-cli': {
    cadence: 'weekly',
    runs: ['cut', 'record', 'ship', 'tag', 'shipped'],
    own: [],
    build: { cgo: false },
    homebrew: { desc: 'repo', homepage: 'repo', license: 'repo' },
  },
  'go-library': {
    cadence: 'weekly',
    runs: ['cut', 'record', 'tag', 'shipped'],
    own: [],
  },
  service: {
    cadence: 'daily',
    runs: ['cut', 'record', 'tag', 'shipped'],
    own: [],
  },
  'docs-site': {
    cadence: 'daily',
    runs: ['cut', 'record', 'tag', 'shipped'],
    own: [],
  },
  shipyard: {
    // A repo of this kind deploys through its `.github/workflows/ship.yml` (the ship hook), or owns `ship` in its file: Shipyard
    // itself does, and ships by `publish.yml`.
    cadence: 'daily',
    runs: ['cut', 'record', 'tag', 'shipped'],
    own: [],
  },
  plugin: {
    // A plugin of the hub: its release gate, its tag and its merge-back are turbot/shipyard's, and its own publish runs on the tag.
    cadence: 'weekly',
    runs: ['cut', 'record'],
    own: [],
    central: ['gate', 'tag', 'merge-back'],
  },
  mod: {
    // A mod of the hub (a Tailpipe, Powerpipe, Steampipe or Flowpipe mod): released as a plugin is, from the hub's central steps. Its
    // `hub` setting (powerpipe or flowpipe) says which hub lists it. It has no ship or publish of its own: the tag is the release.
    cadence: 'weekly',
    runs: ['cut', 'record'],
    own: [],
    central: ['gate', 'tag', 'merge-back'],
  },
  'npm-package': {
    // A package published to npm: its candidate is tested and packed before the record, and its ship publishes the package from
    // the `release` environment with no token (npm's trusted publishing), then the tag attaches the packed `.tgz`. It takes no
    // `build` or `homebrew`: the Node and npm versions are the workflows' own.
    cadence: 'weekly',
    runs: ['cut', 'record', 'ship', 'tag', 'shipped'],
    own: [],
  },
  'terraform-provider': {
    // A Terraform provider on registry.terraform.io: its candidate is tested and built as a snapshot before the record, and its ship
    // builds the release at the merge with no key (terraform-provider-ship.yml `build`), then signs its SHA256SUMS in the `release`
    // environment, in a job that runs none of the repo's code (`sign`); the tag attaches every file the Registry reads. It takes no
    // `build` or `homebrew`: the goreleaser version is the workflows' own, and the repo's goreleaser file names the targets.
    cadence: 'weekly',
    runs: ['cut', 'record', 'ship', 'tag', 'shipped'],
    own: [],
  },
});

/** The preset of a kind, or null for a name that is no kind. */
const presetOf = (kind) => (typeof kind === 'string' && Object.hasOwn(KIND_PRESETS, kind) ? KIND_PRESETS[kind] : null);

// The kinds the hub's central steps (turbot/shipyard's `hub-release`) act on: their gate, tag and merge-back are the hub App's.
const HUB_KINDS = Object.freeze(['plugin', 'mod']);

/** Whether a repo of this kind is released by the hub's central steps. */
const isHubKind = (kind) => HUB_KINDS.includes(kind);

/**
 * The kinds a central step's `--kind` names: one kind, or several joined by commas (`plugin,mod`), each a real kind. Null for anything else.
 * @param {unknown} text
 * @returns {string[]|null}
 */
function kindList(text) {
  if (typeof text !== 'string') return null;
  const list = text.split(',');
  return list.every((k) => presetOf(k) !== null) && new Set(list).size === list.length ? list : null;
}

module.exports = { KIND_PRESETS, HUB_KINDS, isHubKind, kindList, presetOf };
