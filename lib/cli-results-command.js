'use strict';

// `shipyard cli-results`: writes the results.json of a CLI candidate (docs/release-record.md, docs/release-cli.md) from what the
// build job found: the test run, the snapshot build and its smoke check, each as `name=pass|fail|skip`. A step that failed is
// written as `fail` and the file is still written, so the record shows HOLD; this command never judges. The build is the
// SHA-256 of the checksums.txt the build made, so the digest follows the files and not the commit. A CLI has no staging
// environment: its staging is the install smoke check on the built archive, so the build and staging digests are one.
//
// A Go library makes no files (docs/release-library.md): with `--source-digest` there is no checksums.txt and the digest is that of
// the commit, as it is for a build that failed. Its staging step is the build of its main consumer.
//
// `--out` is written only when everything checks out: a bad option or an unreadable checksums.txt is exit 2 and no file.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { readResults } = require('./record');

const USAGE = 'usage: shipyard cli-results --source <commit> (--checksums <checksums.txt> | --source-digest) --tests <name=pass,...> --steps <name=pass,...> --out <results.json> [--url <https run link>] [--skip-reasons <name=reason;name=reason>]';
const FLAGS = {
  '--source': 'source', '--checksums': 'checksums', '--tests': 'tests', '--steps': 'steps', '--out': 'out', '--url': 'url', '--skip-reasons': 'skipReasons',
};
const SWITCHES = { '--source-digest': 'sourceDigest' };
const STATUS = new Set(['pass', 'fail', 'skip']);

// `unit=pass,build=fail` as `[{ name, status }]`. A name is words (letters, digits, space, . _ -) so it names no secret.
function pairs(text, flag) {
  const rows = String(text || '').split(',').map((s) => s.trim()).filter(Boolean).map((item) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9 ._-]{0,60})=(pass|fail|skip)$/.exec(item);
    if (!m) throw new ReleaseError(`${flag} holds name=pass, name=fail or name=skip, comma-separated: ${JSON.stringify(item.slice(0, 40))} is not one`);
    return { name: m[1], status: m[2] };
  });
  if (!rows.length) throw new ReleaseError(`${flag} names at least one`);
  return rows;
}

// `npm test=no test script in package.json;lint=none` as `{ name: reason }`. Each name is a row of `rows` that is `skip` (a skip with no
// reason holds the release, a reason for a row that did not skip is a mistake), each reason one line of plain text.
function skipReasons(text, rows) {
  const reasons = {};
  for (const item of String(text).split(';').map((s) => s.trim()).filter(Boolean)) {
    const eq = item.indexOf('=');
    const name = eq === -1 ? item : item.slice(0, eq).trim();
    const reason = eq === -1 ? '' : item.slice(eq + 1).trim();
    const shown = JSON.stringify(name.slice(0, 40));
    if (!reason) throw new ReleaseError(`--skip-reasons holds name=reason, ';'-separated: ${shown} has no reason`);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(reason)) throw new ReleaseError(`the --skip-reasons reason of ${shown} must be one line of plain text`);
    const named = rows.filter((r) => r.name === name);
    if (!named.length) throw new ReleaseError(`--skip-reasons names ${shown}, which is not a --tests or --steps row`);
    if (named.some((r) => r.status !== 'skip')) throw new ReleaseError(`--skip-reasons gives a reason for ${shown}, which is not a skipped row`);
    if (Object.hasOwn(reasons, name)) throw new ReleaseError(`--skip-reasons names ${shown} twice`);
    reasons[name] = reason;
  }
  if (!Object.keys(reasons).length) throw new ReleaseError('--skip-reasons names at least one');
  return reasons;
}

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, {}, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const source = need(opts, 'source', '--source');
    if (!/^[0-9a-f]{40}$/.test(source)) throw new ReleaseError('--source must be a full 40-character commit id');
    const tests = pairs(need(opts, 'tests', '--tests'), '--tests');
    const steps = pairs(need(opts, 'steps', '--steps'), '--steps');
    // A build that failed made no checksums. Its digest is then that of the commit it was meant to build, and only a result that
    // says `fail` may have one: a green result with no files is a job that could not run, never a results file.
    const failed = [...tests, ...steps].some((r) => r.status === 'fail');
    if (opts.sourceDigest && opts.checksums) throw new ReleaseError('--source-digest and --checksums each name the digest: give one');
    let bytes;
    try {
      if (opts.sourceDigest) {
        bytes = Buffer.from(source);
      } else {
        bytes = fs.readFileSync(need(opts, 'checksums', '--checksums'));
        if (!bytes.length) throw Object.assign(new Error('empty'), { code: 'EMPTY' });
      }
    } catch (e) {
      if (!failed) throw new ReleaseError(`cannot read the checksums at ${opts.checksums}: ${e.code === 'EMPTY' ? 'the file is empty, the build made no files' : e.code || e.message}`);
      bytes = Buffer.from(source);
    }
    const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    const url = opts.url ? { url: opts.url } : {};
    const reasons = opts.skipReasons === undefined ? {} : { skipReasons: skipReasons(opts.skipReasons, [...tests, ...steps]) };
    const results = {
      format: 1,
      build: { digest, source },
      tests: tests.map((t) => ({ ...t, ...url })),
      staging: { digest, steps: steps.map((s) => ({ ...s, ...url })) },
      ...reasons,
    };
    readResults(results); // the record's own check, so a file this writes is one the record reads
    const file = need(opts, 'out', '--out');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
    out.write(`Wrote ${file}: ${tests.map((t) => `${t.name} ${t.status}`).concat(steps.map((s) => `${s.name} ${s.status}`)).join(', ')}.\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    out.write(`::error title=CLI results::${escapeData(e.message)}\n`);
    err.write(`shipyard cli-results: ${e.message}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
