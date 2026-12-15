'use strict';

// Where a hub plugin's release PR is asked about (docs/release-hub.md, "The Slack ask"): the caller's channel map, as text, one line
// per plugin family, `<repo-name prefix> <channel>`. The ask runs from turbot/shipyard (`shipyard hub-ask`), so the channel is an input
// of its caller and the plugin's own config names none. Pure: no network, no files.

const { Refusal } = require('./release-git');
const { show } = require('./tag');
const { CHANNEL } = require('./ask');

const PREFIX = /^[a-z0-9][a-z0-9-]*-$/;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The caller's channel map as text. Blank lines and lines starting `#` are skipped (a channel's own `#` comes after its prefix, so a
 * line that starts with one is a comment). A malformed line, a channel that is not a Slack channel id or name, or a repeated prefix is a Refusal
 * naming the line. An empty text is an empty map. Returns `[{ prefix, channel }]`.
 */
function parseAskChannels(text) {
  const map = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const where = `ask-channels line ${i + 1} (${show(line, 80)})`;
    const m = /^(\S+)[ \t]+(\S+)$/.exec(line);
    if (!m) throw new Refusal(`${where} is not "<repo-name prefix> <channel>"`);
    const [, prefix, channel] = m;
    if (!PREFIX.test(prefix)) throw new Refusal(`${where}: ${show(prefix, 40)} is not a repo-name prefix (lower-case letters, digits and -, ending in -)`);
    if (!CHANNEL.test(channel)) throw new Refusal(`${where}: ${show(channel, 40)} is not a Slack channel id or name`);
    if (map.some((x) => x.prefix === prefix)) throw new Refusal(`${where} repeats the prefix ${show(prefix, 40)}`);
    map.push({ prefix, channel });
  });
  return map;
}

/**
 * The channel for a plugin repo (`steampipe-plugin-aws`, or `<owner>/steampipe-plugin-aws`): the line with the longest prefix the
 * repo's name starts with, as long as a plugin's name is left after it. Null when no line matches.
 */
function channelFor(map, repoName) {
  const own = String(repoName).split('/').pop();
  let best = null;
  for (const line of map) if (own.startsWith(line.prefix) && (!best || line.prefix.length > best.prefix.length)) best = line;
  if (!best || !PLUGIN_NAME.test(own.slice(best.prefix.length))) return null;
  return best.channel;
}

module.exports = { parseAskChannels, channelFor };
