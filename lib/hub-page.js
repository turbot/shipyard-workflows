'use strict';

// The changelog page of a hub plugin release (`shipyard hub-announce`): which site a plugin family's pages go to, the page's
// path, title and front matter, a check that no page for the release is already anywhere under the site's changelog folder (the
// hand-written ones included), and the page's PR through the same `openPage` a CLI release's page goes through. Reads GitHub
// only: the plugin's `docs/index.md` is read through the contents API and parsed as data, never run.

const YAML = require('../vendor/yaml');
const { ReleaseError, Refusal } = require('./release-git');
const { show } = require('./tag');
const { formatOf, headlineOf } = require('./prep-format');
const { parseTargets, openPage, pagePath } = require('./announce');

const PREFIX = /^[a-z0-9][a-z0-9-]*-$/;
const REPO = /^[^/\s:]+\/[^/\s:]+$/;
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAME = 80;
const FRONT_BLOCK = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

// ---------------------------------------------------------------------------
// The site map: which site and folder a plugin family's pages go to

/**
 * The caller's site map as text, one line per plugin family: `<repo-name prefix> <owner>/<site>:<folder>/`. Blank lines and lines
 * starting `#` are skipped. A malformed line or a repeated prefix is a Refusal naming the line. An empty text is an empty map.
 * Returns `[{ prefix, site, owner, name, folder }]`: `name` is the site repo's own name.
 */
function parseSiteMap(text) {
  const map = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const where = `site-map line ${i + 1} (${show(line, 80)})`;
    const m = /^(\S+)[ \t]+(\S+)$/.exec(line);
    if (!m) throw new Refusal(`${where} is not "<repo-name prefix> <owner>/<site>:<folder>/"`);
    const [, prefix, target] = m;
    if (!PREFIX.test(prefix)) throw new Refusal(`${where}: ${show(prefix, 40)} is not a repo-name prefix (lower-case letters, digits and -, ending in -)`);
    const parts = /^([^:]+):(.+)$/.exec(target);
    if (!parts || !REPO.test(parts[1])) throw new Refusal(`${where}: ${show(target, 80)} is not <owner>/<site>:<folder>/`);
    let folder;
    try {
      [{ folder }] = parseTargets(target);
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      throw new Refusal(`${where}: ${show(target, 80)} is not <owner>/<site>:<folder>/, a site repo and the folder of its changelog pages`);
    }
    if (map.some((x) => x.prefix === prefix)) throw new Refusal(`${where} repeats the prefix ${show(prefix, 40)}`);
    const [owner, name] = parts[1].split('/');
    map.push({
      prefix, site: parts[1], owner, name, folder,
    });
  });
  return map;
}

/**
 * The site and folder for a plugin repo (`steampipe-plugin-aws`, or `<owner>/steampipe-plugin-aws`): the line with the longest
 * prefix the repo's name starts with. `name` is the rest of the repo's name (`aws`). Null when no line matches or nothing is left.
 */
function siteFor(map, repoName) {
  const own = String(repoName).split('/').pop();
  let best = null;
  for (const line of map) if (own.startsWith(line.prefix) && (!best || line.prefix.length > best.prefix.length)) best = line;
  if (!best) return null;
  const name = own.slice(best.prefix.length);
  if (!PLUGIN_NAME.test(name)) return null;
  return { site: best.site, folder: best.folder, name };
}

// ---------------------------------------------------------------------------
// The title

const upperFirst = (name) => name.charAt(0).toUpperCase() + name.slice(1);

// The front matter block of a page's text, as text, or null.
const frontBlockOf = (text) => {
  const m = FRONT_BLOCK.exec(String(text));
  return m ? m[1] : null;
};

/**
 * What the plugin calls itself: the `display_name` in the front matter of its `docs/index.md` at `sha`, read as data. A missing
 * file, no front matter, a file that does not parse, or a value that is not one line of 1 to 80 characters gives `name` with its
 * first letter in upper case. A GitHub failure other than a missing file is thrown.
 */
async function displayNameOf({
  github, repo, sha, name,
}) {
  const fallback = upperFirst(name);
  const text = await github.getFileText(repo, 'docs/index.md', sha);
  if (text === null || text === undefined) return fallback;
  const block = frontBlockOf(text);
  if (block === null) return fallback;
  let doc;
  try {
    doc = YAML.parse(block, { version: '1.2', maxAliasCount: 20 });
  } catch {
    return fallback;
  }
  const value = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.display_name : undefined;
  if (typeof value !== 'string') return fallback;
  const one = value.trim();
  if (!one || one.length > MAX_NAME || /[\u0000-\u001f\u007f\u2028\u2029]/.test(one)) return fallback;
  return one;
}

const versionOf = (release) => release.parts.join('.');

/**
 * The page's title: `<Name> plugin v<version> - <main point>`. The main point is a format-4 release's headline, else the text
 * after the first ` - ` of the notes' title as cut (format 3); with none, the title is `<Name> plugin v<version>`.
 */
function pageTitle({ displayName, release, notes }) {
  const head = `${displayName} plugin v${versionOf(release)}`;
  const prep = release.inputs && release.inputs.prep;
  let point = formatOf(prep) === 4 ? headlineOf(prep) : null;
  if (!point && notes && typeof notes.title === 'string') {
    const at = notes.title.indexOf(' - ');
    if (at >= 0) point = notes.title.slice(at + 3).trim();
  }
  return point ? `${head} - ${point}` : head;
}

// ---------------------------------------------------------------------------
// The page

const permalinkOf = (name, release) => `turbot-${name}-plugin-v${release.parts.join('-')}`;

/**
 * The `page` setting `openPage` takes for a plugin's page: the site, its base branch, the path under the folder and the four
 * front matter fields, in order. `permalink(release)` is the permalink the page carries.
 */
function pluginPage({
  name, folder, site, base,
}) {
  return {
    repo: site,
    base,
    path: `${folder}turbot-${name}-plugin-v{dashed}.md`,
    frontMatter: {
      title: '{title}', publishedAt: '{date}', permalink: `turbot-${name}-plugin-v{dashed}`, tags: 'plugin',
    },
    permalink: (release) => permalinkOf(name, release),
  };
}

// Whether a page's file name (less its extension) is the permalink's: the permalink itself, or one after a date or a number.
const nameMatches = (file, permalink) => {
  const stem = file.replace(/\.mdx?$/, '');
  return stem === permalink || stem.endsWith(`-${permalink}`) || stem.endsWith(`_${permalink}`);
};

// Whether a page's front matter names the permalink: `permalink:` is it, or a path that ends with it.
const frontMatches = (text, permalink) => {
  const block = frontBlockOf(text);
  if (block === null) return false;
  const m = /^permalink[ \t]*:[ \t]*(.*?)[ \t]*$/m.exec(block);
  if (!m) return false;
  const value = m[1].replace(/^(["'])(.*)\1$/, '$2').trim();
  return value === permalink || value.endsWith(`/${permalink}`);
};

/**
 * The path of a page that already has the release's permalink anywhere under the site's changelog folder, or null. The folder's
 * tree is read at the base branch's tip and walked one level at a time, every subfolder included. A Markdown file matches by its
 * name (the permalink, or a date or number and then the permalink) or, when its name holds the dashed version, by the permalink in
 * its front matter. A base branch or folder the site lacks is a Refusal: the site-map line is wrong.
 */
async function findPermalink({
  github, site, base, folder, permalink, dashed,
}) {
  const tip = await github.branchTip(site, base);
  if (!tip) throw new Refusal(`${site} has no branch ${show(base, 40)}: the site-map line for it is wrong`);
  let tree = (await github.getCommit(site, tip)).tree;
  for (const segment of folder.split('/').filter(Boolean)) {
    const found = (await github.getTree(site, tree)).find((e) => e.name === segment && e.type === 'tree');
    if (!found) throw new Refusal(`${site} has no folder ${show(folder, 80)} on ${base}: the site-map line for it is wrong`);
    tree = found.sha;
  }
  const todo = [{ sha: tree, prefix: folder }];
  while (todo.length) {
    const { sha, prefix } = todo.shift();
    for (const e of await github.getTree(site, sha)) {
      if (e.type === 'tree') { todo.push({ sha: e.sha, prefix: `${prefix}${e.name}/` }); continue; }
      if (e.type !== 'blob' || !/\.mdx?$/.test(e.name)) continue;
      const file = `${prefix}${e.name}`;
      if (nameMatches(e.name, permalink)) return file;
      if (dashed && e.name.includes(dashed)) {
        const page = await github.getFile(site, file, tip);
        if (page && frontMatches(page.text, permalink)) return file;
      }
    }
  }
  return null;
}

/**
 * Writes a plugin release's changelog page into its site as a PR the release App merges, unless a page with the release's
 * permalink is already under the site's changelog folder (then nothing is read from the plugin and nothing is written).
 * `github` is the client for the site; `readGithub` (default `github`) reads the plugin's `docs/index.md` at `sha`, the commit
 * the tag names. Returns `{ status: 'exists' | 'done', message, path }`.
 */
async function writePluginPage({
  github, readGithub, repo, site, base, folder, name, release, notes, date, prNumber, sha,
}) {
  const page = pluginPage({
    name, folder, site, base,
  });
  const permalink = page.permalink(release);
  const found = await findPermalink({
    github, site, base, folder, permalink, dashed: release.parts.join('-'),
  });
  if (found) return { status: 'exists', message: `${site} already has a page for ${permalink} (${show(found, 100)}): nothing to do.`, path: found };
  const displayName = await displayNameOf({
    github: readGithub || github, repo, sha, name,
  });
  const title = pageTitle({ displayName, release, notes });
  const result = await openPage({
    github, repo, release, notes: { ...notes, title }, page, date, prNumber,
  });
  return { status: 'done', message: result.message, path: pagePath(page.path, release) };
}

module.exports = {
  parseSiteMap, siteFor, displayNameOf, pageTitle, pluginPage, permalinkOf, findPermalink, writePluginPage,
};
