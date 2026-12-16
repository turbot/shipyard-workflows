'use strict';

// The text of each workflow file of a repo at a commit (`.github/workflows/*.yml` and `*.yaml`), read from git only: a
// workflow file is text here, never run. A parked file (`.github/pending/`) is not a workflow, so it is not read.

const { git, ReleaseError } = require('./release-git');

const WORKFLOWS = '.github/workflows';

// Each entry of `.github/workflows/` at a commit, as `{ mode, type, object, file }`, from `git ls-tree -z`: a name holding a
// quote, a backslash or a newline comes back as it is, where the listing without `-z` quotes it, and the quoted name is never
// read (#1233). Throws a ReleaseError when the commit cannot be listed.
function workflowEntries(dir, rev) {
  const listed = git(dir, ['ls-tree', '-z', rev, `${WORKFLOWS}/`]);
  return listed.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, object] = line.slice(0, tab).split(' ');
    return {
      mode, type, object, file: line.slice(tab + 1),
    };
  });
}

// Each file's path and text, or [] for a commit with no workflows or one that cannot be read.
function workflowFiles(dir, rev) {
  let entries;
  try {
    entries = workflowEntries(dir, rev);
  } catch (e) {
    if (e instanceof ReleaseError) return [];
    throw e;
  }
  const files = [];
  for (const { file } of entries.filter((e) => /\.ya?ml$/.test(e.file))) {
    const text = git(dir, ['show', `${rev}:${file}`], { allowFail: true });
    if (text) files.push({ file, text });
  }
  return files;
}

/**
 * Every workflow file of a commit, for a check that must fail closed (rule 14 of the release check, for a Terraform provider):
 * each entry of `.github/workflows/` named `.yml` or `.yaml`, in any case, as `{ file, text }`, or `{ file, error }` for one that
 * is not a plain file (a link, a folder, a submodule) or whose text cannot be read. A commit whose folder cannot be listed is one
 * `{ file: '.github/workflows/', error }`. Any other entry is not a workflow GitHub runs, and GitHub runs none in a folder below.
 * @param {string} dir a checkout holding the commit
 * @param {string} rev the commit
 * @returns {{file: string, text?: string, error?: string}[]}
 */
function everyWorkflowFile(dir, rev) {
  let entries;
  try {
    entries = workflowEntries(dir, rev);
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    return [{ file: `${WORKFLOWS}/`, error: `the folder cannot be listed: ${e.message}` }];
  }
  const out = [];
  for (const { mode, type, object, file } of entries) {
    if (!/\.ya?ml$/i.test(file)) continue;
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      out.push({ file, error: `it is not a plain file (git mode ${mode}, ${type}), so its text is not known` });
      continue;
    }
    try {
      out.push({ file, text: git(dir, ['cat-file', 'blob', object]) });
    } catch (e) {
      if (!(e instanceof ReleaseError)) throw e;
      out.push({ file, error: e.message });
    }
  }
  return out;
}

// The files' texts, or [] for a commit with no workflows or one that cannot be read.
const workflowTexts = (dir, rev) => workflowFiles(dir, rev).map((f) => f.text);

module.exports = { workflowTexts, workflowFiles, everyWorkflowFile };
