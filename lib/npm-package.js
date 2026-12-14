'use strict';

// What an npm package's release reads out of a packed `.tgz` (README § An npm package): its files and their digest, its
// package.json, and the two facts of package.json the release and its check both read (the name, and the GitHub repo the
// `repository` field names). Plain functions: no network and no process.

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { ReleaseError } = require('./release-git');

const MAX_UNPACKED = 200 * 1024 * 1024;
const BLOCK = 512;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function cString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function octal(buf, offset, length, what, name) {
  if (buf[offset] & 0x80) throw new ReleaseError(`the tarball entry ${JSON.stringify(name)} has a ${what} this reader does not take`);
  const text = cString(buf, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new ReleaseError(`the tarball is not a tar archive: the ${what} of ${JSON.stringify(name)} is not a number`);
  return text ? parseInt(text, 8) : 0;
}

// A pax extended header: `<length> <key>=<value>\n` records.
function paxPath(data) {
  let path;
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const len = Number(data.subarray(at, space).toString('latin1'));
    if (space === -1 || !Number.isInteger(len) || len <= space - at || at + len > data.length) throw new ReleaseError('the tarball holds a pax header that is not well formed');
    const record = data.subarray(space + 1, at + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq !== -1 && record.slice(0, eq) === 'path') path = record.slice(eq + 1);
    at += len;
  }
  return path;
}

// One spelling per file: `package/./a`, `package//a` and a file path ending in `/` would each list a file that unpacks onto
// another. A directory's own path may end in `/`.
function checkPath(path, directory) {
  if (!path.startsWith('package/')) throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} is outside package/`);
  const segments = path.split('/');
  if (segments.includes('..')) throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} has a .. segment`);
  if (directory && segments.at(-1) === '') segments.pop();
  if (segments.some((s) => s === '' || s === '.')) throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} has an empty or . segment in its path`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} has a control character in its path`);
}

const TYPE_NAMES = { 1: 'a hard link', 2: 'a symbolic link', 3: 'a character device', 4: 'a block device', 6: 'a FIFO' };

/** Every regular file of an `npm pack` tarball: `[{ path, mode, sha256, data }]`, in archive order. Throws a ReleaseError. */
function readTarball(buffer) {
  let tar;
  try {
    tar = zlib.gunzipSync(buffer, { maxOutputLength: MAX_UNPACKED + 64 * 1024 * 1024 });
  } catch (e) {
    throw new ReleaseError(e.code === 'ERR_BUFFER_TOO_LARGE'
      ? `the tarball unpacks to more than ${MAX_UNPACKED / 1024 / 1024} MB`
      : `the tarball is not a readable gzip file (${e.code || e.message})`);
  }
  const files = [];
  const seen = new Set();
  let total = 0;
  let nextPath;
  let at = 0;
  let ended = false;
  while (at + BLOCK <= tar.length) {
    const h = tar.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) { ended = true; break; }
    const rawName = cString(h, 0, 100);
    const prefix = cString(h, 345, 155);
    const stored = octal(h, 148, 8, 'checksum', rawName);
    const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 0x20 : b), 0);
    if (stored !== sum) throw new ReleaseError('the tarball is not a tar archive: a header checksum does not match');
    const size = octal(h, 124, 12, 'size', rawName);
    const type = String.fromCharCode(h[156] || 0x30);
    const mode = octal(h, 100, 8, 'mode', rawName) & 0o7777;
    const body = at + BLOCK;
    if (body + size > tar.length) throw new ReleaseError(`the tarball is truncated: the entry ${JSON.stringify(rawName)} runs past its end`);
    const data = tar.subarray(body, body + size);
    at = body + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') { nextPath = paxPath(data) ?? nextPath; continue; }
    if (type === 'g') continue;
    if (type === 'L') { nextPath = cString(data, 0, data.length); continue; }
    const path = nextPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextPath = undefined;
    if (TYPE_NAMES[type]) throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} is ${TYPE_NAMES[type]}: only files are published`);
    if (type !== '0' && type !== '5' && type !== '7') throw new ReleaseError(`the tarball entry ${JSON.stringify(path)} has the unknown type ${JSON.stringify(type)}`);
    checkPath(path, type === '5');
    if (type === '5') continue;
    total += size;
    if (total > MAX_UNPACKED) throw new ReleaseError(`the tarball unpacks to more than ${MAX_UNPACKED / 1024 / 1024} MB`);
    if (seen.has(path)) throw new ReleaseError(`the tarball holds ${JSON.stringify(path)} twice`);
    seen.add(path);
    files.push({ path, mode, sha256: sha256(data), data });
  }
  if (!ended) throw new ReleaseError('the tarball is truncated: it has no end-of-archive marker');
  return files;
}

/** `[{ path, mode, sha256 }]` of every regular file in the tarball. */
function tarballFiles(buffer) {
  return readTarball(buffer).map(({ path, mode, sha256: digest }) => ({ path, mode, sha256: digest }));
}

/** One line per file, `<sha256 hex> <octal mode> <path>`, sorted by path in byte order. */
function fileList(files) {
  return [...files]
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((f) => `${f.sha256} ${f.mode.toString(8).padStart(4, '0')} ${f.path}\n`)
    .join('');
}

/** `sha256:` of a file list: what `cli-results --checksums` gives a file holding it. */
function listDigest(text) {
  return `sha256:${sha256(Buffer.from(text, 'utf8'))}`;
}

/** The parsed `package/package.json` of the tarball. */
function packageJsonOf(buffer) {
  const file = readTarball(buffer).find((f) => f.path === 'package/package.json');
  if (!file) throw new ReleaseError('the tarball has no package/package.json');
  let pkg;
  try {
    pkg = JSON.parse(file.data.toString('utf8'));
  } catch {
    throw new ReleaseError('the tarball\'s package.json is not valid JSON');
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new ReleaseError('the tarball\'s package.json is not an object');
  return pkg;
}

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9._-]*)';
const REPO = '[A-Za-z0-9._-]+?';
const TAIL = '(?:\\.git)?\\/?(?:[#?].*)?$';
const REPOSITORY_FORMS = [
  new RegExp(`^github:(${OWNER})\\/(${REPO})${TAIL}`, 'i'),
  new RegExp(`^(${OWNER})\\/(${REPO})${TAIL}`),
  new RegExp(`^git@github\\.com:(${OWNER})\\/(${REPO})${TAIL}`, 'i'),
  new RegExp(`^(?:git\\+)?(?:https?|git|ssh):\\/\\/(?:[^@/\\s]+@)?(?:www\\.)?github\\.com(?::\\d+)?\\/(${OWNER})\\/(${REPO})${TAIL}`, 'i'),
];

/** The `owner/repo` a package.json's `repository` names on GitHub, or null. Callers compare without case. */
function repositoryOf(pkg) {
  let repository = pkg && typeof pkg === 'object' ? pkg.repository : undefined;
  if (repository && typeof repository === 'object' && !Array.isArray(repository)) repository = repository.url;
  if (typeof repository !== 'string') return null;
  const text = repository.trim();
  for (const form of REPOSITORY_FORMS) {
    const m = form.exec(text);
    if (m) return `${m[1]}/${m[2]}`;
  }
  return null;
}

const NAME_PART = '[a-z0-9~-][a-z0-9._~-]*';
const NAME = new RegExp(`^(?:@${NAME_PART}\\/)?${NAME_PART}$`);

/** True for a name npm takes for a new package: lowercase, at most 214 characters, an optional `@scope/`, URL-safe. */
function npmName(name) {
  if (typeof name !== 'string' || name.length > 214 || !NAME.test(name)) return false;
  return !['node_modules', 'favicon.ico'].includes(name);
}

module.exports = { tarballFiles, readTarball, fileList, listDigest, packageJsonOf, repositoryOf, npmName, sha256, MAX_UNPACKED };
