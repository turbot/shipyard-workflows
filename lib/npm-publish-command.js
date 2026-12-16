'use strict';

// `shipyard npm-publish`: publishes a packed npm package to the npm registry, and is safe to run again (README § An npm package).
// The registry is asked first. A version not yet published is published, always with `--tag` (npm refuses a publish with none for
// a version at or below its highest, and Shipyard never moves `latest` backwards: a release of an older line takes the dist-tag
// `main-<major>.<minor>`). A version already published with the same files is done and publishes nothing. One with other files is
// exit 1: a version is never replaced, a new one is the way on. After npm says it published, the registry is asked again, and
// only a version it holds with these files is exit 0. npm can take minutes to list a version it accepted, so after a zero exit the
// registry is read for about 10 minutes, and a version still missing then is exit 2 saying npm may still be processing it.
//
//   exit 0  published, or already published with the same files
//   exit 1  a refusal (the version, the digest, the package.json) or a published version with other files
//   exit 2  a bad option, an unreadable tarball, or the registry or npm gave an answer this cannot go on from: npm failing with
//           the version still not published, or npm succeeding with the version still not on the registry after the wait
//
// The registry is a constant: no flag or variable changes it. A scoped package's registry is pinned to it too (`--@scope:registry`,
// which npm puts ahead of `--registry`), and package.json's publishConfig may hold only `access`, `provenance` and this `registry`.
// The package document is read with `?write=true`, the registry's answer that is never cached. Tests pass `io.fetch`, `io.npm`
// and `io.wait`.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { tarballFiles, fileList, listDigest, packageJsonOf, npmName } = require('./npm-package');

const USAGE = 'usage: shipyard npm-publish --tarball <package.tgz> --version <X.Y.Z> --digest <sha256:...>';
const FLAGS = { '--tarball': 'tarball', '--version': 'version', '--digest': 'digest' };
const REGISTRY = 'https://registry.npmjs.org/';
const REGISTRY_HOST = 'registry.npmjs.org';
const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const TIMEOUT_MS = 120000;
// The publishConfig keys a tarball may carry: the command line sets the first two itself, and `registry` must be REGISTRY.
const PUBLISH_CONFIG_KEYS = ['access', 'provenance', 'registry'];
// How long to wait before each read of the registry that confirms the version is there. After npm exits non-zero, three reads
// settle whether a concurrent run won. After npm exits 0, npm may still be processing the version ("may take a few minutes to
// become available", as it said for a first release): the reads go on for a little under 10 minutes, with growing waits.
const FAILED_CONFIRM_WAITS_MS = [0, 5000, 15000];
const ACCEPTED_CONFIRM_WAITS_MS = [0, 5000, 15000, 30000, 60000, ...Array(8).fill(60000)];

const sha512 = (bytes) => `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;

function readFile(file, what) {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    throw new ReleaseError(`cannot read the ${what} at ${file}: ${e.code || e.message}`);
  }
}

/** The highest version npm itself would take as published: not a prerelease, not deprecated, a key that parses. `[major, minor, patch]` or null. */
function highestPublished(versions) {
  let best = null;
  for (const [key, manifest] of Object.entries(versions)) {
    const m = SEMVER.exec(key);
    if (!m || m[4] || (manifest && manifest.deprecated)) continue;
    const v = [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])];
    if (!best || compare(v, best) > 0) best = v;
  }
  return best;
}

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

/** `latest` for a release above the highest published version (or the first), else the release line's `main-<major>.<minor>`. */
function distTag(version, versions) {
  const m = PLAIN_VERSION.exec(version);
  const release = [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])];
  const highest = highestPublished(versions);
  if (!highest || compare(release, highest) > 0) return { tag: 'latest', highest };
  return { tag: `main-${m[1]}.${m[2]}`, highest };
}

async function get(io, url, what) {
  let res;
  try {
    res = await io.fetch(url, { headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new ReleaseError(`cannot reach the registry for the ${what}: ${e.message}`);
  }
  return res;
}

/** The package document's `versions`: `{}` when nothing is published (404). Any other answer is exit 2. `?write=true` is the
 * registry's uncached answer (npm's own deprecate and unpublish read it): the cached one can be minutes old. `npmRan` says the
 * read came after npm publish ran, when a failed read no longer means nothing was published. */
async function publishedVersions(io, name, npmRan = false) {
  const url = `${REGISTRY}${name.replace('/', '%2f')}?write=true`;
  const after = npmRan ? 'npm publish has run, so the version may be published: running this again checks' : 'nothing was published';
  const res = await get(io, url, 'package document');
  if (res.status === 404) return {};
  if (res.status !== 200) throw new ReleaseError(`the registry answered ${res.status} for ${url}, not 200 or 404: ${after}`);
  let doc;
  try {
    doc = JSON.parse(await res.text());
  } catch {
    throw new ReleaseError(`the registry's answer for ${url} is not JSON: ${after}`);
  }
  if (!doc || typeof doc !== 'object' || !doc.versions || typeof doc.versions !== 'object' || Array.isArray(doc.versions)) {
    throw new ReleaseError(`the registry's answer for ${url} is not a package document (it has no versions): ${after}`);
  }
  return doc.versions;
}

/** After npm publish ran: the registry's `versions`, read once for each of `waits` (the wait before it, in ms) until it holds
 * `version`. A read that fails is tried again too; only when the last read fails is its error thrown. */
async function versionsAfterNpm(io, name, version, wait, waits) {
  let held;
  let failure;
  for (const ms of waits) {
    if (ms) await wait(ms);
    try {
      held = await publishedVersions(io, name, true);
      failure = undefined;
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      failure = e;
      continue;
    }
    if (Object.hasOwn(held, version)) return held;
  }
  if (failure) throw failure;
  return held;
}

/** Is the published version the local one? 'same integrity' or 'same files'; a Refusal naming the paths that differ otherwise. */
async function samePublished({ io, version, manifest, local }) {
  const dist = manifest && manifest.dist;
  if (dist && dist.integrity === local.integrity) return 'same integrity';
  if (!dist || typeof dist.integrity !== 'string' || !dist.integrity.startsWith('sha512-') || typeof dist.tarball !== 'string') {
    throw new ReleaseError(`the registry's record of ${version} has no sha512 integrity and tarball address: it cannot be compared`);
  }
  let url;
  try {
    url = new URL(dist.tarball);
  } catch {
    throw new ReleaseError(`the registry's tarball address for ${version} is not a URL`);
  }
  if (url.protocol !== 'https:' || url.host !== REGISTRY_HOST) {
    throw new ReleaseError(`the registry's tarball address for ${version} is on ${url.host}, not ${REGISTRY_HOST}: it was not downloaded`);
  }
  const res = await get(io, url.href, `tarball of ${version}`);
  if (res.status !== 200) throw new ReleaseError(`the registry answered ${res.status} for the tarball of ${version}, not 200`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha512(bytes) !== dist.integrity) throw new ReleaseError(`the tarball the registry sent for ${version} does not match its own integrity: it was not compared`);
  const published = new Map(tarballFiles(bytes).map((f) => [f.path, `${f.sha256} ${f.mode}`]));
  const ours = new Map(local.files.map((f) => [f.path, `${f.sha256} ${f.mode}`]));
  const differing = [...new Set([...published.keys(), ...ours.keys()])].filter((p) => published.get(p) !== ours.get(p)).sort();
  if (differing.length) {
    const shown = differing.slice(0, 10).join(', ');
    throw new Refusal(`${version} is already published with other files (${differing.length} differ: ${shown}${differing.length > 10 ? ', ...' : ''}): a published version is never replaced, so release a new version`);
  }
  return 'same files';
}

function runNpm(args) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn('npm', args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { chunks.push(d); process.stdout.write(d); });
    child.stderr.on('data', (d) => { chunks.push(d); process.stderr.write(d); });
    child.on('error', (e) => resolve({ code: 127, output: e.message }));
    child.on('close', (code) => resolve({ code: code === null ? 1 : code, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const fetchIt = io.fetch || globalThis.fetch;
  const npm = io.npm || runNpm;
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const say = { fetch: fetchIt };
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const tarball = need(opts, 'tarball', '--tarball');
    const version = need(opts, 'version', '--version');
    const digest = need(opts, 'digest', '--digest');
    if (!PLAIN_VERSION.test(version)) {
      throw new Refusal(`--version ${JSON.stringify(version.slice(0, 40))} is not three plain numbers (X.Y.Z): an npm prerelease or a build suffix is not published by Shipyard`);
    }
    const bytes = readFile(tarball, 'tarball');
    const files = tarballFiles(bytes);
    const actual = listDigest(fileList(files));
    if (actual !== digest) {
      throw new Refusal(`the build is not the build the record approved: the files of ${tarball} have the digest ${actual}, and the record approved ${digest}`);
    }
    const pkg = packageJsonOf(bytes);
    if (pkg.version !== version) throw new Refusal(`the tarball's package.json holds version ${JSON.stringify(pkg.version)}, not ${version}`);
    if (!npmName(pkg.name)) throw new Refusal(`the tarball's package.json name ${JSON.stringify(pkg.name)} is not a valid npm package name`);
    if (pkg.private === true) throw new Refusal('the tarball\'s package.json says "private": true, and npm will not publish it');
    const config = pkg.publishConfig;
    if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config))) throw new Refusal('the tarball\'s package.json publishConfig is not an object');
    if (config && Object.hasOwn(config, 'tag')) throw new Refusal('the tarball\'s package.json has publishConfig.tag: Shipyard chooses the dist-tag, so remove it');
    const unknown = config ? Object.keys(config).filter((key) => !PUBLISH_CONFIG_KEYS.includes(key)) : [];
    if (unknown.length) {
      const named = unknown.slice(0, 5).map((key) => JSON.stringify(key.slice(0, 80))).join(', ');
      throw new Refusal(`the tarball's package.json publishConfig has ${named}${unknown.length > 5 ? ', ...' : ''}: Shipyard allows only ${PUBLISH_CONFIG_KEYS.join(', ')} there (a scope's registry or any other setting could send the publish elsewhere), so remove ${unknown.length > 1 ? 'them' : 'it'}`);
    }
    if (config && config.registry !== undefined && String(config.registry).replace(/\/?$/, '/') !== REGISTRY) {
      throw new Refusal(`the tarball's publishConfig.registry is ${JSON.stringify(String(config.registry).slice(0, 80))}: Shipyard publishes only to ${REGISTRY}`);
    }

    const local = { files, integrity: sha512(bytes) };
    const name = pkg.name;
    const versions = await publishedVersions(say, name);
    if (Object.hasOwn(versions, version)) {
      const done = await samePublished({ io: say, version, manifest: versions[version], local });
      out.write(`${name}@${version} is already published with ${done === 'same integrity' ? 'the same tarball' : 'the same files (the tarball bytes differ, the files do not)'}: nothing to publish.\n`);
      return 0;
    }

    const { tag, highest } = distTag(version, versions);
    // A scope's registry, from a project .npmrc or the environment, comes ahead of --registry: pin it on the command line too.
    const scope = name.startsWith('@') ? [`--${name.slice(0, name.indexOf('/'))}:registry=${REGISTRY}`] : [];
    const args = ['publish', path.resolve(tarball), '--provenance', '--access', 'public', '--ignore-scripts', `--registry=${REGISTRY}`, ...scope, '--tag', tag];
    const result = await npm(args);
    const code = typeof result === 'number' ? result : result.code;
    if (code === 0) {
      // npm's exit 0 says it published somewhere: only the registry itself says the version is on it, with these files.
      // npm can take minutes to list a version it accepted, so the reads go on for about 10 minutes.
      const held = await versionsAfterNpm(say, name, version, wait, ACCEPTED_CONFIRM_WAITS_MS);
      if (!Object.hasOwn(held, version)) {
        const minutes = Math.round(ACCEPTED_CONFIRM_WAITS_MS.reduce((sum, ms) => sum + ms, 0) / 60000);
        throw new ReleaseError(`npm publish exited 0, so npm accepted the publish, but ${name}@${version} is still not listed on ${REGISTRY} after ${minutes} minutes: npm may still be processing it. Once npm lists it, run the publish job again: that is safe, because a version npm holds with the same files is done, and it finishes the release (see npm's output above for what npm said)`);
      }
      await samePublished({ io: say, version, manifest: held[version], local });
      out.write(`Published ${name}@${version} under the dist-tag ${tag}${tag === 'latest' ? '' : `; the highest published version is ${highest.join('.')}`}, and ${REGISTRY} holds it.\n`);
      return 0;
    }
    // npm failed. A concurrent run may have won, or npm failed after the registry took the version: ask again.
    const again = await versionsAfterNpm(say, name, version, wait, FAILED_CONFIRM_WAITS_MS);
    if (Object.hasOwn(again, version)) {
      const done = await samePublished({ io: say, version, manifest: again[version], local });
      out.write(`npm publish exited ${code}, but ${name}@${version} is now published with ${done === 'same integrity' ? 'the same tarball' : 'the same files'}: done.\n`);
      return 0;
    }
    const tail = String((result && result.output) || '').trim().split('\n').slice(-5).join('\n').slice(-600);
    throw new ReleaseError(`npm publish exited ${code} and ${name}@${version} is not on the registry${tail ? `: ${tail}` : ''}`);
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    out.write(`::error title=npm publish::${escapeData(e.message)}\n`);
    err.write(`shipyard npm-publish: ${e.message}\n`);
    return e instanceof Refusal ? 1 : 2;
  }
}

module.exports = { run, USAGE, distTag, highestPublished };
