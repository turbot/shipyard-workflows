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

// Why `.github` or `.github/workflows` at a commit is not a plain folder, or null when each is one or is not there. Listing the
// folder's path finds nothing below a link (or a submodule) in its place, so a commit whose `.github/workflows` is a link would list
// no workflow at all (#1241). Throws a ReleaseError when the commit cannot be listed.
function folderProblem(dir, rev) {
  for (const part of ['.github', WORKFLOWS]) {
    const [line] = git(dir, ['ls-tree', '-z', rev, '--', part]).split('\0').filter(Boolean);
    if (line === undefined) return null;
    const [mode, type] = line.slice(0, line.indexOf('\t')).split(' ');
    if (type !== 'tree' || mode !== '040000') return `\`${part}\` is not a plain folder (git mode ${mode}, ${type}), so the workflows GitHub runs are not known`;
  }
  return null;
}

/**
 * Every workflow file of a commit, for a check that must fail closed (rule 14 of the release check, for a Terraform provider):
 * each entry of `.github/workflows/` named `.yml` or `.yaml`, in any case, as `{ file, text }`, or `{ file, error }` for one that
 * is not a plain file (a link, a folder, a submodule) or whose text cannot be read. A commit whose folder cannot be listed, or whose
 * `.github` or `.github/workflows` is not a plain folder (a link, a submodule), is one `{ file: '.github/workflows/', error }`. Any
 * other entry is not a workflow GitHub runs, and GitHub runs none in a folder below.
 * @param {string} dir a checkout holding the commit
 * @param {string} rev the commit
 * @returns {{file: string, text?: string, error?: string}[]}
 */
function everyWorkflowFile(dir, rev) {
  let entries;
  try {
    const problem = folderProblem(dir, rev);
    if (problem !== null) return [{ file: `${WORKFLOWS}/`, error: problem }];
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
