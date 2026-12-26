#!/usr/bin/env node
// The stand-in `gh` of rows/git.mjs (throwaway). Its answers come from
// <root>/gh.json, which the rows change while they run; every call goes to
// <root>/gh.log. gh.json:
//   { next, repos: { "<real path>": { slug: "owner/repo", down, current, prs: [PR] } } }
//   PR: { number, title, state, head, headSha, checks: [{ name, status, conclusion }] }
// `current` is the pull request of the branch that is checked out there. It ends
// with 1 and says nothing for a repository that is not in the file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOST = 'github.example.invalid';
const root = process.env.GIT_ROWS || path.join(os.homedir(), 'git-rows');
const file = path.join(root, 'gh.json');
const args = process.argv.slice(2);
const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { next: 101, repos: {} }; } };
const write = (s) => { fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(s, null, 2)); fs.renameSync(`${file}.${process.pid}`, file); };
const state = read();

function end(code, out = '', err = '') {
  try { fs.appendFileSync(path.join(root, 'gh.log'), `${JSON.stringify({ t: Date.now(), cwd, code, args: args.map((a) => (a.length > 160 ? `${a.slice(0, 160)}...` : a)) })}\n`); } catch { /* no folder */ }
  if (err) fs.writeSync(2, `${err}\n`);
  if (out) fs.writeSync(1, out.endsWith('\n') ? out : `${out}\n`);
  process.exit(code);
}
const flag = (...names) => { for (const n of names) { const i = args.indexOf(n); if (i >= 0) return args[i + 1] ?? ''; } return null; };
/** `-f name=value` / `-F name=value` of a GraphQL call. */
const field = (name) => { for (let i = 0; i < args.length - 1; i++) if (/^-[fF]$/.test(args[i]) && args[i + 1].startsWith(`${name}=`)) return args[i + 1].slice(name.length + 1); return null; };

if (args[0] === '--version') end(0, 'gh version 2.99.0 (stand-in)');
if (args[0] === 'auth') end(0, `${HOST}\n  Logged in to ${HOST} account tester`);

const [verb, sub] = args;
const apiPath = verb === 'api' ? args.find((a) => /^repos\//.test(a)) : null;
function slugAsked() {
  const repo = flag('--repo', '-R');
  if (repo) return repo.split('/').slice(-2).join('/');
  const m = apiPath && /^repos\/([^/{]+)\/([^/?{]+)/.exec(apiPath);
  if (m) return `${m[1]}/${m[2]}`;
  const owner = field('owner');
  return owner && !owner.startsWith('{') ? `${owner}/${field('name') ?? field('repo')}` : null;
}
const asked = slugAsked();
const dir = Object.keys(state.repos)
  .filter((d) => (asked ? state.repos[d].slug.toLowerCase() === asked.toLowerCase() : cwd === d || cwd.startsWith(`${d}/`)))
  .sort((a, b) => b.length - a.length)[0];
if (!dir) end(1);
const repo = state.repos[dir];
if (repo.down) end(1, '', `error connecting to ${HOST}\ncheck your internet connection or https://githubstatus.com`);

const url = (pr) => `https://${HOST}/${repo.slug}/pull/${pr.number}`;
const full = (pr) => ({
  number: pr.number, title: pr.title, state: pr.state, isDraft: false, author: { login: 'tester' }, headRefName: pr.head, baseRefName: 'main',
  headRefOid: pr.headSha, updatedAt: pr.updatedAt ?? '2026-12-01T00:00:00Z', url: url(pr), reviewDecision: '', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  statusCheckRollup: (pr.checks ?? []).map((c) => ({ __typename: 'CheckRun', name: c.name, workflowName: 'CI', status: c.status, conclusion: c.conclusion, detailsUrl: '', startedAt: '2026-12-01T00:00:00Z', completedAt: '2026-12-01T00:01:00Z' })),
  labels: [], body: '', comments: [], reviews: [], mergedAt: pr.state === 'MERGED' ? '2026-12-01T00:02:00Z' : null, mergeCommit: null, isCrossRepository: false,
});
const pick = (o) => {
  const names = (flag('--json') ?? '').split(',').filter(Boolean);
  const unknown = names.find((n) => !(n in o));
  if (unknown) end(1, '', `Unknown JSON field: "${unknown}"`);
  return Object.fromEntries(names.map((n) => [n, o[n]]));
};

if (verb === 'pr' && sub === 'view') {
  const n = /^\d+$/.test(args[2] ?? '') ? Number(args[2]) : repo.current;
  const pr = repo.prs.find((p) => p.number === n);
  if (!pr) end(1, '', 'no pull requests found for branch "this one"');
  end(0, JSON.stringify(pick(full(pr))));
}
if (verb === 'pr' && sub === 'list') {
  const want = (flag('--state') ?? 'open').toUpperCase();
  const head = flag('--head');
  end(0, JSON.stringify(repo.prs.filter((p) => (want === 'ALL' || p.state === want) && (!head || p.head === head)).map((p) => pick(full(p)))));
}
if (verb === 'pr' && sub === 'create') {
  const git = (...a) => execFileSync('/usr/bin/git', a, { cwd, encoding: 'utf8' }).trim();
  const pr = {
    number: state.next, title: flag('--title', '-t') ?? git('log', '-1', '--format=%s'), state: 'OPEN', head: flag('--head', '-H') ?? git('rev-parse', '--abbrev-ref', 'HEAD'),
    headSha: git('rev-parse', 'HEAD'), checks: [{ name: 'build', status: 'IN_PROGRESS', conclusion: '' }],
  };
  const now = read();
  now.next = state.next + 1;
  now.repos[dir].prs.push(pr);
  now.repos[dir].current = pr.number;
  write(now);
  // For wmux (`--fill`) not an https address: it would open the machine's
  // browser, which can cover the window under test.
  end(0, args.includes('--fill') ? url(pr).replace('https:', 'http:') : url(pr));
}
if (verb === 'repo' && sub === 'view') end(0, args.includes('--jq') ? 'main' : JSON.stringify({ defaultBranchRef: { name: 'main' } }));
if (verb === 'api' && args.includes('graphql')) {
  const pr = repo.prs.find((p) => p.number === Number(field('number')));
  if (!pr) end(0, JSON.stringify({ data: { repository: { pullRequest: null } } }));
  const o = full(pr);
  const checks = o.statusCheckRollup.map((c) => ({ ...c, isRequired: true }));
  end(0, JSON.stringify({ data: { repository: { pullRequest: {
    ...o, merged: pr.state === 'MERGED', baseRef: { target: { oid: pr.headSha } }, labels: { totalCount: 0, nodes: [] }, files: { totalCount: 0, nodes: [] },
    comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { totalCount: 0, nodes: [] },
    commits: { nodes: [{ commit: { oid: pr.headSha, statusCheckRollup: { contexts: { totalCount: checks.length, nodes: checks } } } }] },
  } } } }));
}
if (verb === 'api' && args.includes('user')) end(0, 'tester');
if (apiPath) end(0, args.includes('.permissions') ? JSON.stringify({ admin: true, maintain: true, push: true, triage: true, pull: true }) : '[]');
end(1, '', `the stand-in gh has no answer to: ${args.join(' ')}`);
