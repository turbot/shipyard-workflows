'use strict';

// `shipyard ci-workflows --repo <owner>/<name> --ref <commit>`: print the PR test workflows the record runs for a release PR, as a
// comma-separated list and a newline: the files of the repo's `.github/workflows` at that commit that `ciWorkflowsOf`
// (lib/router-inputs.js) picks, each once. `record.yml` asks it of the release PR's head, so the record runs the files the head
// holds, not the ones the event's ref holds (the default branch, for a `record` dispatch, may have moved from `ci.yml` to `test-pr.yml`
// since the release branch was cut; #993). The files are read through GitHub as text and never run. A commit with no workflows folder
// prints an empty line. Needs `GITHUB_TOKEN` (or `GH_TOKEN`) with `contents: read`. Exit 2 with `shipyard ci-workflows: <why>` when
// GitHub cannot be read (a 404 on the folder is no workflows, any other answer is an error), the commit is not a full commit ID, or an
// option is wrong.

const { createClient, GitHubError } = require('./github');
const { ciWorkflowsOf } = require('./router-inputs');
const { ReleaseError } = require('./release-git');
const { parseOptions, need } = require('./release-args');

const USAGE = 'usage: shipyard ci-workflows --repo <owner>/<name> --ref <commit>';
const FLAGS = { '--repo': 'repo', '--ref': 'ref' };
const FOLDER = '.github/workflows';
// The names a workflow can be run by (record.yml holds its list to the same pattern): another file is not one of them.
const WORKFLOW_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*\.ya?ml$/;

const oneLine = (s) => String(s).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/^::/, ': :');

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS);
    if (opts.help) {
      out.write(`${USAGE}\n\nPrints the workflow files the record runs (test-pr.yml, and each file holding a job named ci) at the commit, comma-separated, each once, and a newline. Prints an empty line when there are none. Needs GITHUB_TOKEN.\n`);
      return 0;
    }
    const repo = need(opts, 'repo', '--repo');
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new ReleaseError('--repo must be <owner>/<name>');
    const ref = need(opts, 'ref', '--ref');
    if (!/^[0-9a-f]{40}$/.test(ref)) throw new ReleaseError('--ref must be a full commit ID');
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token && !io.github) throw new ReleaseError('ci-workflows needs GITHUB_TOKEN');
    const github = io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, sleep: io.sleep });
    const names = (await github.listFolder(repo, FOLDER, ref)).filter((n) => WORKFLOW_NAME.test(n)).sort();
    const files = [];
    for (const name of names) {
      const text = await github.getFileText(repo, `${FOLDER}/${name}`, ref);
      if (text === null) throw new ReleaseError(`${FOLDER}/${name} listed at ${ref.slice(0, 7)} could not be read`);
      files.push({ file: name, text });
    }
    out.write(`${ciWorkflowsOf(files).join(',')}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ReleaseError || e instanceof GitHubError) {
      err.write(`shipyard ci-workflows: ${oneLine(e.message)}\n${e instanceof ReleaseError && /^(unknown option|unexpected argument|--)/.test(e.message) ? `${USAGE}\n` : ''}`);
      return 2;
    }
    throw e;
  }
}

module.exports = { run, USAGE };
