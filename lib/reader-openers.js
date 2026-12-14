'use strict';

// The accounts a command that reads a release PR trusts to have opened it, read as `shipyard tag` reads them (lib/openers.js
// says which they are). One function, so `tag`, `release-version` and `merge-back` cannot disagree about the same PR: a PR the
// tag accepts is one the ship job and the merge-back accept.
//
//   const openers = await openersAt({ github, repo, ref: commit, logins: list(opts.automationLogins), ids: opts.automationIds, warn });

const { loadReaderConfig, settingsOf } = require('./reader-config');
const { openersFor, parseIds } = require('./openers');

const COMMIT = /^[0-9a-f]{40}$/;
const stderr = (line) => process.stderr.write(`${line}\n`);
const textList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);

/**
 * The accounts trusted to open a release PR, from the repo's config at `ref`, the commit the event names. On
 * `.github/shipyard.yml`: the built-in accounts alone, and a login or ID the caller still names is ignored with one warning. On
 * `.github/release.json` or no file: exactly the accounts the caller names, or the built-in ones when it names none. A `ref`
 * that is not a full commit id reads no config, so the caller's flags decide.
 * @param {{github: object, repo: string, ref?: string|null, area?: string, defaultBranch?: string,
 *   logins?: string[]|string, ids?: Array<number|string>|string, warn?: (line: string) => void}} o
 * @returns {Promise<{ids: number[], logins: string[]}>}
 */
async function openersAt({
  github, repo, ref, area, defaultBranch, logins = [], ids = [], warn = stderr,
}) {
  const loaded = COMMIT.test(String(ref || '')) ? await loadReaderConfig({ github, repo, ref }, { warn }) : { file: null, config: {}, warnings: [] };
  const settings = await settingsOf(loaded, {
    repo, area, defaultBranch, github, warn,
  });
  return openersFor({
    settings, logins: textList(logins), ids: parseIds(ids), warn,
  });
}

module.exports = { openersAt };
