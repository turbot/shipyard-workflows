'use strict';

// What an npm package's release page needs from the npm registry to name the version to go back to (docs/prep-file.md, the
// facts' `npm`): the version its `latest` dist-tag names, and whether the previous release's version is published at all.
// One read of the package's document (the short one npm's own installs use, which holds the dist-tags and the version
// numbers), from the registry Shipyard publishes to and no other. A read that fails is not an error: it answers `{ unread }`,
// and the release page says the registry was not read.

const REGISTRY = 'https://registry.npmjs.org/';
const TIMEOUT_MS = 20000;
// A version as npm writes it: three numbers, then an optional prerelease and build. What the registry sends is shown on a page, so
// only this shape is taken, at most 64 characters.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * @param {object} opts
 * @param {string} opts.name     a valid npm package name (`npmName` in lib/npm-package.js has checked it)
 * @param {string} opts.version  the previous release's version: is it published?
 * @param {Function} [opts.fetch]  `fetch`; a test passes a stand-in
 * @returns {Promise<{latest: string|null, previousOnNpm: boolean} | {unread: string}>}
 *   `latest` is null when the package has no `latest` dist-tag.
 */
async function readNpm({ name, version, fetch = globalThis.fetch }) {
  // A scoped name is one path segment: `@scope%2fname`, as npm itself asks for it.
  const url = `${REGISTRY}${name.replace('/', '%2f')}`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    return { unread: `the registry could not be reached (${String((e && e.message) || e).slice(0, 100)})` };
  }
  if (res.status === 404) return { unread: 'the registry holds no package of this name' };
  if (res.status !== 200) return { unread: `the registry answered ${res.status}, not 200` };
  let doc;
  try {
    doc = JSON.parse(await res.text());
  } catch {
    return { unread: 'the registry\'s answer is not JSON' };
  }
  const tags = doc && doc['dist-tags'];
  const { versions } = doc || {};
  const isObject = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (!isObject(tags) || !isObject(versions)) return { unread: 'the registry\'s answer is not a package document' };
  const previousOnNpm = Object.hasOwn(versions, version);
  const { latest } = tags;
  if (typeof latest === 'string' && latest.length <= 64 && VERSION.test(latest)) return { latest, previousOnNpm };
  // The page goes on with the previous release's version when npm holds it; without that, `latest` is the one thing it needs.
  if (previousOnNpm) return { latest: null, previousOnNpm };
  return { unread: latest === undefined ? 'the package has no latest dist-tag' : 'the package\'s latest dist-tag is not a version' };
}

module.exports = { readNpm, REGISTRY };
