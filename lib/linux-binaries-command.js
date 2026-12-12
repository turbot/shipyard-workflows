'use strict';

// `shipyard linux-binaries`: the step of a Go CLI's ship job, and of its candidate build, that holds the binaries goreleaser built to
// the limits the repo declares (lib/linux-binaries.js says what it reads). It runs only when the repo declares a limit.
//
//   shipyard linux-binaries --repo <checkout> [--dist dist] [--max-glibc 2.28] [--max-glibcxx 3.4.25] [--go-mod go.mod] [--linux-optional]
//
// Exit 0: every binary is within the limits and reports the pinned Go version. Exit 1: a binary is not, and each problem is printed
// as an `::error` line naming the binary and the versions. Exit 2: the check could not run (no artifacts.json, no readelf), which
// never counts as a pass. Exit 3, only with --linux-optional (a build that is one of several environments): every binary reports the
// pinned Go version and the build made no Linux binary (a macOS build), so there was no glibc to read; the job that merges the
// builds then checks that another environment built one.

const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { escapeData } = require('./changelog-line-command');
const { checkBinaries, CheckError } = require('./linux-binaries');

const USAGE = 'usage: shipyard linux-binaries --repo <checkout> [--dist <folder, default dist>] [--max-glibc <version>] [--max-glibcxx <version>] [--go-mod <file, default go.mod>] [--linux-optional]';
const FLAGS = {
  '--repo': 'repo', '--dist': 'dist', '--max-glibc': 'glibc', '--max-glibcxx': 'glibcxx', '--go-mod': 'goMod',
};
const SWITCHES = { '--linux-optional': 'linuxOptional' };
const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { dist: 'dist', goMod: 'go.mod' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const repo = need(opts, 'repo', '--repo');
    for (const [flag, key] of [['--dist', 'dist'], ['--go-mod', 'goMod']]) {
      const value = opts[key];
      if (!PLAIN_PATH.test(value) || value.startsWith('/') || value.startsWith('-') || value.includes('..')) {
        throw new ReleaseError(`${flag} is a path inside the checkout, with letters, digits, dot, underscore, hyphen and slash only`);
      }
    }
    const result = await checkBinaries({
      repo, dist: opts.dist, goMod: opts.goMod, limits: { glibc: opts.glibc || '', glibcxx: opts.glibcxx || '' }, linuxOptional: opts.linuxOptional === true, exec: io.exec,
    });
    for (const problem of result.problems) out.write(`::error title=Linux binaries::${escapeData(problem)}\n`);
    if (result.problems.length) {
      err.write(`shipyard linux-binaries: ${result.problems.length} problem${result.problems.length === 1 ? '' : 's'} in ${result.checked} binaries\n`);
      return 1;
    }
    if (!result.linux && opts.linuxOptional) {
      out.write(`::notice title=Linux binaries::this build made no Linux binary, and its ${result.checked} binaries report the Go version the repo pins.\n`);
      return 3;
    }
    out.write(`::notice title=Linux binaries::${result.checked} binaries are within the limits and report the Go version the repo pins.\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError || e instanceof CheckError)) throw e;
    out.write(`::error title=Linux binaries::${escapeData(e.message)}\n`);
    err.write(`shipyard linux-binaries: ${e.message}\n`);
    if (/^(unexpected argument|unknown option)/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

module.exports = { run, USAGE };
