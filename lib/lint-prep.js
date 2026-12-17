'use strict';

// The rules for a prep file, checked against the facts of its range. Pure: no network and
// no files. The command (lint-prep-command.js) reads both files.
//
// A problem never repeats the text it matched: the log of a public repo is public, and the
// match may be the very internal term, private link or path the rule keeps out.

const { validate, validatePrep, assertSupported } = require('./prep-schema');
const { describeRaise, callerNeedFlagId } = require('./contract');
const { parseTag } = require('./release-git');
const { apiProblems } = require('./go-api');
// The kinds of repo `.github/shipyard.yml` names (go-cli, service, ...), not the labels of the notes below.
const { KINDS: REPO_KINDS } = require('./config');

// The seven labels of the release notes, in the order they show: each item of the notes has one as its kind, and each PR's
// group is one of them or Internal. The one list every renderer and rule reads. The seventh, Infrastructure, is a change
// to how production runs that customers should not notice: only a private service with no changelog page may use it
// (`infrastructure-refused`).
const KINDS = ['Before you upgrade', 'Security', "What's new", 'Improvements', 'Bug fixes', 'Requirements', 'Infrastructure'];
const GROUPS = [...KINDS, 'Internal'];
const REPORT_MAX_WORDS = 300;

// The page a person approves reads in plain words: nothing above its folds holds a word of how Shipyard runs a
// release, in any case, as a whole word. The banned list is the issue's (#147); the public release notes are exempt,
// as their readers are the product's users. `ABOVE_FOLD_TERMS` is also checked against the tool's own fixed text.
const ABOVE_FOLD_TERMS = [
  'ship', 'hold', 'level', 'major', 'minor', 'patch', 'drove', 'independent', 'second approver', 'record', 'prep', 'facts',
  'cut', 'ship job', 'ship jobs', 'tag', 'merge back', 'digest', 'digests', 'job', 'jobs', 'run', 'workflow', 'workflows', 'step',
  'artifact', 'artifacts', 'input', 'pin', 'evidence', 'not judged', 'made or asked for', 'today',
];
// The words the safety answer may start with: the answer first.
const ANSWER_WORDS = ['no', 'not', 'unlikely', 'yes', 'likely', 'possibly', 'maybe', 'only', 'rarely', 'hardly'];
const HEADLINE_MAX_WORDS = 8;
// The Slack ask's paragraph: 15 to 70 words, starting with "This release".
const ASK_WORDS = [15, 70];
const ASK_START = /^This release\b/;
// What the refusal of a missing paragraph shows: a model in the words of a person asking a colleague.
const ASK_EXAMPLE = 'This release lets any report download as a spreadsheet, fixes the dates that showed the wrong day after midnight, '
  + 'and makes the search page load faster. Nothing is removed.';
// The safety answer, its line of why, each internal change and each change's label, in words.
const SAFETY_ANSWER_MAX_WORDS = 4;
const SAFETY_WHY_MAX_WORDS = 25;
const INTERNAL_MAX_WORDS = 12;
// What customers notice while the release goes out: one line.
const DURING_DEPLOY_MAX_WORDS = 15;
const LABEL_WORDS = [2, 4];
const ITEM_NAME_WORDS = [2, 4];
const ITEM_TEXT_MAX = 300;
// The kind of item that is a step for the reader, not a highlight, so it needs no name. Release notes and the post
// written before format 3 said "Before you update" for the same section, so a heading of either word is one.
const BEFORE_YOU_UPGRADE = 'Before you upgrade';
// The kind of item that is a change to how production runs: it may say customers notice nothing (`item-unseen` skips it).
const INFRASTRUCTURE = 'Infrastructure';
const isBeforeYouUpdate = (heading) => typeof heading === 'string' && /^before you (?:update|upgrade)$/i.test(heading.trim());
// An item of that kind says who must act and when, so its text starts with a condition: the #releases post shows
// it under "Action needed", to repos that follow `@v0` and are already on the new version when it appears.
const STEP_CONDITION = /^(?:if|when|before|once|only)\b/i;
// The top of the release PR's page as it renders: lines (a table's alignment row and a blank line are not lines a
// reader sees), the words of a paragraph or a bullet, and the words of a table cell.
const TOP_MAX_LINES = 25;
const PARAGRAPH_MAX_WORDS = 25;
const CELL_MAX_WORDS = 15;
// The header of a format-4 prep's table of changes, the approver's table in the top. Its rows have no cap and no part in the
// count of lines, and its last cell is the change's published text, held to the notes' own limit (`ITEM_TEXT_MAX`, for every
// kind but Before you upgrade, whose step has none) rather than a cell's.
const CHANGES_TABLE_HEADER = ['Kind', 'Name', 'Before', 'Now', 'What it says'];

// What else is not plain words above the folds: a PR or issue number, a commit, an HTML code such as `&#35;`, a
// config key (`report.prodPlan`, `tagPrefix`, `fleet_logins`) or code in backticks. A file path is `isFilePath`.
const NOT_PLAIN = [
  ['pr-number', /(?:^|[^\w&])#\d+\b/, 'a PR or issue number'],
  ['commit', /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/, 'a commit'],
  ['html-code', /&#?[A-Za-z0-9]+;/, 'an HTML code'],
  ['config-key', /`[^`]+`|(?<![\w.])(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]+(?:_[a-z0-9]+)+|[a-z][a-z0-9]+(?:\.[a-z][A-Za-z0-9]+)+)(?![\w])/, 'a config key or code'],
];

class LintError extends Error {}

const FORMAT_1_MESSAGE = 'is 1, which this Shipyard no longer reads: write format 4. The file now holds headline (8 words or fewer) and changes, '
  + 'each with kind, name, before, after, text and covers; the report holds safety with answer and why, risks with if, then and an optional untested, '
  + 'undo with how and howLong, internal with text and covers for the changes no user sees, and managerNotes. summary and each change\'s change and proof are gone. '
  + 'See docs/prep-file.md';
// Format 2 is refused alone too, saying what moved. A release cut in format 2 is read through its upgrade, never written.
const FORMAT_2_MESSAGE = `is 2, which this Shipyard no longer reads: write format 4. notes.sections is gone: each item is a change in changes with a kind, one of ${KINDS.join(', ')}, `
  + 'and the notes show the labels in that order. The groups are those labels plus Internal: Added is What\'s new, Changed is Improvements (What\'s new for a new thing a user can do), '
  + 'Fixed is Bug fixes, Removed is Before you upgrade when it has an Update-Needs line (else What\'s new), Security stays Security. '
  + 'A change\'s text may be 300 characters. notes.reference is the optional block for lists of types, each with a title and its entries. '
  + 'Format 4 then made the notes title and the report\'s headline one headline, and the notes items and the report\'s changes one list of changes: see docs/prep-file.md';
// Format 3 is refused alone on a new cut, saying what moved and what to do next. The record, the ask and a re-ship read a release
// already cut in format 3 with `names: false`, which never meets it. The last sentences are for a prep an earlier Shipyard's skill
// wrote before `v0` moved: a start by hand is skipped while the old prep job is open, so the step depends on the job.
const FORMAT_3_MESSAGE = 'is 3, which a new cut no longer takes: write format 4. notes.title and report.headline are now the one headline; '
  + 'notes.items and report.changes are now the one changes list, each change with kind, name, before, after, text, covers and, '
  + 'for an Infrastructure change, ifWrong; a change\'s label is its name. report.checkFirst is new and optional. '
  + 'A release already cut in format 3 is still read. See docs/prep-file.md. '
  + 'If an earlier Shipyard wrote this prep before v0 moved: while its prep job is still open, run the prep again from that job '
  + '(it fetches this Shipyard, whose skill writes format 4), or close it and then start the repo again by hand (a start by hand '
  + 'is skipped while the job is open); once the job is closed, start the repo again by hand.';

// What format 4 replaced, and is refused by name when a format-4 prep still holds it: `[parent, key, rule, message]`.
const MOVED_IN_FORMAT_4 = [
  ['notes', 'title', 'second-headline', 'is a second headline: format 4 has one, headline, which every message shows; take notes.title out'],
  ['report', 'headline', 'second-headline', 'is a second headline: format 4 has one, headline, which every message shows; take report.headline out'],
  ['notes', 'items', 'changes-moved', 'is gone in format 4: each item is a change in changes, with its kind, name, before, after, text and covers'],
  ['report', 'changes', 'changes-moved', 'is gone in format 4: each change is in changes, with its kind, name, before, after, text and covers, and its label is its name'],
];

// The product's display name: `product` in the repo's `.github/shipyard.yml`, as the facts carry it; with none, the repo's
// name as it is, never guessed at with a capital letter. Here, not in changelog.js, which requires this file.
const productOf = (facts) => (typeof facts.product === 'string' && facts.product.trim() ? facts.product.trim().replace(/\s+/g, ' ') : facts.repo.name.split('/')[1]);

// The facts fields lint-prep reads (S3's facts.json holds more; the rest is ignored).
const REPO_NAME = { type: 'string', pattern: '^[^/\\s]+/[^/\\s]+$' };
const TEXT = { type: 'string', pattern: '\\S' };
const FACTS_SCHEMA = {
  type: 'object',
  required: ['repo', 'prs', 'flags', 'internalTerms'],
  properties: {
    repo: {
      type: 'object',
      required: ['name', 'private'],
      properties: { name: REPO_NAME, private: { type: 'boolean' } },
    },
    prs: {
      type: 'array',
      items: { type: 'object', required: ['number'], properties: { number: { type: 'integer', minimum: 1 } } },
    },
    flags: {
      type: 'array',
      items: { type: 'object', required: ['id'], properties: { id: TEXT } },
    },
    internalTerms: { type: 'array', items: TEXT },
    // What a later release asks of callers that the range's start did not (lib/contract.js). Only a repo that
    // publishes workflows with a contract has it.
    callerNeeds: {
      type: 'array',
      items: {
        type: 'object',
        required: ['workflow', 'kind', 'name'],
        properties: {
          workflow: TEXT,
          kind: { enum: ['permission', 'input', 'secret'] },
          name: TEXT,
          job: TEXT,
          from: { enum: ['none', 'read', 'write'] },
          to: { enum: ['read', 'write'] },
        },
      },
    },
    // A Go library's exported API between the previous release and the commit that ships (lib/go-api.js `apiBlock`).
    // Only a repo whose config says `kind: go-library` has it, and not on a first release.
    api: {
      type: 'object',
      required: ['tool', 'goFilesChanged', 'modulePath', 'removed', 'changed', 'added'],
      additionalProperties: false,
      properties: {
        tool: { enum: ['apidiff'] },
        goFilesChanged: { type: 'boolean' },
        modulePath: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: { from: TEXT, to: TEXT },
        },
        removed: { type: 'array', items: TEXT },
        changed: { type: 'array', items: TEXT },
        added: { type: 'array', items: TEXT },
      },
    },
    // The version a cut makes at each level, from `shipyard facts` (lib/next-number.js): past any number already used. A
    // level a cut would refuse (an open candidate holds it) has none. Facts made before this field have none.
    versions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        patch: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
        minor: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
        major: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
      },
    },
    product: TEXT,
    audience: { enum: ['visitors', 'customers', 'repos'] },
    // What the repo is (`kind` of `.github/shipyard.yml`) and whether its config names a changelog page (`announce.page`),
    // from `shipyard facts`; each only when set. `infrastructure-refused` reads both. Facts made before these fields have neither.
    kind: { enum: [...REPO_KINDS] },
    changelogPage: { type: 'boolean' },
    // An npm package's registry read (lib/facts.js `npmFact`): whether the previous release's version is on npm, and what
    // `latest` is; the page goes back to `latest` when the version is not on npm. `unread` says why the registry was not read.
    // Only `kind: npm-package`, and not a first release.
    npm: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: TEXT, previousOnNpm: { type: 'boolean' }, latest: TEXT, unread: TEXT,
      },
    },
    askSecondApprover: { type: 'boolean' },
    // A light release (lib/light.js): its facts say so, so every step that reads them knows there is no prep file.
    profile: { enum: ['light'] },
    couldItBreak: TEXT,
    publicRepos: { type: 'array', items: REPO_NAME },
    privateHosts: { type: 'array', items: TEXT },
    // A patch (`shipyard facts --fixes`): the range is the production tag to the tip of its branch, and the PRs are the
    // fixes already merged into the work branch, which the cut picks onto the candidate.
    patch: {
      type: 'object',
      required: ['workBranch', 'fixes'],
      properties: {
        workBranch: TEXT,
        fixes: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['commit', 'pr'],
            properties: { commit: { type: 'string', pattern: '^[0-9a-f]{40}$' }, pr: { type: 'integer', minimum: 1 } },
          },
        },
      },
    },
  },
};
assertSupported(FACTS_SCHEMA);

// Throws a LintError naming every problem when the facts lack what the lint reads.
function checkFacts(facts) {
  const problems = validate(facts, FACTS_SCHEMA);
  if (problems.length) {
    throw new LintError(`the facts cannot be used: ${problems.map((p) => `${p.at} ${p.message}`).join('; ')}`);
  }
  return facts;
}

// ---------------------------------------------------------------------------
// The Changelog line of each PR that ships
//
// The CHANGELOG section is built from each PR's own line, as the facts hold it, and a line is
// never written by the prep run or the cut. `lint-prep` and the cut ask this one rule, so a
// prep file the lint passes is never refused for a missing line when the release branch is made.

// True when the PR has the one single-line `Changelog:` text the CHANGELOG section is built from.
const hasChangelogLine = (pr) => typeof pr.changelog === 'string' && pr.changelog.trim() !== '' && !/[\r\n]/.test(pr.changelog);

// The numbers, in the facts' order, of the PRs that ship something and have no valid line,
// whatever group the prep file gives them: Internal included.
const prsWithoutChangelogLine = (prs) => prs.filter((pr) => pr.shipsNothing !== true && !hasChangelogLine(pr)).map((pr) => pr.number);

// The words the lint and the cut give for these PRs. It holds numbers only: never the text of a line.
const missingChangelogLineMessage = (numbers) => `no single valid Changelog line in the facts for ${numbers.map((n) => `#${n}`).join(', ')}: a line is never written here, so the PR needs one and the facts must be made again (answering its no-changelog-line flag does not clear it)`;

// ---------------------------------------------------------------------------
// Release-notes text

// github.com/<first segment> that is a public page, not an owner.
const GITHUB_PAGES = new Set([
  'about', 'advisories', 'apps', 'collections', 'community', 'contact', 'customer-stories',
  'enterprise', 'events', 'explore', 'features', 'git-guides', 'marketplace', 'pricing',
  'readme', 'resources', 'security', 'site', 'solutions', 'sponsors', 'topics', 'trending',
]);

// Hosts whose pages are behind a login or inside a network, never for the public.
const PRIVATE_HOST_SUFFIXES = [
  'localhost', 'local', 'internal', 'intranet', 'corp', 'lan', 'home.arpa',
  'slack.com', 'claude.ai', 'docs.google.com', 'drive.google.com', 'notion.so',
  'linear.app', 'atlassian.net', 'figma.com', 'gist.github.com',
];

// A link with any scheme (https://, ftp://, file://), or one that starts www. or github.com/.
const URL_TAIL = '[^\\s<>()[\\]"\'`\\u2018\\u2019\\u201c\\u201d]';
const URL_RE = new RegExp(
  `\\b[a-z][a-z0-9+.-]*:\\/\\/\\[[0-9a-f:.]+\\]${URL_TAIL}*|(?:\\b[a-z][a-z0-9+.-]*:\\/\\/|\\bwww\\.|(?<![\\w.-])github\\.com\\/)${URL_TAIL}+`,
  'gi',
);

// Prose splits into words at anything a path or a host does not hold: spaces, brackets,
// quotes (straight or curly), dashes, ellipses, commas.
const WORD_SPLIT = /[^A-Za-z0-9_.\/\\:~@%+=?#&*${}-]+/;

const FILE_EXTENSIONS = new Set([
  'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'json', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf',
  'env', 'md', 'go', 'py', 'rb', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'ps1', 'sql', 'tf', 'hcl', 'lock', 'xml', 'html', 'css', 'scss', 'vue',
  'svelte', 'proto', 'txt', 'log', 'csv', 'spc', 'ipynb', 'pp', 'fp', 'sp', 'mod', 'sum',
]);

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const hostIs = (host, domain) => host === domain || host.endsWith(`.${domain}`);

function repoKey(owner, name) {
  return `${owner}/${String(name).replace(/\.git$/i, '')}`.toLowerCase();
}

// True when the link leads somewhere the public cannot or must not go.
function isPrivateLink(raw, ctx) {
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return true; // a link nobody can read safely is not published
  }
  if (url.username || url.password) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponentSafe(s));

  if (host === 'github.com' || host === 'www.github.com') {
    if (segments.length < 2) return false; // github.com, or a person's or org's page
    const owner = segments[0].toLowerCase();
    if (GITHUB_PAGES.has(owner)) return false;
    return !ctx.publicRepos.has(repoKey(owner, segments[1]));
  }
  if (host === 'raw.githubusercontent.com') {
    return segments.length < 2 || !ctx.publicRepos.has(repoKey(segments[0], segments[1]));
  }
  if (host === 'api.github.com') {
    return segments[0] === 'repos' && (segments.length < 3 || !ctx.publicRepos.has(repoKey(segments[1], segments[2])));
  }
  if (hostIs(host, 'githubusercontent.com')) return true; // attachments, private images
  if (IPV4.test(host)) return true; // an IP address; an IPv6 one (`[::1]`) has no dot, below
  if (!host.includes('.')) return true; // http://buildbox/, a name only a private network resolves, or [::1]
  return [...PRIVATE_HOST_SUFFIXES, ...ctx.privateHosts].some((d) => hostIs(host, d));
}

// True when a word of prose with no scheme names a private host: `team.slack.com/archives`,
// `10.0.0.5:8080`, `localhost:3000`. A bare IP-like number or `localhost` with no port or
// path is prose (a version, a word), and so is a name with no dot.
function isPrivateBareHost(word, ctx) {
  // owner/repo#12 or owner/repo@0123abc: GitHub links a cross-repo reference in a release body
  const ref = /^([\w.-]+)\/([\w.-]+)(?:#\d+|@[0-9a-f]{7,40})$/i.exec(word);
  if (ref) return !ctx.publicRepos.has(repoKey(ref[1], ref[2]));
  // git@github.com:owner/repo.git, a remote written the scp way
  const scp = /^[\w.-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+):([\w.-]+)\/([\w.-]+)$/i.exec(word);
  if (scp) return isPrivateLink(`https://${scp[1]}/${scp[2]}/${scp[3]}`, ctx);
  const m = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)(:\d+)?(\/\S*)?$/i.exec(word);
  if (!m) return false;
  const host = m[1].toLowerCase();
  const tail = Boolean(m[2] || m[3]);
  if (host === 'localhost' || IPV4.test(host)) return tail;
  if (!host.includes('.') || !/^[a-z]{2,}$/.test(host.split('.').pop())) return false;
  return isPrivateLink(`https://${word}`, ctx);
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// The first folder of a source tree. None is a word a note would use in "build/deploy" or
// "test/prod"; the few that are ("internal/external", "src/dst") count only with three parts
// or a trailing slash (`internal/auth/`).
const SOURCE_ROOTS = new Set(['pkg', 'internal', 'cmd', 'src', 'lib', 'vendor', 'node_modules', 'dist', 'usr']);

// Markdown emphasis (`*`, `_`, `~~`) and closing punctuation around a word. A single `~` is
// kept: it starts a home path.
const stripMarks = (word) => word.replace(/^(?:[*_]|~~)+|(?:[*_.,:!?]|~~)+$/g, '');

// What a name ending in a line number or anchor looks like once it is cut off: `:42`, `:42-50`, `:3:7`, `#L42-L50`.
const LINE_SUFFIX = /(?:#L\d+(?:-L?\d+)?|(?::\d+(?:-\d+)?){1,2})$/;

// The extensions of a product's own source: code, scripts and the front end. A name that ends in one is a path into the
// product, which the release notes leave out. The other extensions of FILE_EXTENSIONS (`conf`, `yml`, `json`, `spc`,
// `md`, `sql`...) are files a user may write or edit, which the notes may name.
const SOURCE_EXTENSIONS = new Set([
  'js', 'cjs', 'mjs', 'ts', 'tsx', 'jsx', 'go', 'py', 'rb', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'ps1', 'html', 'css', 'scss', 'vue', 'svelte', 'proto',
]);

// True when a word of prose is a file path or a file's name. With `notes`, only a path into a product's source: a
// source folder prefix, a source file, or a line number or anchor. The name of a config or data file a user edits
// (`pg_hba.conf`, `~/.steampipe/config`) is then no problem; the report above the folds keeps the whole rule.
function isFilePath(token, { notes = false } = {}) {
  if (!looksLikeFile(token)) return false;
  return !notes || isSourcePath(token);
}

// True when a file path or name that `looksLikeFile` found leads into the product's source.
function isSourcePath(token) {
  const bare = stripMarks(token).replace(/\?.*$/, '');
  const t = bare.replace(LINE_SUFFIX, '');
  if (t !== bare) return true; // `app.conf#L3`, `server.go:42`
  const last = /\.([A-Za-z0-9]+)$/.exec(t.split(/[\\/]/).filter(Boolean).pop() || '');
  if (last && SOURCE_EXTENSIONS.has(last[1].toLowerCase())) return true;
  // a relative path that starts in a source folder: three parts, or a trailing slash, as in the whole rule
  const parts = t.split('/');
  const named = parts.filter(Boolean);
  return SOURCE_ROOTS.has(parts[0]) && named.every((p) => /^[a-z0-9_.-]+$/.test(p)) && (named.length >= 3 || t.endsWith('/'));
}

function looksLikeFile(token) {
  // `src/main.rs:42`, `server.go:42-50`, `main.rs#L42-L50`, `lib/prep.js?raw`: still a path
  const t = stripMarks(token).replace(/\?.*$/, '').replace(LINE_SUFFIX, '');
  if (!t) return false;
  // a folder named for a file: `pg_hba.conf.d/`. A link's address (`example.com/`) and a product's name are not.
  if (/^[\w@-]+(?:\.[\w@-]+)+\/$/.test(t)) {
    const labels = t.slice(0, -1).split('.').slice(1, -1); // `docs.rs/` is a host: the last label is no file's kind
    return labels.some((l) => FILE_EXTENSIONS.has(l.toLowerCase())) && !/^[A-Z][a-z]+\.js\/$/.test(t);
  }
  // .gitignore, .npmrc; not ".md" or ".json", which name a kind of file
  if (/^\.[a-z][\w.-]*$/.test(t)) return !FILE_EXTENSIONS.has(t.slice(1));
  if (/^(?:\.{1,2}|~|\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%)[\\/]./.test(t)) return true; // ./x, ../x, ~/x, $HOME/x, %APPDATA%\x
  if (/^\/[\w.@-]+\/[\w.@-]/.test(t)) return true; // /etc/hosts
  if (/^[A-Za-z]:[\\/]./.test(t)) return true; // C:\x, C:/x
  if (/^[\w.@-]+(?:\\[\w.@-]+)+$/.test(t)) return true; // dir\file
  const ext = (name) => {
    const m = /\.([A-Za-z0-9]+)$/.exec(name);
    return m ? m[1].toLowerCase() : null;
  };
  if (/^[\w.@-]+(?:\/[\w.@-]+)+\/?$/.test(t)) {
    const parts = t.split('/').filter(Boolean);
    if (parts.some((p) => /^\.[a-z]/.test(p))) return true; // .github/workflows, home/.config
    if (/^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i.test(parts[0])) return false; // a link with no scheme: example.com/a.html
    if (FILE_EXTENSIONS.has(ext(parts[parts.length - 1]))) return true; // lib/prep.js
    // pkg/query/execute or internal/auth/: three parts, or a trailing slash, so "internal/external",
    // "src/dst", "build/deploy", "Linux/macOS/Windows" and 11/13/2026 stay prose
    return SOURCE_ROOTS.has(parts[0]) && parts.every((p) => /^[a-z0-9_.-]+$/.test(p)) && (parts.length >= 3 || t.endsWith('/'));
  }
  if (/^[\w-]+(?:\.[\w-]+)*\.[A-Za-z0-9]+$/.test(t) && FILE_EXTENSIONS.has(ext(t))) {
    // "Node.js", "Vue.js": a product's name, not a file
    return !/^[A-Z][a-z]+\.js$/.test(t);
  }
  return false;
}

function termPattern(term) {
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
}

// Every string of the release notes, with where it is. `reference` marks the reference block's texts: a type's name
// there can look like a file path, so the file-path rule leaves them out.
function notesTexts(notes) {
  const out = [];
  if (!notes || typeof notes !== 'object') return out;
  for (const key of ['title', 'summary']) {
    if (typeof notes[key] === 'string') out.push({ at: `notes.${key}`, text: notes[key] });
  }
  (Array.isArray(notes.items) ? notes.items : []).forEach((item, i) => {
    if (item && typeof item.name === 'string') out.push({ at: `notes.items[${i}].name`, text: item.name });
    if (item && typeof item.text === 'string') out.push({ at: `notes.items[${i}].text`, text: item.text });
  });
  (Array.isArray(notes.reference) ? notes.reference : []).forEach((block, i) => {
    if (!block || typeof block !== 'object') return;
    if (typeof block.title === 'string') out.push({ at: `notes.reference[${i}].title`, text: block.title, reference: true });
    (Array.isArray(block.entries) ? block.entries : []).forEach((entry, j) => {
      if (typeof entry === 'string') out.push({ at: `notes.reference[${i}].entries[${j}]`, text: entry, reference: true });
    });
  });
  return out;
}

const arrayOf = (v) => (Array.isArray(v) ? v : []);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Every published string of a format-4 prep, with where it is: the headline (the notes' title), the summary, each change's
// name, text and `ifWrong`, and the reference block, held to the rules of the release notes as format 3's notes are.
function publishedTexts4(prep) {
  if (!prep || typeof prep !== 'object') return [];
  const out = [];
  if (typeof prep.headline === 'string') out.push({ at: 'headline', text: prep.headline });
  const notes = prep.notes && typeof prep.notes === 'object' ? prep.notes : {};
  if (typeof notes.summary === 'string') out.push({ at: 'notes.summary', text: notes.summary });
  arrayOf(prep.changes).forEach((c, i) => {
    for (const key of ['name', 'text', 'ifWrong']) if (c && typeof c[key] === 'string') out.push({ at: `changes[${i}].${key}`, text: c[key] });
  });
  return [...out, ...notesTexts({ reference: notes.reference })];
}

// ---------------------------------------------------------------------------
// The voice of the release notes (a new cut only)
//
// The notes lead with what a user gains. These rules hold the mechanical half of that: a headline that leads with a
// removal, a change whose first sentence leads with what no longer happens, and hype words. A message says why and never
// repeats the text it matched.

// The first sentence of an item's text: up to and including the first `.`, `!` or `?` that is followed by white
// space or ends the text; a text with none is used whole. The #releases post shows only this sentence.
function firstSentence(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  // A full stop inside a code span (`a. b`) does not end the sentence: the post would cut the span in two.
  let inCode = false;
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i];
    if (c === '`') inCode = !inCode;
    else if (!inCode && '.!?'.includes(c) && (i + 1 === flat.length || flat[i + 1] === ' ')) return flat.slice(0, i + 1);
  }
  // No stop outside a span: the text is one sentence. An odd number of backticks leaves a span open, so it is cut at its first stop instead.
  if (!inCode) return flat;
  const m = /^.*?[.!?](?=\s|$)/.exec(flat);
  return m ? m[0] : flat;
}

// A removal or a deprecation, whole word in any case. Bare `remove`, `drop` and `deprecate` are left out: "remove mods in
// one command" and "drag and drop" are gains.
const REMOVAL_WORDS = ['no longer', 'removed', 'removes', 'removal', 'deprecated', 'deprecates', 'deprecation', 'drops', 'dropped'];
// Words that sell, not tell. `best`, `faster` and `powerful` stay allowed: a fact can be "faster".
const HYPE_WORDS = [
  'amazing', 'awesome', 'blazing', 'blazingly', 'breakthrough', 'cutting-edge', 'effortless', 'effortlessly', 'exciting',
  'game-changer', 'game-changing', 'groundbreaking', 'incredible', 'incredibly', 'lightning-fast', 'revolutionary',
  'seamless', 'seamlessly', 'stunning', 'supercharge', 'supercharged', 'supercharges', 'unparalleled', 'unprecedented',
  'world-class', 'best-in-class', 'next-generation',
];
const anyWord = (words) => words.map(termPattern);
const REMOVAL_PATTERNS = anyWord(REMOVAL_WORDS);
const REMOVAL_ITEM_PATTERNS = anyWord(REMOVAL_WORDS.filter((w) => w !== 'no longer'));
const NO_LONGER = termPattern('no longer');
const HYPE_PATTERNS = anyWord(HYPE_WORDS);
// What an item says when its change is one no user sees: a whole sentence, or the end of one after a comma, a semicolon
// or a colon, that says "nothing you use changes", "nothing changes for customers", "no change for users", "you will not
// notice it" or "customers notice nothing". A sentence that only holds such words (a limit, a reason, a past fault) is a
// change a user may see.
const UNSEEN_WHO = '(?:you|users?|customers?|anyone)';
const UNSEEN_SAYINGS = [
  `nothing (?:that )?${UNSEEN_WHO} (?:use|uses|run|runs|see|sees|notice|notices) changes`,
  `nothing (?:else )?changes (?:for|to) ${UNSEEN_WHO}`,
  `(?:there is )?no (?:visible |user-visible )?changes? (?:for|to) ${UNSEEN_WHO}`,
  'no (?:user|customer)-visible changes?',
  `(?:(?:a|the|any) )?${UNSEEN_WHO} (?:will |would |do |does )?not notice (?:it|any difference|a difference|any change|the change)`,
  `(?:(?:a|the|any) )?${UNSEEN_WHO} (?:will |would )?notice nothing`,
];
const UNSEEN_SENTENCE = new RegExp(`^(?:.*[,;:]\\s+(?:(?:and|with) )?)?(?:${UNSEEN_SAYINGS.join('|')})$`, 'i');
const saysUnseen = (text) => String(text).replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/).some((sentence) => UNSEEN_SENTENCE.test(sentence.replace(/[.!?]+$/, '')));
// A `--flag` or an `ENV_VARIABLE` (capitals and an underscore) in the text outside its code spans and link addresses.
const BARE_FLAG = /(?<![\p{L}\p{N}_-])--[a-z][a-z0-9]*(?:-[a-z0-9]+)*/u;
const BARE_ENV = /(?<![\p{L}\p{N}_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\p{L}\p{N}_])/u;
function hasBareCode(text) {
  const bare = String(text).replace(/`[^`\n]*`/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  return BARE_FLAG.test(bare) || BARE_ENV.test(bare);
}
const straight = (text) => String(text).replace(/[‘’]/g, "'");

// What an item of the notes is, for these rules: a step (Before you upgrade), a removal (its name or first sentence names
// one; "no longer" does not count, as a fix can be written with a negative lead), or news.
const isRemovalItem = (item) => [item.name, typeof item.text === 'string' ? firstSentence(item.text) : ''].some((t) => typeof t === 'string' && REMOVAL_ITEM_PATTERNS.some((re) => re.test(straight(t))));

// The problems of the notes' voice in a format-4 prep, as `{ rule, at, message }`: pure, for the lint and for the tests of the
// docs' examples. Its headline is the main point, and its changes are the items.
const voice4 = (prep) => voiceOf({
  point: typeof prep.headline === 'string' ? prep.headline : null, pointAt: 'headline', pointName: 'the headline', list: prep.changes, listAt: 'changes', texts: publishedTexts4(prep),
});

// The voice rules over a main point (`point`, null when there is none), a list of items (`list`, at `listAt`) and the texts
// of the notes' own voice (`texts`, as `notesTexts` gives them).
function voiceOf({ point: rawPoint, pointAt, pointName, list, listAt, texts }) {
  const out = [];
  const add = (rule, at, message) => out.push({ rule, at, message });
  const items = Array.isArray(list) ? list.map((item, i) => ({ item, i })).filter(({ item }) => item && typeof item === 'object' && !Array.isArray(item)) : [];
  // The main point names a removal while other items are news.
  if (typeof rawPoint === 'string') {
    const point = straight(rawPoint);
    if (REMOVAL_PATTERNS.some((re) => re.test(point))) {
      const other = items.filter(({ item }) => item.kind !== BEFORE_YOU_UPGRADE && !isRemovalItem(item)).length;
      if (other) {
        add('title-removal', pointAt, `leads with a removal or deprecation while ${other} item${other === 1 ? '' : 's'} of the notes ${other === 1 ? 'is' : 'are'} about something else: make ${pointName} the best thing a user gets from this release, and give the removal its own item`);
      }
    }
  }
  // An item's first sentence does not lead with what no longer happens. It needs no "you": the gain is the point, and the
  // voice that reads best is the writer's choice.
  for (const { item, i } of items) {
    if (item.kind === BEFORE_YOU_UPGRADE || typeof item.text !== 'string' || !item.text.trim() || isRemovalItem(item)) continue;
    const first = straight(firstSentence(item.text));
    const at = `${listAt}[${i}].text`;
    if (NO_LONGER.test(first)) {
      add('item-gain-first', at, 'leads with what no longer happens: lead with what now works or what the reader can now do, and say a removal in its own item');
    }
  }
  // An item that says nothing changes for a user is no item: a change no user notices is Internal, and left out. An
  // Infrastructure item is a change to how production runs that customers should not notice, so it may say so.
  for (const { item, i } of items) {
    if (item.kind === BEFORE_YOU_UPGRADE || item.kind === INFRASTRUCTURE) continue;
    const at = `${listAt}[${i}].text`;
    if (typeof item.text === 'string' && saysUnseen(straight(item.text))) {
      add('item-unseen', at, 'says that nothing changes for a user: a change no user notices is not an item (group its PR Internal and leave it out of the notes)');
    }
  }
  // A flag or an environment variable a user types is in a code span, wherever the notes name it.
  for (const { at, text } of texts.filter((t) => !t.reference)) {
    if (hasBareCode(text)) {
      add('code-span-missing', at, 'names a command-line flag or an environment variable outside a code span: put what a user types between backticks');
    }
  }
  // Hype, in any text of the notes' own voice.
  for (const { at, text } of texts.filter((t) => !t.reference)) {
    if (HYPE_PATTERNS.some((re) => re.test(straight(text)))) {
      add('hype-word', at, 'holds a word that sells instead of telling: say what changed and what the reader can now do, in plain facts a diff can back');
    }
  }
  return out;
}

// The strings of the report shown above the folds of the release PR, with where each is.
function approverTexts(report) {
  if (!report || typeof report !== 'object') return [];
  const out = [];
  const add = (at, text) => { if (typeof text === 'string') out.push({ at, text }); };
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  add('report.headline', report.headline);
  add('report.ask', report.ask);
  add('report.checkFirst', report.checkFirst);
  arrayOf(report.changes).forEach((c, i) => ['before', 'after', 'label'].forEach((k) => add(`report.changes[${i}].${k}`, c && c[k])));
  if (isObj(report.safety)) ['answer', 'why'].forEach((k) => add(`report.safety.${k}`, report.safety[k]));
  arrayOf(report.risks).forEach((r, i) => ['if', 'then', 'untested'].forEach((k) => add(`report.risks[${i}].${k}`, r && r[k])));
  if (isObj(report.undo)) ['how', 'howLong'].forEach((k) => add(`report.undo.${k}`, report.undo[k]));
  arrayOf(report.internal).forEach((x, i) => add(`report.internal[${i}].text`, x && x.text));
  add('report.duringDeploy', report.duringDeploy);
  return out;
}

// The same for a whole prep, of either format: a format-4 prep's headline and each change's before and after are the
// page's, as format 3's report.headline and report.changes are. A change's name and text are the published texts'
// (`publishedTexts4`), as format 3's notes items are.
function approverTextsOf(prep) {
  if (!prep || typeof prep !== 'object') return [];
  if (prep.format !== 4) return approverTexts(prep.report);
  const out = [];
  if (typeof prep.headline === 'string') out.push({ at: 'headline', text: prep.headline });
  arrayOf(prep.changes).forEach((c, i) => ['before', 'after'].forEach((k) => { if (c && typeof c[k] === 'string') out.push({ at: `changes[${i}].${k}`, text: c[k] }); }));
  // A format-4 report's own headline or changes is refused as a second one (`second-headline`, `changes-moved`), not read again here.
  return [...out, ...approverTexts(prep.report).filter((t) => !/^report\.(?:headline|changes)\b/.test(t.at))];
}

// What each person step says, with where it is. It is above the folds too, but a person's step is a step by its
// nature: the words that name how a release runs are not refused in it, and the rest of the plain-words rules are.
function personStepTexts(report) {
  if (!report || typeof report !== 'object') return [];
  return arrayOf(report.personSteps).map((s, i) => ({ at: `report.personSteps[${i}].step`, text: s && s.step })).filter((t) => typeof t.text === 'string');
}

// Every string of the report: what is above the folds and the notes for the release manager. A format-4 prep passes its
// `headline`, which is not in its report; its changes are the change list, not the report's words, so they never count.
function reportTexts(report, { headline } = {}) {
  if (!report || typeof report !== 'object') return [];
  // The ask is not on the page, and has its own 15 to 70 words: it does not use up the report's 300.
  return [
    ...(typeof headline === 'string' ? [headline] : []),
    ...approverTexts(report).filter((t) => t.at !== 'report.ask').map((t) => t.text),
    ...personStepTexts(report).map((t) => t.text),
    ...arrayOf(report.managerNotes),
  ].filter((s) => typeof s === 'string');
}

// The problems of one text shown above the folds, as `[rule, message]`: a banned word, a number, a commit, a path,
// a config key or an HTML code. `terms` are patterns from `termPattern`. Exported for the test over renderTop's output.
function notPlain(text, terms, { codeSpans = false } = {}) {
  const found = [];
  // The production plan's lines are quoted word for word in code spans, and are exempt when `codeSpans` says so.
  if (codeSpans) text = String(text).replace(/`[^`\n]*`/g, ' ');
  if (terms.some((re) => re.test(text))) found.push(['approver-term', 'holds a word of how releases run, or an internal term from the facts: say it in plain words']);
  for (const [rule, re, what] of NOT_PLAIN) if (re.test(text)) found.push([rule, `holds ${what}: the page above its folds names none`]);
  const words = text.replace(URL_RE, ' ').split(WORD_SPLIT).map(stripMarks);
  if (words.some(isFilePath)) found.push(['file-path', 'holds a file path or file name: the page above its folds names none']);
  return found;
}

const countWords = (text) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

// The top of the page as a reader sees it: each line that renders (never a blank line, an HTML comment or a table's
// alignment row), as `{ kind: 'heading' | 'row' | 'text', text, cells? }`.
function topLines(top) {
  return String(top).replace(/<!--[\s\S]*?-->/g, '').split('\n').map((l) => l.trim())
    .filter((l) => l && !/^\|(?:\s*:?-+:?\s*\|)+$/.test(l))
    .map((l) => {
      if (/^#{1,6} /.test(l)) return { kind: 'heading', text: l };
      if (l.startsWith('|')) return { kind: 'row', text: l, cells: l.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim()) };
      return { kind: 'text', text: l };
    });
}

// The lines of a format-4 prep's table of changes: the rows straight under its header row (`CHANGES_TABLE_HEADER`), by
// index into `topLines`. Empty for any other top. The one place the table is found, so the cut's page, the record's page and the
// lint all read it the same way.
function changeRowsOf(lines) {
  const head = lines.findIndex((l) => l.kind === 'row' && l.cells.length === CHANGES_TABLE_HEADER.length && l.cells.every((c, k) => c === CHANGES_TABLE_HEADER[k]));
  if (head < 0) return new Set();
  const rows = new Set();
  for (let i = head + 1; i < lines.length && lines[i].kind === 'row'; i++) rows.add(i);
  return rows;
}

// Where each line and cell of the rendered top comes from, so a refusal can name the prep file's field behind it. A copy of
// the prep has each text that shows in the top (`topFields`) replaced by a one-word marker, the top is rendered from that
// copy, and the markers found in a line or a cell say which fields made it. Returns `where(line, cell)`, the text naming
// them (empty when it cannot tell). It holds each field's name and word count, never its words.
function topFields(prep) {
  const f4 = prep.format === 4;
  const report = isPlainObject(prep.report) ? prep.report : {};
  const out = [];
  const at = (obj, key, name) => { if (isPlainObject(obj) && typeof obj[key] === 'string' && obj[key].trim()) out.push({ obj, key, name }); };
  if (f4) at(prep, 'headline', 'headline');
  else at(report, 'headline', 'report.headline');
  if (f4) arrayOf(prep.changes).forEach((c, i) => ['name', 'before', 'after', 'text', 'ifWrong'].forEach((k) => at(c, k, `changes[${i}].${k}`)));
  else arrayOf(report.changes).forEach((c, i) => ['before', 'after'].forEach((k) => at(c, k, `report.changes[${i}].${k}`)));
  at(report, 'checkFirst', 'report.checkFirst');
  at(report, 'duringDeploy', 'report.duringDeploy');
  at(report.safety, 'answer', 'report.safety.answer');
  at(report.safety, 'why', 'report.safety.why');
  arrayOf(report.risks).forEach((r, i) => ['if', 'then', 'untested'].forEach((k) => at(r, k, `report.risks[${i}].${k}`)));
  at(report.undo, 'how', 'report.undo.how');
  at(report.undo, 'howLong', 'report.undo.howLong');
  arrayOf(report.internal).forEach((x, i) => at(x, 'text', `report.internal[${i}].text`));
  arrayOf(report.personSteps).forEach((s, i) => at(s, 'step', `report.personSteps[${i}].step`));
  return out;
}

function topSources(prep, top, render) {
  const none = () => '';
  try {
    const probe = structuredClone(prep);
    const fields = topFields(probe).map((f, i) => {
      const words = countWords(f.obj[f.key]);
      f.obj[f.key] = `zq${i}x`;
      return { name: f.name, words };
    });
    const real = topLines(top);
    const marked = topLines(render(probe));
    // A text that changes how the top breaks into lines or cells (a comment, a bar) would put the markers on other lines.
    const same = real.length === marked.length && real.every((l, i) => l.kind === marked[i].kind && (l.kind !== 'row' || l.cells.length === marked[i].cells.length));
    if (!same) return none;
    return (i, k = null) => {
      const text = k === null ? marked[i].text : marked[i].cells[k];
      const found = [...new Set([...String(text).matchAll(/zq(\d+)x/gi)].map((m) => Number(m[1])))].filter((n) => fields[n]);
      return found.map((n) => `${fields[n].name} (${fields[n].words} word${fields[n].words === 1 ? '' : 's'})`).join(', ');
    };
  } catch (e) {
    return none;
  }
}

// What is too long in a rendered top, as `[rule, message]`: over 25 lines, a paragraph or bullet over 25 words, or a
// table cell over 15. A message names where, never the text; `sources` (from `topSources`) adds the fields a line or cell is
// made from. A format-4 prep's change rows have no cap, so they are left
// out of the count of lines, and the last cell of each (the change's text) is held to the notes' limit, not a cell's: the
// rest of their cells are read as any cell is.
function topProblems(top, sources = () => '') {
  const lines = topLines(top);
  const found = [];
  const changeRows = changeRowsOf(lines);
  const counted = lines.length - changeRows.size;
  const from = (what, i, k) => { const s = sources(i, k); return s ? `; the ${what} is made from ${s}` : ''; };
  if (counted > TOP_MAX_LINES) found.push(['top-too-long', `renders ${counted} lines above the first fold of the release PR${changeRows.size ? ', besides its rows of changes' : ''}; the page has ${TOP_MAX_LINES} at most: say less`]);
  lines.forEach((l, i) => {
    if (l.kind === 'text' && countWords(l.text) > PARAGRAPH_MAX_WORDS) found.push(['paragraph-too-long', `line ${i + 1} of the top renders ${countWords(l.text)} words; a paragraph is ${PARAGRAPH_MAX_WORDS} at most${from('line', i, null)}`]);
    if (l.kind === 'row') {
      l.cells.forEach((c, k) => {
        if (changeRows.has(i) && k === l.cells.length - 1) return;
        if (countWords(c) > CELL_MAX_WORDS) found.push(['cell-too-long', `line ${i + 1}, cell ${k + 1} of the top renders ${countWords(c)} words; a table cell is ${CELL_MAX_WORDS} at most${from('cell', i, k)}`]);
      });
    }
  });
  return found;
}

// ---------------------------------------------------------------------------
// The lint

// Why the release check asks an all-Internal release for release notes: a major level, a breaking sign in the facts, a PR with an
// `Update-Needs:` line or a title marked breaking. Empty when none does. The lint and the carry rule (lib/carry.js) both ask.
function notesNeededBy(facts, prep) {
  const reasons = [];
  const level = prep && typeof prep.level === 'object' ? prep.level : null;
  if (level && level.bump === 'major') reasons.push('its level is major');
  if (Array.isArray(facts.breaking) && facts.breaking.length) reasons.push('the facts raised breaking signs');
  for (const pr of facts.prs) {
    if (typeof pr.updateNeeds === 'string' && pr.updateNeeds.trim()) reasons.push(`#${pr.number} has an Update-Needs line`);
    if (/^[a-z]+(?:\([^)]*\))?!:/i.test(String(pr.title || '').trim())) reasons.push(`#${pr.number} is marked breaking`);
  }
  return reasons;
}

// Every problem with `prep` against `facts`, as `{ rule, at, message }`. `facts` must have
// passed checkFacts. An empty list is a pass. `names: true` is a new cut (the lint-prep command, the cut, a prepare-again):
// it takes format 4 alone, refusing format 3 with `format-3`, and adds the rules of a new cut (an item's name and text length,
// the voice, the ask, what the changes cover). `names: false` is a release already cut by an earlier Shipyard, which the
// record, the ask and a re-ship read again: format 3 is still read then, without those rules, which it never had. `workBranch`
// is no longer read: whether a release is a patch cut from the production tag is in the facts (`patch`), which every caller has.
// A release cut in format 2 may hold no item (format 2 let it have no notes section), and so may the same prep
// upgraded to format 3: the record, the ask and a re-ship read it as it was cut, with `names: false`. A new prep is
// read with `names: true` and still needs one change, unless every PR in the range is grouped Internal.
function lintPrep(prep, facts, { names = true } = {}) {
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  // Format 1 is refused alone, with what to write: there is no reading of it into format 3.
  if (isObject(prep) && prep.format === 1) {
    return [{ rule: 'format-1', at: 'format', message: FORMAT_1_MESSAGE }];
  }
  // Format 2 is refused alone too, saying what moved: one problem, not one for each section the schema no longer knows.
  if (isObject(prep) && prep.format === 2) {
    return [{ rule: 'format-2', at: 'format', message: FORMAT_2_MESSAGE }];
  }
  // Format 3 is refused alone on a new cut, saying what moved and what to do next; a release already cut in it is still read.
  if (names && isObject(prep) && prep.format === 3) {
    return [{ rule: 'format-3', at: 'format', message: FORMAT_3_MESSAGE }];
  }
  // A format-3 change that still has `who` was cut by an earlier Shipyard when `who` was allowed: the record, the ask and a
  // re-ship read it as it is (`names: false`; a new cut refused format 3 above), so the schema's problem for that field, the
  // one that says its place (`field 3`), is dropped and never shown. Any other problem stays.
  // Format 4 (one headline, one list of changes) is read beside format 3: `f4` picks its paths. `itemsAt` is where the
  // items of the notes are, `notes.items` in format 3 and the change list in format 4.
  const f4 = isObject(prep) && prep.format === 4;
  const itemsAt = f4 ? 'changes' : 'notes.items';
  const whoGone = new Set();
  (!f4 && isObject(prep) && isObject(prep.report) && Array.isArray(prep.report.changes) ? prep.report.changes : []).forEach((c, i) => {
    if (isObject(c) && Object.hasOwn(c, 'who')) whoGone.add(`report.changes[${i}]|holds a field outside this format (field ${Object.keys(c).indexOf('who') + 1})`);
  });
  // A format-4 prep that still holds a field format 4 replaced is refused naming that field, rather than as a field outside
  // the format: a second headline (`notes.title`, `report.headline`), or the second list of changes (`notes.items`,
  // `report.changes`). These names are the format's own, never the file's text.
  const moved = new Map();
  if (f4) {
    for (const [parent, key, rule, message] of MOVED_IN_FORMAT_4) {
      const obj = prep[parent];
      if (isObject(obj) && Object.hasOwn(obj, key)) moved.set(`${parent}|holds a field outside this format (field ${Object.keys(obj).indexOf(key) + 1})`, { rule, at: `${parent}.${key}`, message });
    }
  }
  // An empty `ifWrong` is refused by the `ifWrong` rule below, with what to write, not by the schema's "must not be empty".
  const emptyIfWrong = (p) => f4 && /^changes\[\d+\]\.ifWrong$/.test(p.at) && p.message === 'must not be empty';
  const emptyCutRelease = (p) => !names && p.at === itemsAt && p.message === 'must not be empty';
  const problems = validatePrep(prep).filter((p) => !whoGone.has(`${p.at}|${p.message}`) && !moved.has(`${p.at}|${p.message}`) && !emptyCutRelease(p) && !emptyIfWrong(p)).map((p) => ({ rule: 'schema', ...p }));
  const add = (rule, at, message) => problems.push({ rule, at, message });
  moved.forEach(({ rule, at, message }) => add(rule, at, message));
  if (!isObject(prep)) return problems;

  const inRange = new Set(facts.prs.map((p) => p.number));

  // Each PR in exactly one group, and only PRs in the range.
  const groupsOf = new Map();
  const groups = isObject(prep.groups) ? prep.groups : {};
  for (const group of GROUPS) {
    if (!Array.isArray(groups[group])) continue;
    groups[group].forEach((n, i) => {
      if (!Number.isInteger(n)) return; // the schema says so
      if (!inRange.has(n)) add('group-not-in-range', `groups.${group}[${i}]`, `#${n} is not a PR in the range`);
      if (!groupsOf.has(n)) groupsOf.set(n, new Set());
      groupsOf.get(n).add(group);
    });
  }
  for (const n of inRange) {
    const found = groupsOf.get(n);
    if (!found) add('pr-in-no-group', 'groups', `#${n} is in no group`);
    else if (found.size > 1) add('pr-in-two-groups', 'groups', `#${n} is in more than one group: ${[...found].join(', ')}`);
  }

  // Infrastructure is only for a private service with no changelog page: its customers read the notes and the #releases
  // post, and nothing else says what changed in production. Anywhere else a production change is told by what a customer
  // sees, or is Internal. Facts with no `kind` (a repo with no config, or facts made before the field) name no
  // service. A cut that used the label stored facts that allow it, so this runs on every read.
  const infraRefusedBy = [
    ...(facts.kind === 'service' ? [] : ['these facts name no service']),
    ...(facts.repo.private === true ? [] : ['the repo is public']),
    ...(facts.changelogPage === true ? ['the repo has a changelog page'] : []),
  ];
  if (infraRefusedBy.length) {
    const why = `${INFRASTRUCTURE} is only for a private service with no changelog page, and ${infraRefusedBy.join(' and ')}`;
    arrayOf(groups[INFRASTRUCTURE]).forEach((n, i) => {
      if (!Number.isInteger(n)) return; // the schema says so
      add('infrastructure-refused', `groups.${INFRASTRUCTURE}[${i}]`, `#${n} is grouped ${INFRASTRUCTURE}: ${why}; group the PR by what a customer sees, or Internal`);
    });
    arrayOf(f4 ? prep.changes : (isObject(prep.notes) ? prep.notes.items : undefined)).forEach((item, i) => {
      if (!isObject(item) || item.kind !== INFRASTRUCTURE) return;
      add('infrastructure-refused', `${itemsAt}[${i}].kind`, `is ${INFRASTRUCTURE}: ${why}; give the ${f4 ? 'change' : 'item'} the label of what a customer sees, or group its PRs Internal and leave it out`);
    });
  }

  // A new cut with every PR grouped Internal has no change a user sees, so it has no notes item: the schema's "must not be
  // empty" for `notes.items` is dropped then. A PR under any of the seven labels keeps it (a range with no PR does too), and so
  // does a release the release check asks notes of (`notesWhenNeeded`): a major level, a breaking sign, a PR with an
  // `Update-Needs:` line or a title marked breaking.
  const allInternal = inRange.size > 0 && [...inRange].every((n) => groupsOf.has(n) && groupsOf.get(n).size === 1 && groupsOf.get(n).has('Internal'));
  const notesNeeded = notesNeededBy(facts, prep);
  const itemList = f4 ? prep.changes : (isObject(prep.notes) ? prep.notes.items : undefined);
  if (names && allInternal && notesNeeded.length === 0) {
    for (let i = problems.length - 1; i >= 0; i--) {
      if (problems[i].rule === 'schema' && problems[i].at === itemsAt && problems[i].message === 'must not be empty') problems.splice(i, 1);
    }
  } else if (names && allInternal && Array.isArray(itemList) && itemList.length === 0) {
    add('notes-needed', itemsAt, `needs a change although every PR is grouped Internal: ${notesNeeded.slice(0, 3).join('; ')}${notesNeeded.length > 3 ? '; ...' : ''}, and the release check asks for release notes then`);
  }

  // A line for each PR that ships, in any group, Internal too: the cut writes no line of its own.
  const unlined = prsWithoutChangelogLine(facts.prs);
  if (unlined.length) add('pr-no-changelog-line', 'facts.prs', missingChangelogLineMessage(unlined));

  const bumpIs = isObject(prep.level) ? prep.level.bump : undefined;
  // A patch (facts with `patch`) is cut from the production tag with its fixes and nothing else: its level is patch.
  if (facts.patch && bumpIs !== undefined && bumpIs !== 'patch') {
    add('patch-not-patch', 'level.bump', `is ${bumpIs} on a patch: a patch cut from the production tag with its fixes is always level patch`);
  }

  // A Go library's level is at least what its exported API sets, and its module path fits the level (lib/go-api.js,
  // which the release check calls too). The previous version is the range's start. Facts with no `api` add nothing.
  if (facts.api && (bumpIs === 'major' || bumpIs === 'minor' || bumpIs === 'patch')) {
    const from = facts.range && typeof facts.range.from === 'string' ? parseTag(facts.range.from, facts.tagPrefix || '') : null;
    for (const { rule, message } of apiProblems({ api: facts.api, bump: bumpIs, fromParts: from ? from.parts : null })) {
      add(rule, 'level.bump', message);
    }
  }

  // An answer for each read-first flag, and only for those.
  const callerNeeds = Array.isArray(facts.callerNeeds) ? facts.callerNeeds : [];
  const callerNeedIds = new Set(callerNeeds.map(callerNeedFlagId));
  const flagIds = new Set([...facts.flags.map((f) => f.id), ...callerNeedIds]);
  const answers = new Map();
  const level = isObject(prep.level) ? prep.level : {};
  (Array.isArray(level.flags) ? level.flags : []).forEach((a, i) => {
    if (!isObject(a) || typeof a.flag !== 'string') return;
    // The flag is named only once it is known to be one of the facts' own ids.
    if (!flagIds.has(a.flag)) add('flag-not-in-facts', `level.flags[${i}].flag`, 'is not a read-first flag in the facts');
    else if (answers.has(a.flag)) add('flag-answered-twice', `level.flags[${i}].flag`, `"${a.flag}" is answered more than once`);
    if (typeof a.answer === 'string' && a.answer.trim()) answers.set(a.flag, true);
  });
  // A release that raises what callers must give is a new major unless the raise is answered: once every repo calls the
  // floating major tag, a minor or a patch that needs more would break a caller that does not grant it at the moment the
  // tag moves, so below a major each raise needs its flag answered with every caller checked and what each grants. Below
  // 1.0 a major is a new line, 0.x to 1.0.0, so the skill's "a major is a minor below 1.0" does not apply here. A major
  // needs no answer, and the generic unanswered-flag rule below leaves these flags to this one.
  if (bumpIs === 'minor' || bumpIs === 'patch') {
    for (const raise of callerNeeds) {
      if (answers.has(callerNeedFlagId(raise))) continue;
      add('caller-needs-raised', 'level.bump', `${describeRaise(raise)}: callers must give more, which needs a major version or an answer to the read-first flag "${callerNeedFlagId(raise)}" naming every caller checked and what each grants, and the level is ${bumpIs}`);
    }
  }
  for (const id of flagIds) {
    if (callerNeedIds.has(id)) continue;
    if (!answers.has(id)) add('flag-unanswered', 'level.flags', `the read-first flag "${id}" has no answer`);
  }

  const notes = isObject(prep.notes) ? prep.notes : {};
  // The voice: the headline does not lead with a removal, no change's first sentence leads with what no longer happens, and no
  // hype. A new cut only, which is format 4.
  if (names) for (const { rule, at, message } of voice4(prep)) add(rule, at, message);
  // Every item of a kind other than Before you upgrade has a name of 2 to 4 words and text of 300 characters or fewer:
  // the #releases post shows them as a bulleted list. Every Before you upgrade item starts with its condition (`If`,
  // `When`, `Before`, `Once` or `Only`). Each `covers` entry is a PR in the range.
  arrayOf(itemList).forEach((item, i) => {
    if (!isObject(item)) return;
    const where = `${itemsAt}[${i}]`;
    const step = item.kind === BEFORE_YOU_UPGRADE;
    if (names && !step) {
      if (typeof item.name !== 'string' || !item.name.trim()) add('item-name-missing', `${where}.name`, 'is missing: name the item in 2 to 4 words, as the #releases post shows it');
      else {
        const n = countWords(item.name);
        if (n < ITEM_NAME_WORDS[0] || n > ITEM_NAME_WORDS[1]) add('item-name-length', `${where}.name`, `is ${n} word${n === 1 ? '' : 's'}; an item's name is ${ITEM_NAME_WORDS[0]} to ${ITEM_NAME_WORDS[1]}`);
      }
      if (typeof item.text === 'string' && [...item.text.trim()].length > ITEM_TEXT_MAX) {
        add('item-text-too-long', `${where}.text`, `is ${[...item.text.trim()].length} characters; an item's text is ${ITEM_TEXT_MAX} or fewer`);
      }
    }
    if (names && step && typeof item.text === 'string' && item.text.trim() && !STEP_CONDITION.test(item.text.trim())) {
      add('step-condition', `${where}.text`, 'does not start with its condition: say who must act and when, starting with If, When, Before, Once or Only');
    }
    arrayOf(item.covers).forEach((n, k) => {
      if (Number.isInteger(n) && !inRange.has(n)) add('covers-not-in-range', `${where}.covers[${k}]`, `#${n} is not a PR in the range`);
    });
  });

  // The notes cover every PR a user can see, each under that PR's own label. A new cut only: a prep cut earlier is read as it
  // was cut. Both rules read the report's `internal` list and the groups the prep itself gives; whether a PR sits in the right
  // group is the prep run's judgement, never this lint's.
  if (names) {
    const items = arrayOf(itemList);
    const notesCovered = new Set();
    items.forEach((item) => arrayOf(isObject(item) ? item.covers : undefined).forEach((n) => notesCovered.add(n)));
    for (const group of GROUPS.filter((g) => g !== 'Internal')) {
      for (const n of arrayOf(groups[group])) {
        if (!Number.isInteger(n) || !inRange.has(n) || notesCovered.has(n)) continue;
        add('pr-no-change', 'changes', `#${n} is grouped ${group} and no change covers it: write a change of kind ${group} for it, or group the PR Internal if no user sees it`);
      }
    }
    // An item takes the label of the group of at least one PR it covers. Two items are the exception: a removal's own item
    // is `What's new`, and the step for a change that refuses what worked before is `Before you upgrade`, each though its
    // PR keeps its own group.
    items.forEach((item, i) => {
      if (!isObject(item) || !KINDS.includes(item.kind) || item.kind === BEFORE_YOU_UPGRADE) return;
      if (item.kind === "What's new" && isRemovalItem(item)) return;
      // A PR grouped Internal has no label to give. Only a release with no other PR may have an item that covers just those: the
      // release check asks it notes (`notes-needed`) though no user sees a change. Anywhere else such an item has no group to take.
      const prs = arrayOf(item.covers).filter((n) => Number.isInteger(n) && inRange.has(n) && groupsOf.has(n) && !(allInternal && groupsOf.get(n).has('Internal')));
      if (!prs.length || prs.some((n) => groupsOf.get(n).has(item.kind))) return;
      const sitsIn = [...new Set(prs.flatMap((n) => [...groupsOf.get(n)]))].filter((g, _, all) => g !== 'Internal' || all.length === 1);
      if (sitsIn.length === 1 && sitsIn[0] === 'Internal') {
        add('change-kind', `${itemsAt}[${i}].kind`, `is ${item.kind}, but the PR${prs.length === 1 ? '' : 's'} it covers (${prs.map((n) => `#${n}`).join(', ')}) ${prs.length === 1 ? 'is' : 'are'} grouped Internal, which no user sees: cover a PR grouped ${item.kind}, or leave the change out`);
        return;
      }
      add('change-kind', `${itemsAt}[${i}].kind`, `is ${item.kind}, but the PR${prs.length === 1 ? '' : 's'} it covers (${prs.map((n) => `#${n}`).join(', ')}) ${prs.length === 1 ? 'is' : 'are'} grouped ${sitsIn.join(', ')}: give the change the label of its PR's group (${sitsIn[0]}), or cover a PR grouped ${item.kind}`);
    });
  }

  // Format 4: every Infrastructure change says what customers would notice if it went wrong (`ifWrong`), and no other change
  // has one. This runs on every read: an Infrastructure change with no `ifWrong` gives a message nothing to show.
  if (f4) {
    arrayOf(prep.changes).forEach((c, i) => {
      if (!isObject(c)) return;
      const at = `changes[${i}].ifWrong`;
      const has = Object.hasOwn(c, 'ifWrong');
      if (c.kind === INFRASTRUCTURE) {
        if (!has || typeof c.ifWrong !== 'string' || !c.ifWrong.trim()) {
          if (!has || typeof c.ifWrong === 'string') add('if-wrong-missing', at, `is ${has ? 'empty' : 'missing'}: an ${INFRASTRUCTURE} change says what customers would notice if it went wrong, such as "Scheduled pipelines would start late, or fail with an error."`);
        } else if (saysUnseen(straight(c.ifWrong))) {
          add('if-wrong-unseen', at, 'says customers would notice nothing: say what they would notice if this change went wrong');
        }
      } else if (has) {
        add('if-wrong-not-infrastructure', at, `is only for an ${INFRASTRUCTURE} change: this one is ${typeof c.kind === 'string' ? c.kind : 'of no kind'}; take ifWrong out`);
      }
    });
    // What the approver must check before approving is one sentence: the ask says it as one.
    const check = isObject(prep.report) ? prep.report.checkFirst : undefined;
    if (typeof check === 'string' && check.trim() && firstSentence(check) !== check.replace(/\s+/g, ' ').trim()) {
      add('check-first-sentence', 'report.checkFirst', 'is more than one sentence: say what the approver must check before approving in one');
    }
  }

  // Each change of the report names PRs in the range too, and every PR a user can see is in some change.
  const report = isObject(prep.report) ? prep.report : {};
  // A format-4 report has no changes of its own (`changes-moved` names one it still holds): its change list is read above.
  const reportChanges = f4 ? undefined : report.changes;
  const covered = new Set();
  arrayOf(reportChanges).forEach((entry, i) => {
    (isObject(entry) && Array.isArray(entry.covers) ? entry.covers : []).forEach((n, k) => {
      covered.add(n);
      if (Number.isInteger(n) && !inRange.has(n)) add('covers-not-in-range', `report.changes[${i}].covers[${k}]`, `#${n} is not a PR in the range`);
    });
  });
  // A security fix no user sees may be said as an internal change instead: the page leads with it.
  const internalCovered = new Set();
  arrayOf(report.internal).forEach((entry, i) => {
    (isObject(entry) && Array.isArray(entry.covers) ? entry.covers : []).forEach((n, k) => {
      internalCovered.add(n);
      if (Number.isInteger(n) && !inRange.has(n)) add('covers-not-in-range', `report.internal[${i}].covers[${k}]`, `#${n} is not a PR in the range`);
    });
  });
  // A full list (5 rows) may leave PRs out: the page counts them as "Also N more changes".
  if (Array.isArray(reportChanges) && reportChanges.length < 5) {
    for (const group of GROUPS.filter((g) => g !== 'Internal')) {
      for (const n of arrayOf(groups[group])) {
        if (!Number.isInteger(n) || !inRange.has(n) || covered.has(n)) continue;
        if (group === 'Security' && internalCovered.has(n)) continue;
        add('pr-no-change', 'report.changes', `#${n} is grouped ${group} and no change covers it: say what it changes for a user`);
      }
    }
  }
  arrayOf(reportChanges).forEach((c, i) => {
    if (!isObject(c) || typeof c.label !== 'string') return;
    const n = countWords(c.label);
    if (n < LABEL_WORDS[0] || n > LABEL_WORDS[1]) add('label-length', `report.changes[${i}].label`, `is ${n} word${n === 1 ? '' : 's'}; a label is ${LABEL_WORDS[0]} to ${LABEL_WORDS[1]}`);
  });

  // The changes no user sees, each in 12 words or fewer: every release with an Internal PR has them, and no other.
  const internal = arrayOf(groups.Internal).filter((n) => Number.isInteger(n) && inRange.has(n));
  if (Array.isArray(report.internal)) {
    if (!internal.length && !report.internal.some((x) => isObject(x) && arrayOf(x.covers).some((n) => arrayOf(groups.Security).includes(n)))) {
      add('internal-unneeded', 'report.internal', 'no PR is grouped Internal: leave internal out');
    }
    report.internal.forEach((x, i) => {
      if (isObject(x) && typeof x.text === 'string' && countWords(x.text) > INTERNAL_MAX_WORDS) add('internal-too-long', `report.internal[${i}].text`, `is ${countWords(x.text)} words; an internal change is ${INTERNAL_MAX_WORDS} or fewer`);
    });
  } else if (internal.length && isObject(prep.report)) {
    add('internal-missing', 'report.internal', `${internal.length} PR${internal.length === 1 ? ' is' : 's are'} grouped Internal: say each change no user sees, in ${INTERNAL_MAX_WORDS} words or fewer`);
  }

  // The headline is 8 words or fewer, and the safety answer starts with its answer word.
  const headline = f4 ? prep.headline : report.headline;
  if (typeof headline === 'string' && countWords(headline) > HEADLINE_MAX_WORDS) {
    add('headline-too-long', f4 ? 'headline' : 'report.headline', `is ${countWords(headline)} words; the headline is ${HEADLINE_MAX_WORDS} or fewer`);
  }
  // The Slack ask's paragraph: a new cut needs it (`names`), as the notes' names are; a prep file cut before it existed is read as it is.
  if (names && isObject(prep.report)) {
    if (typeof report.ask !== 'string' || !report.ask.trim()) {
      add('ask-missing', 'report.ask', `is missing: write the paragraph the Slack ask posts, starting "This release", ${ASK_WORDS[0]} to ${ASK_WORDS[1]} words, as in: "${ASK_EXAMPLE}"`);
    } else {
      const n = countWords(report.ask);
      if (!ASK_START.test(report.ask.trim())) add('ask-start', 'report.ask', 'does not start with "This release"');
      if (n < ASK_WORDS[0] || n > ASK_WORDS[1]) add('ask-length', 'report.ask', `is ${n} words; the ask's paragraph is ${ASK_WORDS[0]} to ${ASK_WORDS[1]}`);
    }
  }
  const safety = isObject(report.safety) ? report.safety : {};
  if (typeof safety.answer === 'string') {
    const first = (safety.answer.trim().split(/[\s,.:;!?]+/)[0] || '').toLowerCase();
    if (!ANSWER_WORDS.includes(first)) add('safety-no-answer', 'report.safety.answer', `does not start with its answer: start with one of ${ANSWER_WORDS.map((w) => w.replace(/^./, (c) => c.toUpperCase())).join(', ')}`);
    if (countWords(safety.answer) > SAFETY_ANSWER_MAX_WORDS) add('safety-answer-too-long', 'report.safety.answer', `is ${countWords(safety.answer)} words; the answer is ${SAFETY_ANSWER_MAX_WORDS} or fewer`);
  }
  if (typeof safety.why === 'string' && countWords(safety.why) > SAFETY_WHY_MAX_WORDS) {
    add('safety-why-too-long', 'report.safety.why', `is ${countWords(safety.why)} words; why is one line of ${SAFETY_WHY_MAX_WORDS} or fewer`);
  }

  // What customers notice during the deploy is one line of 15 words or fewer.
  if (typeof report.duringDeploy === 'string' && countWords(report.duringDeploy) > DURING_DEPLOY_MAX_WORDS) {
    add('during-deploy-too-long', 'report.duringDeploy', `is ${countWords(report.duringDeploy)} words; it is one line of ${DURING_DEPLOY_MAX_WORDS} or fewer`);
  }
  // An urgent fix is a patch cut from the production tag: its facts are a patch's (`shipyard facts --fixes`), whose range
  // starts at the repo's newest release tag and whose changes are fixes already merged into the work branch. A release cut
  // from the work branch (`develop`) holds what is not yet in production, so it is no urgent fix, whichever branch its run
  // started on.
  if (report.urgent === true) {
    if (bumpIs !== 'patch') add('urgent-not-patch', 'report.urgent', 'is true on a release whose level is not patch: only a patch cut from the production tag is an urgent fix');
    if (facts.firstRelease) add('urgent-first-release', 'report.urgent', 'is true on a first release, which has no production tag to cut from');
    if (!facts.patch) {
      add('urgent-not-from-production', 'report.urgent', 'is true, but this release is not a patch cut from the production tag: an urgent fix is a patch, whose facts name its fixes (shipyard facts --fixes), not a release of the work branch');
    }
  }

  // Release notes are public: no internal term, private link or path into the product's source.
  const ctx = {
    publicRepos: new Set([
      ...(facts.repo.private ? [] : [facts.repo.name.toLowerCase()]),
      ...(facts.publicRepos || []).map((r) => r.toLowerCase()),
    ]),
    privateHosts: (facts.privateHosts || []).map((h) => h.trim().toLowerCase()),
  };
  const terms = facts.internalTerms.map(termPattern);
  for (const { at, text, reference } of (f4 ? publishedTexts4(prep) : notesTexts(notes))) {
    if (terms.some((re) => re.test(text))) add('internal-term', at, 'holds an internal term from the facts\' internalTerms');
    const links = text.match(URL_RE) || [];
    const words = text.replace(URL_RE, ' ').split(WORD_SPLIT).map(stripMarks);
    if (links.some((raw) => isPrivateLink(raw.replace(/[.,;:!?\u2014\u2013\u2026]+$/, ''), ctx)) || words.some((w) => isPrivateBareHost(w, ctx))) {
      add('private-link', at, 'holds a link to a private repo or an internal page');
    }
    if (!reference && words.some((w) => isFilePath(w, { notes: true }))) add('file-path', at, 'holds a path into the product\'s source: a source folder, a source file or a line number');
  }

  // A public repo's release PR, the prep job's comment and the ask are public too, so every text they show is held to the same two
  // rules as the notes: no internal term and no private link. The notes are checked above. The report's texts above the folds already
  // refuse an internal term as `approver-term`, so only what that rule does not read is checked for the term here: the notes for the
  // release manager, the level's reasons and the answers to the read-first flags. Each is checked for a private link. A private repo's
  // texts are read by its own people, so none of this applies there.
  if (!facts.repo.private) {
    const shown = [
      ...approverTextsOf(prep).map(({ at, text }) => ({ at, text, term: false })),
      ...personStepTexts(prep.report).map(({ at, text }) => ({ at, text, term: false })),
      ...arrayOf(report.managerNotes).map((text, i) => ({ at: `report.managerNotes[${i}]`, text, term: true })),
      ...arrayOf(level.reasons).map((text, i) => ({ at: `level.reasons[${i}]`, text, term: true })),
      ...arrayOf(level.flags).map((f, i) => ({ at: `level.flags[${i}].answer`, text: f && f.answer, term: true })),
    ].filter((t) => typeof t.text === 'string');
    for (const { at, text, term } of shown) {
      if (term && terms.some((re) => re.test(text))) add('internal-term', at, 'holds an internal term from the facts\' internalTerms: a public repo\'s release shows this text to the public');
      const links = text.match(URL_RE) || [];
      const words = text.replace(URL_RE, ' ').split(WORD_SPLIT).map(stripMarks);
      if (links.some((raw) => isPrivateLink(raw.replace(/[.,;:!?\u2014\u2013\u2026]+$/, ''), ctx)) || words.some((w) => isPrivateBareHost(w, ctx))) {
        add('private-link', at, 'holds a link to a private repo or an internal page: a public repo\'s release shows this text to the public');
      }
    }
  }

  // Above the folds: no word of how Shipyard runs a release, no internal term of the repo, and no number, commit,
  // path, config key or HTML code.
  const aboveTerms = [...ABOVE_FOLD_TERMS, ...facts.internalTerms].map(termPattern);
  for (const { at, text } of approverTextsOf(prep)) {
    for (const [rule, message] of notPlain(text, aboveTerms)) add(rule, at, message);
  }
  const internalOnly = facts.internalTerms.map(termPattern);
  for (const { at, text } of personStepTexts(prep.report)) {
    for (const [rule, message] of notPlain(text, internalOnly)) add(rule, at, message);
  }

  // The top of the page, rendered as the cut writes it with every row the record can add: its lines, paragraphs and cells.
  if (!problems.length) {
    const { renderTop } = require('./changelog'); // required here: changelog.js requires this file
    const tag = `${facts.tagPrefix || ''}0.0.0`;
    const top = renderTop({ facts: { ...facts, range: facts.range || { from: tag } }, prep, tag, status: null, lint: true });
    const render = (p) => renderTop({ facts: { ...facts, range: facts.range || { from: tag } }, prep: p, tag, status: null, lint: true });
    for (const [rule, message] of topProblems(top, topSources(prep, top, render))) add(rule, 'report', message);
  }

  // The report: 300 words or fewer.
  const words = reportTexts(prep.report, f4 ? { headline: prep.headline } : {}).reduce((sum, t) => sum + countWords(t), 0);
  if (words > REPORT_MAX_WORDS) {
    add('report-too-long', 'report', `is ${words} words; the report is ${REPORT_MAX_WORDS} words or fewer`);
  }

  return problems;
}

module.exports = {
  KINDS, GROUPS, BEFORE_YOU_UPGRADE, INFRASTRUCTURE, ITEM_NAME_WORDS, ITEM_TEXT_MAX, isBeforeYouUpdate, REPORT_MAX_WORDS, ABOVE_FOLD_TERMS, ANSWER_WORDS, HEADLINE_MAX_WORDS, ASK_WORDS, ASK_EXAMPLE, TOP_MAX_LINES, PARAGRAPH_MAX_WORDS, CELL_MAX_WORDS, CHANGES_TABLE_HEADER, FACTS_SCHEMA, LintError, FORMAT_1_MESSAGE, FORMAT_2_MESSAGE, FORMAT_3_MESSAGE, productOf,
  INTERNAL_MAX_WORDS, DURING_DEPLOY_MAX_WORDS, SAFETY_ANSWER_MAX_WORDS, SAFETY_WHY_MAX_WORDS, topLines, topProblems,
  voice4, firstSentence, REMOVAL_WORDS, HYPE_WORDS, MOVED_IN_FORMAT_4,
  checkFacts, lintPrep, notesNeededBy, isPrivateLink, isPrivateBareHost, isFilePath, countWords, reportTexts, approverTexts, approverTextsOf, termPattern, notPlain,
};
