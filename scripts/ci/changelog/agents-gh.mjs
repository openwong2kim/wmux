// Answers `gh` for the repository of row 12 (see gh-switch.mjs). The state of
// each pull request's checks is in ~/agents-rows/checks.json: { "1": "pending" |
// "red" | "green" }. Every question is written to ~/agents-rows/gh.log.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(os.homedir(), 'agents-rows');
const args = process.argv.slice(2);
const field = (name) => args.map((a) => new RegExp(`^${name}=(.*)$`, 's').exec(a)?.[1]).find((v) => v !== undefined);
const note = (m) => fs.appendFileSync(path.join(ROOT, 'gh.log'), `${JSON.stringify({ t: Date.now(), ...m })}\n`);
const no = (why) => { console.error(why); process.exit(1); };

if (args[0] === 'api' && args[1] === 'graphql') {
  if (field('owner') !== 'wmux-test-agents' || field('repo') !== 'app') no('GraphQL: Could not resolve to a Repository of this script');
  const number = Number(field('number'));
  const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'checks.json'), 'utf8'))[number];
  if (!state) no('GraphQL: Could not resolve to a PullRequest');
  note({ number, state });
  const oid = String(number).repeat(40).slice(0, 40);
  const check = (name, conclusion) => ({
    __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, isRequired: false,
    detailsUrl: `https://github.com/wmux-test-agents/app/runs/${number}`, startedAt: '2026-12-26T00:00:00Z', completedAt: conclusion ? '2026-12-26T00:01:00Z' : null,
  });
  const nodes = [check('lint', 'SUCCESS'), check('unit tests', { pending: null, red: 'FAILURE', green: 'SUCCESS' }[state])];
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number, title: `Pull request ${number}`, state: 'OPEN', isDraft: false, isCrossRepository: false, merged: false, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', reviewDecision: null,
    headRefOid: oid, headRefName: `task-${number}`, baseRefName: 'main', baseRef: { target: { oid: 'b'.repeat(40) } }, mergedAt: null, mergeCommit: null, author: { login: 'test' },
    labels: { totalCount: 0, nodes: [] }, files: { totalCount: 1, nodes: [{ path: 'a.txt' }] }, reviewThreads: { totalCount: 0, nodes: [] },
    commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { totalCount: nodes.length, nodes } } } }] },
  } } } }));
  process.exit(0);
}
// Anything else is about the folder it is asked in: its branch has no pull request.
let git = '';
try { git = fs.realpathSync(execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { /* no repository */ }
if (!git.startsWith(`${ROOT}/`)) no('not a repository of this script');
note({ other: args.slice(0, 6) });
if (args[1] === 'list') { console.log('[]'); process.exit(0); }
no('no pull requests found for branch');
