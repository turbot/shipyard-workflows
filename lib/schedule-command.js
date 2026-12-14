'use strict';

// `shipyard schedule [--live | --shadow | --decide-only] [--repo <owner>/<name>[,<owner>/<name>...] [--branch <name>]] [--org <org>] ...`:
// decide which release repos the central start would start this hour (lib/schedule.js), run the exact check of each
// due repo on a partial clone and file its prep job (lib/schedule-file.js), and print one line for each. The mode is
// shadow (the default: decide and log, file nothing) or live (file, but only for a repo whose default branch already
// holds `.github/shipyard.yml`). A run (but `--decide-only` and `--repo`) first starts the repo of each PR merged lately
// with the `release:now` label, whatever the area's start time (lib/schedule-release-now.js). `--repo` starts the repos
// it names (one, or several separated by commas or spaces) at once, whatever the time; a name that is not a release repo
// is refused by name and the others still start. `--report` makes or updates the week's report issue, and `--report-if-due` makes it only when the
// clock and the issues say it is missing (lib/schedule-report.js). A run that is not `--decide-only` and names no `--repo` ends by looking
// for repos on `.github/shipyard.yml` with no `release_area`: it fails the run, and a live one posts their names to Slack (lib/schedule-unset.js). A run that is not
// `--decide-only`, given `--shipyard-sha <commit>` (the live `v0`: the published workflow's own commit), also asks every open release PR of the repos it covers whose
// release check failed on an older Shipyard to check again, with one `/recheck` comment (lib/recheck.js; in shadow it posts nothing). Just before that, once the
// running Shipyard's version is known, it cuts again each open release PR whose release data was cut two or more minor versions back, or
// holds it with one `/recheck` comment saying why (lib/schedule-recut.js); the recheck leaves those PRs to it. After the recheck, the hourly run (not `--repo`) keeps one
// comment on each of Shipyard's own open release PRs into `main` naming the other repos' release PRs that release's `v0` move will leave
// unreadable (lib/schedule-unreadable.js; in shadow it writes nothing). The run lists each repo's open
// PRs once, for every pass (decision 10 of #1025). The token comes from the
// environment (`GITHUB_TOKEN`, else `GH_TOKEN`), never from a file of a repo or a flag. Exit 0 when every repo was
// decided and every due one checked (and filed, live); 1 when GitHub failed on a repo, or the exact check or the filing
// of one failed (the rest are still done, and the run names each at the end); 2 when the run could not decide at all: no
// token, no list of repos, no areas file, a bad option.

const fs = require('node:fs');
const { createClient, GitHubError } = require('./github');
const { ReleaseError, Refusal } = require('./release-git');
const { parseOptions } = require('./release-args');
const {
  decideAll, releaseRepos, lineOf, PROPERTY,
} = require('./schedule');
const { BRANCH } = require('./start-config');
const { fileRepo, filingLine, failed } = require('./schedule-file');
const { runReleaseNow, releaseNowLine, releaseNowFailed } = require('./schedule-release-now');
const {
  runRecheck, recheckLine, recheckCountLine, recheckFailed,
} = require('./recheck');
const {
  runRecut, recutLine, recutCountLine, recutFailed,
} = require('./schedule-recut');
const {
  runUnreadable, unreadableLine, unreadableCountLine, unreadableFailed,
} = require('./schedule-unreadable');
const { currentOf } = require('./shipyard-version');
const { partialClone } = require('./partial-clone');
const { createSlackClient } = require('./slack');
const { CHANNEL, FILE: SHIPYARD_YML, checkNoArea } = require('./schedule-unset');
const {
  isoWeek, mondayOf, dueWeek, checkRepo, postReport, reportLine, refreshStuck,
} = require('./schedule-report');
const {
  findStuck, nameStuck, stuckLine, stuckWaitingLine, stuckClearLine, stuckCountLine,
} = require('./stuck');

const USAGE = 'usage: shipyard schedule [--live | --shadow | --decide-only | --report | --report-if-due] [--repo <owner>/<name>[,<owner>/<name>...] [--branch <name>]] [--org <org>] [--areas-repo <owner>/<name> | --areas-file <path>] [--property <name>] [--families <folder>] [--shipyard-sha <commit>] [--now <time>] [--json] [--out <result.json>]';
const FLAGS = {
  '--org': 'org', '--areas-repo': 'areasRepo', '--areas-file': 'areasFile', '--property': 'property', '--families': 'families', '--now': 'now', '--out': 'out', '--repo': 'repo', '--branch': 'branch', '--shipyard-sha': 'shipyardSha',
};
const SWITCHES = {
  '--json': 'json', '--live': 'live', '--shadow': 'shadow', '--decide-only': 'decideOnly', '--report': 'report', '--report-if-due': 'reportIfDue',
};
const REPO = /^[^/\s]+\/[^/\s]+$/;
// A start by hand names this many repos at most: each is cloned and checked in turn inside one run's time limit.
const MOST_BY_HAND = 25;
const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const PROPERTY_NAME = /^[A-Za-z0-9_.-]{1,75}$/;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const AREAS_PATH = 'org/areas.yml';

async function areasText({ opts, github, areasRepo }) {
  if (opts.areasFile) {
    try {
      return fs.readFileSync(opts.areasFile, 'utf8');
    } catch (e) {
      throw new ReleaseError(`cannot read the areas file ${opts.areasFile}: ${e.code || e.message}`);
    }
  }
  // The areas file is read at the default branch of its repo, as org/README.md says.
  const branch = await github.defaultBranch(areasRepo);
  if (!branch) throw new ReleaseError(`${areasRepo} was not found, so its ${AREAS_PATH} could not be read`);
  const text = await github.getFileText(areasRepo, AREAS_PATH, branch);
  if (text === null) throw new ReleaseError(`${AREAS_PATH} is not in ${areasRepo} at ${branch}`);
  return text;
}

async function run(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  try {
    const opts = parseOptions(argv, FLAGS, { families: 'families' }, SWITCHES);
    if (opts.help) {
      out.write(`${USAGE}\n\nSee docs/release-schedule.md for the rule, the calls it makes and the decisions it prints.\n`);
      return 0;
    }
    const here = env.GITHUB_REPOSITORY && REPO.test(env.GITHUB_REPOSITORY) ? env.GITHUB_REPOSITORY : null;
    const org = opts.org || (here && here.split('/')[0]);
    if (!org || !ORG.test(org)) throw new ReleaseError('--org is required, as the name of the org (or set GITHUB_REPOSITORY)');
    const areasRepo = opts.areasRepo || here;
    if (!opts.areasFile && (!areasRepo || !REPO.test(areasRepo))) throw new ReleaseError('--areas-repo is required, as <owner>/<name> (or set GITHUB_REPOSITORY), unless --areas-file names a file');
    if (opts.areasFile && opts.areasRepo) throw new ReleaseError('give --areas-repo or --areas-file, not both');
    if (opts.live && opts.shadow) throw new ReleaseError('give --live or --shadow, not both');
    const reporting = Boolean(opts.report || opts.reportIfDue);
    if (opts.report && opts.reportIfDue) throw new ReleaseError('give --report or --report-if-due, not both');
    if (reporting && (opts.live || opts.shadow || opts.decideOnly || opts.repo !== undefined || opts.branch !== undefined)) {
      throw new ReleaseError('give --report and --report-if-due alone: they take neither --live, --shadow, --decide-only, --repo nor --branch');
    }
    if (opts.shipyardSha !== undefined && !/^[0-9a-f]{40}$/.test(opts.shipyardSha)) throw new ReleaseError('--shipyard-sha must be the live Shipyard commit, 40 lower-case hex characters');
    if (reporting && opts.shipyardSha !== undefined) throw new ReleaseError('give --report and --report-if-due without --shipyard-sha: the report asks no PR to check again');
    if (opts.decideOnly && (opts.live || opts.shadow || opts.repo !== undefined)) throw new ReleaseError('give --decide-only alone: it takes neither --live, --shadow nor --repo');
    const names = opts.repo === undefined ? null : repoNames(opts.repo);
    if (names && !names.length) throw new ReleaseError('--repo must name at least one repo, as <owner>/<name>');
    if (names && names.length > MOST_BY_HAND) throw new ReleaseError(`--repo names ${names.length} repos: start at most ${MOST_BY_HAND} in one run`);
    if (opts.branch !== undefined && names && names.length > 1) throw new ReleaseError('give --branch with one --repo: it names the work branch of that one repo');
    if (opts.branch !== undefined && opts.repo === undefined) throw new ReleaseError('give --branch with --repo: it names the work branch of the one repo to start');
    if (opts.branch !== undefined && !BRANCH.test(opts.branch)) throw new ReleaseError('--branch must be a branch name');
    const property = opts.property || PROPERTY;
    if (!PROPERTY_NAME.test(property)) throw new ReleaseError('--property must be the name of a custom property');
    if (opts.now !== undefined && !ISO_WITH_ZONE.test(opts.now)) throw new ReleaseError('--now must be a time with its zone, such as 2026-11-24T09:07:00Z');
    const now = opts.now !== undefined ? Date.parse(opts.now) : (io.clock ? io.clock() : Date.now());
    if (!Number.isFinite(now)) throw new ReleaseError('--now is not a time');

    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (!token) throw new ReleaseError('GITHUB_TOKEN (or GH_TOKEN) is not set: the schedule takes its token from the environment');
    const github = memoisedPulls(io.github || createClient({ token, apiUrl: env.GITHUB_API_URL, sleep: io.sleep }));
    const clone = io.clone || (({ repo, dir }) => partialClone({
      repo, dir, token, ...(env.GITHUB_SERVER_URL ? { serverUrl: env.GITHUB_SERVER_URL } : {}),
    }));
    if (reporting) {
      return await runReport({
        opts, env, out, err, github, clone, org, areasRepo, here, property, now,
      });
    }
    const mode = opts.decideOnly ? 'decide-only' : opts.live ? 'live' : 'shadow';
    const fileOne = (row, more) => fileRepo({
      github, repo: row.repo, area: row.area, live: mode === 'live', clone, familiesDir: opts.families, now, ...more,
    });

    const text = await areasText({ opts, github, areasRepo });
    let decisions = [];
    const filings = [];
    let areaWarnings;
    let releaseNow = [];
    let noArea = null;
    let recheck = null;
    let recut = null;
    let unreadable = null;
    let stuck = null;
    const current = currentOf(io);
    // The release repos the recut and the recheck look at: every one the run covers, or the ones --repo names.
    let recheckRepos = [];
    if (names) {
      // A start by hand: the exact check and the filing, whatever the time. Only a release repo of the org is started.
      // Each name is its own start: one that is no release repo is refused by name, and the others still go.
      const found = await releaseRepos({
        github, org, areasText: text, property,
      });
      areaWarnings = found.areaWarnings;
      for (const name of names) {
        const row = REPO.test(name) && found.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
        if (row) recheckRepos.push(row);
      }
      for (const name of names) {
        const refuse = (reason) => ({
          repo: show(name), area: null, branch: opts.branch || null, trigger: 'by hand', outcome: 'refused', reason, notes: [], mode: 'shadow', code: 'refused',
        });
        if (!REPO.test(name)) {
          filings.push(refuse(`${show(name)} is not <owner>/<name>, so it was not started`));
          continue;
        }
        const row = found.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
        if (!row) {
          filings.push(refuse(`${show(name)} is not a release repo of ${org}: it has no ${property} property, so the schedule does not start it`));
        } else if (!found.areas[row.area]) {
          filings.push({ ...refuse(`the area ${JSON.stringify(row.area.slice(0, 60))} of the ${property} property of ${row.repo} is not in ${AREAS_PATH}, so it has no start time`), repo: row.repo, area: row.area });
        } else {
          filings.push(await fileOne(row, { byHand: true, branch: opts.branch, startedAt: new Date(now).toISOString() }));
        }
      }
      recut = await recutPass({
        github, repos: recheckRepos, opts, mode, current, clone, now,
      });
      recheck = await recheckPass({
        github, repos: recheckRepos, opts, mode, now, skip: recut && recut.skip,
      });
      unreadable = { skipped: 'a --repo run starts the repos it names and reads no other repo\'s release PRs' };
    } else {
      const found = await releaseRepos({
        github, org, areasText: text, property,
      });
      recheckRepos = found.repos;
      // A merged release:now PR starts its repo first, so the daily rule then sees that job and files no second one.
      if (mode !== 'decide-only') {
        releaseNow = await runReleaseNow({
          github, org, repos: found.repos, areas: found.areas, now, fileOne, home: here || areasRepo || null,
        });
      }
      const decided = await decideAll({
        github, org, areasText: text, now, property, familiesDir: opts.families, found,
      });
      areaWarnings = decided.areaWarnings;
      ({ decisions } = decided);
      if (mode !== 'decide-only') {
        // Each due repo in turn: one that fails is named at the end and the next is still started.
        for (const d of decisions.filter((x) => x.decision === 'due')) filings.push(await fileOne(d, { startedAt: d.since, cadence: d.cadence }));
        // An old cut is the recut's: cut again or held first, then left alone by the recheck.
        recut = await recutPass({
          github, repos: recheckRepos, opts, mode, current, clone, now,
        });
        recheck = await recheckPass({
          github, repos: recheckRepos, opts, mode, now, skip: recut && recut.skip,
        });
        // Shipyard's own release PR names the release PRs its `v0` move will leave unreadable.
        unreadable = await unreadablePass({
          github, repos: recheckRepos, selfRepo: here, mode, current,
        });
        // A repo on shipyard.yml with no release_area is no release repo, so no decision above names it: look for it last, so a
        // failure here leaves every start done. Only a live run posts to Slack (a shadow run changes nothing).
        const slack = io.slack || (env.SHIPYARD_SLACK_BOT_TOKEN
          ? createSlackClient({ token: env.SHIPYARD_SLACK_BOT_TOKEN, apiUrl: env.SLACK_API_URL || undefined }) : null);
        noArea = await checkNoArea({
          github, org, areaRepos: found.repos, slack, post: mode === 'live',
        });
        stuck = await stuckPass({
          github, repos: found.repos, slack, live: mode === 'live', now, home: here || areasRepo || null,
        });
      } else {
        recut = await recutPass({
          github, repos: [], opts, mode, current, clone, now,
        });
        unreadable = await unreadablePass({
          github, repos: [], selfRepo: here, mode, current,
        });
      }
    }

    const report = {
      at: new Date(now).toISOString(), org, mode, decisions, filings, releaseNow, noArea, recut: recut && recut.skip ? { ...recut, skip: [...recut.skip] } : recut, recheck, unreadable, stuck: stuck && {
        rows: stuck.rows, report: stuck.report, problems: stuck.problems, ...(stuck.waiting.length ? { waiting: stuck.waiting } : {}), ...(stuck.cleared.length ? { cleared: stuck.cleared } : {}),
      },
    };
    const recutOut = recutLines(recut);
    const recheckOut = recheckLines(recheck);
    const unreadableOut = unreadableLines(unreadable);
    if (opts.json) {
      out.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      for (const r of releaseNow) {
        out.write(`${releaseNowLine(r)}\n`);
        for (const n of r.notes) out.write(`  ${n}\n`);
      }
      for (const d of decisions) {
        out.write(`${lineOf(d)}\n`);
        for (const n of d.notes) out.write(`  ${n}\n`);
      }
      if (!decisions.length && !names) out.write(`No repo of ${org} has the ${property} property set.\n`);
      for (const f of filings) {
        out.write(`${filingLine(f)}\n`);
        for (const n of f.notes) out.write(`  ${n}\n`);
      }
      for (const line of recutOut.lines) out.write(`${line}\n`);
      for (const line of recheckOut.lines) out.write(`${line}\n`);
      for (const line of unreadableOut.lines) out.write(`${line}\n`);
      for (const line of noAreaLines(noArea)) out.write(`${line}\n`);
      for (const line of stuckLines(stuck, now)) out.write(`${line}\n`);
    }
    for (const w of areaWarnings) err.write(`${w}\n`);
    if (recutOut.notice) err.write(`${recutOut.notice}\n`);
    if (recheckOut.notice) err.write(`${recheckOut.notice}\n`);
    if (unreadableOut.notice) err.write(`${unreadableOut.notice}\n`);
    summary(env, decisions, filings, releaseNow, [...recutOut.lines, ...(recutOut.notice ? [recutOut.notice] : []), ...recheckOut.lines, ...(recheckOut.notice ? [recheckOut.notice] : []), ...unreadableOut.lines, ...(unreadableOut.notice ? [unreadableOut.notice] : []), ...noAreaLines(noArea), ...stuckLines(stuck, now)], names ? byHandLines(names, filings, mode === 'live') : []);
    annotateRecut(env, out, recut);
    annotateRecheck(env, out, recheck);
    annotateUnreadable(env, out, unreadable);
    if (names) annotate(env, out, filings, mode === 'live');
    if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    const broken = [
      ...decisions.filter((d) => d.decision === 'error').map((d) => `${d.repo} (${d.reason})`),
      ...filings.filter(failed).map((f) => `${f.repo} (${f.outcome}: ${f.reason})`),
      ...releaseNow.filter(releaseNowFailed).map((r) => `${r.repo ? `${r.repo}#${r.pr}` : 'release:now'} (${r.reason})`),
      ...(recut && recut.rows ? recut.rows.filter(recutFailed).map((r) => `recut of ${r.repo}${r.pr ? `#${r.pr}` : ''} (${r.reason})`) : []),
      ...(recheck && recheck.rows ? recheck.rows.filter(recheckFailed).map((r) => `recheck of ${r.repo}${r.pr ? `#${r.pr}` : ''} (${r.reason})`) : []),
      ...(unreadable && unreadable.rows ? unreadable.rows.filter(unreadableFailed).map((r) => `unreadable list of ${r.repo}${r.pr ? `#${r.pr}` : ''} (${r.reason})`) : []),
    ];
    if (broken.length) err.write(`shipyard schedule: failed for ${broken.join('; ')}\n`);
    // A repo with no release_area fails the run, and so does a check that could not be made or a post that did not go out.
    const noAreaProblems = noArea ? noArea.problems : [];
    for (const p of noAreaProblems) err.write(`shipyard schedule: ${String(p).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')}\n`);
    // A stuck release that could not be read or named fails the run too, so a person sees it and the next run tries again.
    const stuckProblems = stuck ? stuck.problems : [];
    for (const p of stuckProblems) err.write(`shipyard schedule: stuck: ${String(p).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')}\n`);
    return broken.length || noAreaProblems.length || stuckProblems.length ? 1 : 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err.write(`shipyard schedule: refused: ${String(e.message).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')}\n`);
      return 1;
    }
    if (!(e instanceof ReleaseError || e instanceof GitHubError)) throw e;
    err.write(`shipyard schedule: ${String(e.message).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')}\n`);
    if (/^(unknown option|unexpected argument|--\S+ (needs|is required)|give )/.test(e.message)) err.write(`${USAGE}\n`);
    return 2;
  }
}

// `--report` and `--report-if-due` (lib/schedule-report.js): the weekly report issue, in the schedule's own repo.
async function runReport({
  opts, env, out, err, github, clone, org, areasRepo, here, property, now,
}) {
  const home = here || opts.areasRepo;
  if (!home || !REPO.test(home)) throw new ReleaseError('the report needs the repo to make its issue in: set GITHUB_REPOSITORY, or give --areas-repo');
  let week = isoWeek(now);
  let monday = mondayOf(now);
  let current = null;
  if (opts.reportIfDue) {
    const due = dueWeek(now);
    if (!due) {
      out.write(`No release report is due: it is made from Sunday to Tuesday (now ${new Date(now).toISOString()}).\n`);
      return 0;
    }
    ({ week, monday } = due);
    current = due.sunday.slice(0, 10);
  }
  const warnings = [];
  const rows = async () => {
    const text = await areasText({ opts, github, areasRepo });
    const found = await releaseRepos({
      github, org, areasText: text, property,
    });
    warnings.push(...found.areaWarnings);
    readRepos = found.repos;
    const read = [];
    for (const row of found.repos) {
      read.push(await checkRepo({
        github, repo: row.repo, area: row.area, areas: found.areas, clone, familiesDir: opts.families, now,
      }));
    }
    return read;
  };
  // The stuck releases are read of the repos `rows` read, once the issue is to be written.
  let readRepos = [];
  const stuck = async () => findStuck({ github, repos: readRepos, now });
  const result = await postReport({
    github, repo: home, week, monday, updateExisting: Boolean(opts.report), current, now, rows, stuck,
  });
  if (opts.json) out.write(`${JSON.stringify({ at: new Date(now).toISOString(), org, report: result }, null, 2)}\n`);
  else out.write(`${reportLine(result)}\n`);
  for (const w of warnings) err.write(`${w}\n`);
  if (opts.out) fs.writeFileSync(opts.out, `${JSON.stringify({ at: new Date(now).toISOString(), org, report: result }, null, 2)}\n`);
  const unread = (result.rows || []).filter((r) => r.error);
  if (unread.length) err.write(`shipyard schedule: could not check ${unread.map((r) => `${r.repo} (${r.error})`).join('; ')}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Release report\n\n- ${reportLine(result)}\n`);
    } catch {
      // a courtesy: the output and the exit code are the result
    }
  }
  return unread.length ? 1 : 0;
}

// The stuck pass (lib/stuck.js): read the stuck releases, name each new one in its Slack channel, and bring the stuck list of the
// newest report up to date. Only a live run posts and writes; a shadow run says what it would. It never throws for GitHub or
// Slack: what failed is in `problems`, and the run fails with the rest of its work done.
async function stuckPass({
  github, repos, slack, live, now, home,
}) {
  const found = await findStuck({ github, repos, now });
  const named = await nameStuck({
    github, slack, items: found.items, clears: found.clears, live, now,
  });
  const problems = [...found.problems, ...named.problems];
  let report = null;
  if (live && home && REPO.test(home)) {
    try {
      report = await refreshStuck({
        github, repo: home, stuck: found, now,
      });
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      problems.push(`the stuck list of the release report could not be updated: ${e.message}`);
    }
  }
  return {
    items: found.items, waiting: found.waiting, rows: named.rows, cleared: named.cleared, problems, report,
  };
}

// The stuck pass's lines: one for each stuck release, the count, and what the report did.
function stuckLines(stuck, now) {
  if (!stuck) return [];
  const lines = stuck.rows.map((r) => stuckLine(r, now));
  lines.push(...(stuck.waiting || []).map((w) => stuckWaitingLine(w, now)), ...(stuck.cleared || []).map(stuckClearLine));
  if (stuck.items.length || stuck.problems.length) lines.push(stuckCountLine(stuck.items, stuck.rows));
  if (stuck.report && stuck.report.action !== 'none') lines.push(`stuck: the stuck list of release report ${stuck.report.week} (#${stuck.report.number}) was ${stuck.report.action === 'updated' ? 'brought up to date' : 'already current'}`);
  return lines;
}

// The names a start by hand was given: separated by commas, spaces or new lines, each once (a name is the same in any case).
function repoNames(text) {
  const seen = new Set();
  const names = [];
  for (const name of String(text).split(/[\s,]+/).filter(Boolean)) {
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names;
}

// A name a person typed, made safe to print on one line.
function show(name) {
  const t = String(name).replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
  return JSON.stringify(t.length > 80 ? `${t.slice(0, 79)}…` : t).slice(1, -1);
}

// Whether a start by hand left a job for its repo. A live run that only decided (`would-start`: the repo's default branch holds
// no .github/shipyard.yml, so it stays in shadow) filed none, though the check passed; a shadow run's `would-start` is what it was
// asked for.
const filedOne = (f, live) => f.outcome === 'started' || (f.outcome === 'would-start' && !live);

// Why nothing was filed, for the owner: the reason, or for a live run that stayed in shadow, the note that says why.
const whyNot = (f) => ((f.outcome === 'would-start' && (f.notes || []).find((n) => /^stays in shadow/.test(n))) || f.reason);

// What a start by hand was asked for and what came of it, in one line for the run's summary: a repo that was asked for and
// filed nothing is named there, with the reason, though the run may still be green (nothing to ship is no failure).
function byHandLines(names, filings, live) {
  const gone = filings.filter((f) => !filedOne(f, live));
  const lines = [`asked for ${names.length} repo${names.length === 1 ? '' : 's'} by hand: ${filings.length - gone.length} ${!live && filings.some((f) => f.outcome === 'would-start') ? 'would be filed' : 'filed'}, ${gone.length} not filed`];
  for (const f of gone) lines.push(`${f.repo} was asked for and nothing was filed for it: ${whyNot(f)}`);
  return lines;
}

// In Actions, a repo that was asked for by hand and filed nothing is an annotation on the run, so it shows on the run's page
// and not only in its log: a warning for a start that found nothing to file, an error for one that failed.
function annotate(env, out, filings, live) {
  if (env.GITHUB_ACTIONS !== 'true') return;
  const escape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const f of filings) {
    if (filedOne(f, live)) continue;
    const level = failed(f) ? 'error' : 'warning';
    out.write(`::${level} title=Release start::${escape(`${f.repo} was asked for by hand and nothing was filed for it: ${whyNot(f)}`)}\n`);
  }
}

// The run's client, with each repo's open PRs listed once for the whole run (decision 10 of #1025): the recut, the recheck and the start
// inside a recut read the same list. The list follows the run's own writes: a PR the run closes is dropped from it, and a PR it opens
// again (a recut's race), or a close GitHub answered with an error, drops the repo's list, so the next read fetches it again.
function memoisedPulls(github) {
  const lists = new Map();
  const keyOf = (repo) => String(repo).toLowerCase();
  const wrapped = Object.create(github);
  wrapped.listOpenPulls = async (repo) => {
    const key = keyOf(repo);
    if (!lists.has(key)) lists.set(key, await github.listOpenPulls(repo));
    return [...lists.get(key)];
  };
  wrapped.setPullState = async (repo, number, state) => {
    const key = keyOf(repo);
    try {
      await github.setPullState(repo, number, state);
    } catch (e) {
      lists.delete(key);
      throw e;
    }
    if (state === 'closed' && lists.has(key)) lists.set(key, lists.get(key).filter((p) => !p || p.number !== number));
    else lists.delete(key);
  };
  return wrapped;
}

// The recut pass (lib/schedule-recut.js), in the run's mode, for the repos the run covers. It needs the live Shipyard commit and the
// running version; without either, or in --decide-only, nothing is touched and one line says why.
async function recutPass({
  github, repos, opts, mode, current, clone, now,
}) {
  if (mode === 'decide-only') return { skipped: 'a --decide-only run decides the starts and touches no release PR' };
  if (opts.shipyardSha === undefined) return { skipped: 'no --shipyard-sha was given, so the live Shipyard commit is not known' };
  if (!current) return { skipped: 'the running Shipyard\'s version is not known (a run from a checkout), so no release PR can be judged cut too far back' };
  return runRecut({
    github, repos, liveSha: opts.shipyardSha, current, live: mode === 'live', clone, now,
  });
}

// The recut's lines for the output and the summary: one for each old cut and the count; a skipped pass is a notice instead.
function recutLines(recut) {
  if (!recut) return { lines: [], notice: null };
  if (typeof recut.skipped === 'string') return { lines: [], notice: `recut: skipped: ${recut.skipped}` };
  return { lines: [...recut.rows.map(recutLine), recutCountLine(recut)], notice: null };
}

// In Actions, an old cut left for a person (open, or its data not verified) is a warning on the run's page, and one GitHub failed on
// an error, so a person sees it and not only its log.
function annotateRecut(env, out, recut) {
  if (env.GITHUB_ACTIONS !== 'true' || !recut || !recut.rows) return;
  const escape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const r of recut.rows) {
    if (recutFailed(r)) out.write(`::error title=Release recut::${escape(recutLine(r))}\n`);
    else if (r.outcome === 'stayed' || r.outcome === 'unverified' || r.outcome === 'held-reopened') out.write(`::warning title=Release recut::${escape(recutLine(r))}\n`);
  }
}

// The recheck pass (lib/recheck.js), in the run's mode, for the repos the run covers. Without --shipyard-sha the live Shipyard is not
// known, so nothing is asked and one line says why. `skip` are the PRs the recut pass judged.
async function recheckPass({
  github, repos, opts, mode, now, skip,
}) {
  if (mode === 'decide-only') return null;
  if (opts.shipyardSha === undefined) return { skipped: 'no --shipyard-sha was given, so the live Shipyard commit is not known' };
  return runRecheck({
    github, repos, liveSha: opts.shipyardSha, live: mode === 'live', now, ...(skip ? { skip } : {}),
  });
}

// The recheck's lines for the output and the summary: one for each PR acted on and the count; a skipped pass is a notice instead.
function recheckLines(recheck) {
  if (!recheck) return { lines: [], notice: null };
  // A skipped pass names why in `skipped`; a pass that ran counts the repos it skipped there, which is no notice.
  if (typeof recheck.skipped === 'string') return { lines: [], notice: `recheck: skipped: ${recheck.skipped}` };
  return { lines: [...recheck.rows.map(recheckLine), recheckCountLine(recheck)], notice: null };
}

// In Actions, a PR asked over an hour ago whose check is still not on the live Shipyard is a warning on the run's page, and a recheck
// GitHub failed on an error, so a person sees it and not only its log.
function annotateRecheck(env, out, recheck) {
  if (env.GITHUB_ACTIONS !== 'true' || !recheck || !recheck.rows) return;
  const escape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const r of recheck.rows) {
    if (r.outcome === 'warned') out.write(`::warning title=Release recheck::${escape(recheckLine(r))}\n`);
    else if (recheckFailed(r)) out.write(`::error title=Release recheck::${escape(recheckLine(r))}\n`);
  }
}

// The unreadable pass (lib/schedule-unreadable.js), in the run's mode, for the hourly run's release repos. It needs the running version
// and the repo the schedule runs in (Shipyard's own, `GITHUB_REPOSITORY`); without either nothing is touched and one line says why.
async function unreadablePass({
  github, repos, selfRepo, mode, current,
}) {
  if (mode === 'decide-only') return { skipped: 'a --decide-only run decides the starts and touches no release PR' };
  if (!current) return { skipped: 'the running Shipyard\'s version is not known (a run from a checkout), so no release PR can be judged unreadable after it' };
  if (!selfRepo) return { skipped: 'the repo the schedule runs in is not known (GITHUB_REPOSITORY is not set), so Shipyard\'s own release PR is not found' };
  return runUnreadable({
    github, repos, selfRepo, current, live: mode === 'live',
  });
}

// The unreadable pass's lines for the output and the summary: one for each comment made or edited and the count; a skipped pass is a notice.
function unreadableLines(unreadable) {
  if (!unreadable) return { lines: [], notice: null };
  if (typeof unreadable.skipped === 'string') return { lines: [], notice: `unreadable: skipped: ${unreadable.skipped}` };
  return { lines: [...unreadable.rows.map(unreadableLine), unreadableCountLine(unreadable)], notice: null };
}

// In Actions, a comment on Shipyard's release PR GitHub failed on is an error on the run's page.
function annotateUnreadable(env, out, unreadable) {
  if (env.GITHUB_ACTIONS !== 'true' || !unreadable || !unreadable.rows) return;
  const escape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const r of unreadable.rows) if (unreadableFailed(r)) out.write(`::error title=Release unreadable list::${escape(unreadableLine(r))}\n`);
}

// The repos on shipyard.yml with no release_area, one line each, and whether the channel was told.
function noAreaLines(noArea) {
  if (!noArea || !noArea.repos.length) return [];
  return [...noArea.repos.map((r) => `no release_area: ${r} holds ${SHIPYARD_YML} and has no release_area property, so Shipyard cannot release it`),
    noArea.posted ? `no release_area: the names were posted to ${CHANNEL}` : `no release_area: nothing was posted to ${CHANNEL}`];
}

// The same lines in the run's step summary. A courtesy: the output and the exit code are the result.
function summary(env, decisions, filings, releaseNow = [], extra = [], head = []) {
  if (!env.GITHUB_STEP_SUMMARY || !(decisions.length || filings.length || releaseNow.length || extra.length)) return;
  const lines = [...head, ...releaseNow.map((r) => releaseNowLine(r)), ...decisions.map((d) => lineOf(d)), ...filings.map((f) => filingLine(f)), ...extra];
  const text = `### Release schedule\n\n${lines.map((l) => `- ${l}\n`).join('')}`;
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  } catch {
    // nothing to add: the decisions are already printed
  }
}

module.exports = { run, USAGE };
