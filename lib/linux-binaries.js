'use strict';

// The check of a Go CLI's binaries before a release is published (docs/release-cli.md, "The Linux limit"). A repo declares the newest
// glibc and GLIBCXX its Linux binaries may need (`build.glibc` and `build.glibcxx` in `.github/shipyard.yml`), and this reads each
// binary goreleaser built, from the `dist/artifacts.json` it wrote:
//
//   - a Linux binary's version needs, from `readelf -V` (the `.gnu.version_r` section). One that needs a GLIBC or GLIBCXX version
//     above the limit is a problem, named with the binary and the versions. A static binary needs none.
//   - every binary's Go version, from `go version -m`. One that is not the version go.mod's `toolchain` line pins is a problem,
//     naming both versions. A go.mod with no `toolchain` line pins nothing, which is a problem of its own: the `go` line alone lets
//     the toolchain pick a version nobody chose.
//
// Nothing is run through a shell: each tool gets its arguments as a list. A tool that cannot run, or whose answer cannot be read,
// stops the check (`CheckError`), never passes it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

class CheckError extends Error {}

const VERSION = /^\d+(?:\.\d+){1,3}$/;
const LIBS = ['GLIBC', 'GLIBCXX'];

// -1, 0 or 1: dotted numbers compared part by part, so 2.9 is below 2.28 and 2.2.5 below 2.28.
function compareVersions(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// What `readelf -V` prints under "Version needs section": a line `Name: GLIBC_2.34  Flags: none  Version: 5` for each version of a
// library the binary needs. The other sections of the output (symbol versions, definitions) are left out: only a need counts.
function versionNeeds(text) {
  const needs = [];
  let inside = false;
  for (const line of String(text).split('\n')) {
    if (/^Version needs section\b/.test(line)) inside = true;
    else if (/^\S.*\bsection\b/.test(line)) inside = false;
    else if (inside) {
      const m = /\bName:\s+(GLIBCXX|GLIBC)_(\d+(?:\.\d+)*)\b/.exec(line);
      if (m) needs.push({ lib: m[1], version: m[2] });
    }
  }
  return needs;
}

// `go version -m <file>` starts with `<file>: go1.26.1` (and may add experiments after the version).
function goVersionOf(text) {
  const m = /^[^\n]*?:\s+(go\d+(?:\.\d+)*(?:rc\d+|beta\d+)?)(?:\s|$)/m.exec(String(text));
  return m ? m[1] : null;
}

// The Go version a go.mod pins: its `toolchain` line (`toolchain go1.26.3`), the one setup-go installs. Null when it has none.
function pinnedGo(goMod) {
  for (const line of String(goMod).split('\n')) {
    const m = /^\s*toolchain\s+(go\d+(?:\.\d+)*(?:rc\d+|beta\d+)?)\s*(?:\/\/.*)?$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

// The binaries goreleaser built: each `Binary` artifact of dist/artifacts.json, with its OS and architecture and its path.
function binariesOf(artifacts) {
  if (!Array.isArray(artifacts)) throw new CheckError('dist/artifacts.json is not a list of artifacts');
  return artifacts
    .filter((a) => a && a.type === 'Binary' && typeof a.path === 'string' && a.path)
    .map((a) => ({
      name: String(a.name || path.basename(a.path)), path: a.path, goos: String(a.goos || ''), goarch: String(a.goarch || ''),
    }));
}

// What the check runs: the tool and its arguments. The answer is its text, or a rejection with its error. It runs in the temp folder,
// never beside the repo's go.mod, whose `toolchain` line must not make the go command look for another Go.
function runTool(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      cwd: os.tmpdir(), timeout: 60000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', GOTOOLCHAIN: 'local' },
    }, (error, stdout, stderr) => {
      if (error) reject(new CheckError(`${file} could not read ${path.basename(args[args.length - 1])}: ${String(stderr || error.message).trim().split('\n')[0].slice(0, 200)}`));
      else resolve(String(stdout));
    });
  });
}

// `limits` is `{ glibc, glibcxx }`, each a version or empty (not checked). Returns `{ checked, linux, problems }`: how many binaries
// were read, how many of them are Linux binaries, and one sentence for each thing wrong. Throws a CheckError for what stops the check.
// `linuxOptional` is for one of several build environments (docs/release-cli.md, "A build environment for each OS"): a macOS
// environment builds no Linux binary, so none is no problem here, and the job that merges the builds checks that another one built one.
async function checkBinaries({
  repo, dist = 'dist', limits = {}, goMod = 'go.mod', linuxOptional = false, exec = runTool,
}) {
  const root = path.resolve(repo);
  for (const [key, value] of Object.entries(limits)) {
    if (value && !VERSION.test(value)) throw new CheckError(`the ${key} limit is a version such as 2.28, not ${JSON.stringify(String(value).slice(0, 40))}`);
  }
  const limited = { GLIBC: limits.glibc || '', GLIBCXX: limits.glibcxx || '' };

  let artifacts;
  try {
    artifacts = JSON.parse(fs.readFileSync(path.join(root, dist, 'artifacts.json'), 'utf8'));
  } catch (e) {
    throw new CheckError(`goreleaser left no readable ${dist}/artifacts.json, so there is no list of the binaries it built (${e.code || 'not valid JSON'})`);
  }
  const binaries = binariesOf(artifacts);

  let pin;
  try {
    pin = pinnedGo(fs.readFileSync(path.join(root, goMod), 'utf8'));
  } catch (e) {
    throw new CheckError(`${goMod} could not be read, so the Go version the repo pins is not known (${e.code || e.message})`);
  }

  const problems = [];
  if (!pin) problems.push(`${goMod} has no \`toolchain\` line, so the repo pins no Go version: add one such as \`toolchain go1.26.3\` (the \`go\` line alone lets the toolchain pick a version nobody chose)`);
  const linux = binaries.filter((b) => b.goos === 'linux');
  if (!linux.length && (limited.GLIBC || limited.GLIBCXX) && !linuxOptional) {
    problems.push(`a Linux limit is declared, and ${dist}/artifacts.json lists no Linux binary to hold it to`);
  }

  for (const b of binaries) {
    const file = path.resolve(root, b.path);
    const rel = path.relative(root, file);
    const where = `${b.name} (${b.goos || '?'} ${b.goarch || '?'}, ${rel})`;
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      problems.push(`${b.name}'s path is outside the checkout, so it was not read`);
      continue;
    }
    if (!fs.existsSync(file)) throw new CheckError(`${dist}/artifacts.json lists ${rel} and goreleaser left no such file`);

    if (b.goos === 'linux' && (limited.GLIBC || limited.GLIBCXX)) {
      const needs = versionNeeds(await exec('readelf', ['-V', file]));
      for (const lib of LIBS) {
        const limit = limited[lib];
        if (!limit) continue;
        const over = [...new Set(needs.filter((n) => n.lib === lib && compareVersions(n.version, limit) > 0).map((n) => n.version))]
          .sort((x, y) => compareVersions(y, x));
        if (over.length) problems.push(`${where} needs ${over.map((v) => `${lib}_${v}`).join(', ')}, and the limit is ${lib}_${limit}`);
      }
    }

    if (pin) {
      const reported = goVersionOf(await exec('go', ['version', '-m', file]));
      if (!reported) throw new CheckError(`go version -m said no Go version for ${rel}`);
      if (reported !== pin) problems.push(`${where} reports ${reported}, and the repo pins ${pin} (the toolchain line of ${goMod})`);
    }
  }
  return { checked: binaries.length, linux: linux.length, problems };
}

module.exports = {
  CheckError, checkBinaries, compareVersions, versionNeeds, goVersionOf, pinnedGo, binariesOf, VERSION,
};
