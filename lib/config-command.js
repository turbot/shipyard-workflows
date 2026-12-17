'use strict';

// `shipyard config-check <file> [--strict]`: read a `.github/shipyard.yml` with the one validator (lib/config.js)
// and print what it finds. Exit 0 when the file has no error (warnings are printed), 1 when it has one, 2 when
// the check could not run (no file, a bad option). `--strict` is how the check on a PR that changes the file
// reads it: an unknown key is then an error too. With `--strict`, beside a `.github/shipyard.yml`, it also reads the
// repo's `.claude/fleet/fleet.json` and warns when that file declares no `releasePr`: the fleet then opens no release PR.

const fs = require('node:fs');
const path = require('node:path');
const { parseConfig } = require('./config');
const { isHubKind } = require('./kinds');

const USAGE = 'usage: shipyard config-check <file> [--strict]';

// A line stays one line, and a workflow command (`::error::`) is never started by the file's own text.
const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :');

// The fleet's release-PR declaration, `.claude/fleet/fleet.json`, sits at the repo root, beside `.github`. Shipyard can see it
// only when the file checked is a repo's own `.github/<file>`; any other path says nothing about a repo, so nothing is checked.
// Returns the warning, or null when `releasePr` is there (or the layout is not a repo's).
function releasePrWarning(file, readFile) {
  const dir = path.dirname(path.resolve(file));
  if (path.basename(dir) !== '.github') return null;
  const fleet = path.join(path.dirname(dir), '.claude', 'fleet', 'fleet.json');
  const fix = 'Add "releasePr": {"workflow": "shipyard-release.yml", "base": "main", "via": "router", "autoMerge": true} on the work branch (docs/release-apps.md, "Before a repo\'s first cut").';
  let parsed;
  try {
    parsed = JSON.parse(readFile(fleet, 'utf8'));
  } catch (e) {
    const why = e instanceof SyntaxError ? 'is not valid JSON' : e.code === 'ENOENT' ? 'is not there' : `cannot be read (${e.code || e.message})`;
    return `${fleet} ${why}, so it declares no releasePr block and the fleet opens no release PR for this repo. ${fix}`;
  }
  const block = parsed && typeof parsed === 'object' ? parsed.releasePr : undefined;
  if (block && typeof block === 'object' && !Array.isArray(block)) return null;
  return `${fleet} has no releasePr block, so the fleet opens no release PR for this repo. ${fix}`;
}

async function run(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const readFile = io.readFile || fs.readFileSync;
  const files = [];
  let strict = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      out.write(`${USAGE}\n\nChecks a .github/shipyard.yml. Exit 0: no error. Exit 1: an error (an unknown key too, with --strict, which also warns when the repo's .claude/fleet/fleet.json has no releasePr). Exit 2: the check could not run.\n`);
      return 0;
    }
    if (arg === '--strict') strict = true;
    else if (arg.startsWith('--')) {
      err.write(`shipyard config-check: unknown option ${oneLine(arg)}\n${USAGE}\n`);
      return 2;
    } else files.push(arg);
  }
  if (files.length !== 1) {
    err.write(`shipyard config-check: give one file\n${USAGE}\n`);
    return 2;
  }
  let text;
  try {
    text = readFile(files[0], 'utf8');
  } catch (e) {
    err.write(`shipyard config-check: cannot read ${oneLine(files[0])}: ${e.code || e.message}\n`);
    return 2;
  }
  const { config, warnings, errors } = parseConfig(text, { strict });
  // `announceAfterShip` holds the announcement until test-shipped.yml passes: with no such workflow beside the file it does nothing.
  if (config && config.announceAfterShip === true && isHubKind(config.kind)) {
    warnings.push(`announceAfterShip has no effect for kind ${config.kind}: its announcement is the hub's, and it runs no test-shipped.yml. Remove the key.`);
  } else if (config && config.announceAfterShip === true) {
    const shipped = path.join(path.dirname(files[0]), 'workflows', 'test-shipped.yml');
    let held = true;
    try {
      readFile(shipped, 'utf8');
    } catch {
      held = false;
    }
    if (!held) warnings.push(`announceAfterShip has no effect: there is no ${shipped}, so each release is announced from its tag, as without the key. Add the workflow, or remove the key.`);
  }
  if (strict) {
    const missingReleasePr = releasePrWarning(files[0], readFile);
    if (missingReleasePr) warnings.push(missingReleasePr);
  }
  for (const w of warnings) out.write(`warning: ${oneLine(w)}\n`);
  for (const e of errors) out.write(`error: ${oneLine(e)}\n`);
  if (errors.length) {
    out.write(`${oneLine(files[0])}: ${errors.length} error${errors.length === 1 ? '' : 's'}${warnings.length ? `, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}\n`);
    return 1;
  }
  out.write(`${oneLine(files[0])}: ok, kind ${config.kind}${warnings.length ? `, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}\n`);
  return 0;
}

module.exports = { run, USAGE };
