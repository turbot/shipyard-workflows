'use strict';

// `shipyard terraform-files`: checks a Terraform provider's build against the names registry.terraform.io reads (lib/terraform-provider.js)
// and, with `--out`, copies the files the Release carries there: each zip, the manifest and the SHA256SUMS. goreleaser lists the repo's
// `terraform-registry-manifest.json` in the SHA256SUMS under its Registry name (its `checksum.extra_files`) but never copies it into
// dist/, so `--manifest` names that file, and it is checked and copied under the Registry name. The build job of
// terraform-provider-ship.yml runs it at the merge, and the candidate on its snapshot. Exit 1 when the build is not what the Registry
// takes, naming each problem; 2 for a bad option or a folder that cannot be read.

const fs = require('node:fs');
const path = require('node:path');
const { escapeData } = require('./changelog-line-command');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions, need } = require('./release-args');
const { checkRegistryFiles, registryNames } = require('./terraform-provider');

const USAGE = 'usage: shipyard terraform-files --dist <goreleaser dist folder> --name <terraform-provider-<type>> --version <X.Y.Z> [--manifest <terraform-registry-manifest.json>] [--out <folder>]';
const FLAGS = {
  '--dist': 'dist', '--name': 'name', '--version': 'version', '--manifest': 'manifest', '--out': 'out',
};

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n`);
      return 0;
    }
    const dist = need(opts, 'dist', '--dist');
    let files;
    try {
      files = fs.readdirSync(dist, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    } catch (e) {
      throw new ReleaseError(`cannot read the build folder ${dist}: ${e.code || e.message}`);
    }
    const name = need(opts, 'name', '--name');
    const version = String(need(opts, 'version', '--version')).replace(/^v/, '');
    // Where each file is read from: dist/, but the manifest from the repo's file when `--manifest` names one that exists. A
    // missing one is left out, and the check names it.
    const from = new Map(files.map((f) => [f, path.join(dist, f)]));
    if (opts.manifest && fs.existsSync(opts.manifest)) {
      if (!fs.statSync(opts.manifest).isFile()) throw new ReleaseError(`${opts.manifest} is not a file`);
      from.set(registryNames(name, version).manifest, opts.manifest);
    }
    const { problems, release, targets } = checkRegistryFiles({
      name,
      version,
      files: [...from.keys()],
      read: (f) => fs.readFileSync(from.get(f)),
    });
    if (problems.length) throw new Refusal(`the build is not a release the Terraform Registry takes: ${problems.join('; ')}`);
    if (opts.out) {
      fs.mkdirSync(opts.out, { recursive: true });
      for (const f of release) fs.copyFileSync(from.get(f), path.join(opts.out, f));
    }
    out.write(`${release.length} files for ${targets.length} target${targets.length === 1 ? '' : 's'} (${targets.join(', ')}):\n${release.map((f) => `  ${f}`).join('\n')}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    out.write(`::error title=Terraform provider files::${escapeData(e.message)}\n`);
    err.write(`shipyard terraform-files: ${e.message}\n`);
    return e instanceof Refusal ? 1 : 2;
  }
}

module.exports = { run, USAGE };
