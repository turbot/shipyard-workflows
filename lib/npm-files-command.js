'use strict';

// `shipyard npm-files`: the file list and digest of a packed npm package (README § An npm package). The digest follows the
// files users install and never the tarball's own bytes, which gzip, tar and npm may change between the candidate and the ship.
// `--expect` is the ship's check that the build it made is the build the record approved: exit 1 when the digests differ.
// A bad option or a tarball that cannot be read or is refused is exit 2.

const fs = require('node:fs');
const path = require('node:path');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { tarballFiles, fileList, listDigest } = require('./npm-package');

const USAGE = 'usage: shipyard npm-files --tarball <package.tgz> [--out <file-list>] [--expect <sha256:...>]';
const FLAGS = { '--tarball': 'tarball', '--out': 'out', '--expect': 'expect' };

function readTarballFile(file) {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    throw new ReleaseError(`cannot read the tarball at ${file}: ${e.code || e.message}`);
  }
}

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const tarball = need(opts, 'tarball', '--tarball');
    if (opts.expect !== undefined && !/^sha256:[0-9a-f]{64}$/.test(opts.expect)) throw new ReleaseError('--expect must be sha256: and 64 hex digits');
    const text = fileList(tarballFiles(readTarballFile(tarball)));
    const digest = listDigest(text);
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, text);
    }
    if (opts.expect && opts.expect !== digest) {
      throw new Refusal(`the build is not the build the record approved: the files of ${tarball} have the digest ${digest}, and the record approved ${opts.expect}`);
    }
    out.write(`${digest}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    out.write(`::error title=npm files::${escapeData(e.message)}\n`);
    err.write(`shipyard npm-files: ${e.message}\n`);
    return e instanceof Refusal ? 1 : 2;
  }
}

module.exports = { run, USAGE };
