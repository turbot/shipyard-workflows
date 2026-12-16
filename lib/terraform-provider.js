'use strict';

// The files a Terraform provider's release carries, as registry.terraform.io reads them (README § A Terraform provider): one zip for each
// target, `<name>_<version>_<os>_<arch>.zip`; the manifest, `<name>_<version>_manifest.json`, made from the repo's
// `terraform-registry-manifest.json`; and `<name>_<version>_SHA256SUMS`, which lists the zips and the manifest and nothing else. The sign
// job adds `<name>_<version>_SHA256SUMS.sig`, a binary detached signature of the sums file. Pure: names and texts in, a list of problems out.

const crypto = require('node:crypto');

// The repo's name is the provider's (`terraform-provider-<type>`), and the Registry takes only these.
const PROVIDER_NAME = /^terraform-provider-[a-z0-9][a-z0-9-]*$/;
// What goreleaser writes for a release (1.2.3) and for a snapshot (1.2.4-SNAPSHOT-abc1234).
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;
const OS_ARCH = /^[a-z0-9]+_[a-z0-9]+$/;
const SUMS_LINE = /^([0-9a-f]{64}) [ *](.+)$/;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The names of a release's files.
 * @param {string} name     the provider's name, `terraform-provider-<type>`
 * @param {string} version  the version, no `v`
 */
function registryNames(name, version) {
  const base = `${name}_${version}`;
  return {
    sums: `${base}_SHA256SUMS`,
    sig: `${base}_SHA256SUMS.sig`,
    manifest: `${base}_manifest.json`,
    zip: new RegExp(`^${escapeRe(base)}_([a-z0-9]+_[a-z0-9]+)\\.zip$`),
  };
}

/**
 * What is wrong with a manifest's text, or null. The Registry reads `metadata.protocol_versions`; `version` is the manifest's format.
 * @param {string} text
 * @returns {string|null}
 */
function manifestProblem(text) {
  let doc;
  try {
    doc = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch (e) {
    return `does not parse as JSON (${String(e.message).slice(0, 120)})`;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'is not a JSON object';
  if (doc.version !== 1) return 'has no `"version": 1`';
  const versions = doc.metadata && doc.metadata.protocol_versions;
  if (!Array.isArray(versions) || !versions.length || !versions.every((v) => typeof v === 'string' && /^[0-9]+\.[0-9]+$/.test(v))) {
    return 'has no `metadata.protocol_versions`, a list such as ["6.0"]';
  }
  return null;
}

/**
 * Checks a built release against the Registry's names.
 *
 * @param {object} o
 * @param {string} o.name      the provider's name
 * @param {string} o.version   the version the build carries, no `v`
 * @param {string[]} o.files   the names in the build's folder (dist/), flat, with the manifest's Registry name when the repo has one
 * @param {(name: string) => Buffer} o.read  the bytes of one of them
 * @returns {{problems: string[], release: string[], targets: string[]}}  `release`, when there are no problems: the files the Release
 *   carries (the zips, the manifest and the sums file), in order of name; `targets`, each `<os>_<arch>`
 */
function checkRegistryFiles({
  name, version, files, read,
}) {
  const problems = [];
  if (!PROVIDER_NAME.test(String(name))) {
    return { problems: [`the repo's name, ${String(name).slice(0, 80)}, is not a provider's: the Registry takes terraform-provider-<type>, lower case`], release: [], targets: [] };
  }
  if (!VERSION.test(String(version))) {
    return { problems: [`the version ${String(version).slice(0, 80)} is not one goreleaser writes, such as 1.2.3`], release: [], targets: [] };
  }
  const names = registryNames(name, version);
  const have = new Set(files);
  const zips = files.filter((f) => names.zip.test(f)).sort();
  const targets = zips.map((f) => names.zip.exec(f)[1]).filter((t) => OS_ARCH.test(t));
  if (!have.has(names.sums)) problems.push(`the build made no ${names.sums}: set the goreleaser file's checksum name_template to "{{ .ProjectName }}_{{ .Version }}_SHA256SUMS"`);
  if (!have.has(names.manifest)) {
    problems.push(`the build has no ${names.manifest}: add terraform-registry-manifest.json to the repo's root, and to the goreleaser file's checksum extra_files and release extra_files, named "{{ .ProjectName }}_{{ .Version }}_manifest.json"`);
  } else {
    const why = manifestProblem(read(names.manifest));
    if (why) problems.push(`${names.manifest} ${why}`);
  }
  if (!zips.length) problems.push(`the build made no zip named ${name}_${version}_<os>_<arch>.zip: set the goreleaser file's archive to format zip, named "{{ .ProjectName }}_{{ .Version }}_{{ .Os }}_{{ .Arch }}"`);
  if (problems.length) return { problems, release: [], targets };

  // The sums file lists the zips and the manifest, once each, with their hashes, and nothing else.
  const want = new Set([...zips, names.manifest]);
  const listed = new Map();
  const lines = String(read(names.sums)).split('\n');
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) return;
    const m = SUMS_LINE.exec(line);
    if (!m) {
      problems.push(`line ${i + 1} of ${names.sums} is not a sha256sum line`);
      return;
    }
    const file = m[2];
    if (listed.has(file)) problems.push(`${names.sums} lists ${file.slice(0, 120)} twice`);
    else if (!want.has(file)) problems.push(`${names.sums} lists ${file.slice(0, 120)}, which is not a zip or the manifest of this release`);
    listed.set(file, m[1]);
  });
  for (const file of want) {
    if (!listed.has(file)) {
      problems.push(`${names.sums} does not list ${file}`);
      continue;
    }
    const hash = crypto.createHash('sha256').update(read(file)).digest('hex');
    if (hash !== listed.get(file)) problems.push(`${file} does not match its hash in ${names.sums}`);
  }
  if (problems.length) return { problems, release: [], targets };
  return { problems, release: [...want, names.sums].sort(), targets };
}

module.exports = {
  registryNames, manifestProblem, checkRegistryFiles, PROVIDER_NAME,
};
