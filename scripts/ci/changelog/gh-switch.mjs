// The one stand-in `gh` of the machine. ~/gh-state.json maps the absolute, real
// path of a repository or worktree to a Node script (.mjs) that answers for it:
//   { "/Users/runner/some/repo": "/…/my-gh.mjs" }
// The longest path that holds the current folder wins; its script gets the same
// arguments, stdin, stdout and environment. wmux also asks from the home folder
// (the pull request a report names), and a worktree of wmux's own lies outside
// its repository: then every script is asked in turn until one exits with 0, so
// a script must exit with 1 for what is not its own.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === 'version') { console.log('gh version 2.80.0 (2026-01-01)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.log('github.com\n  ✓ Logged in to github.com account test (keyring)\n  - Active account: true'); process.exit(0); }

let map = {};
try { map = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'gh-state.json'), 'utf8')); } catch { /* nobody registered */ }
let cwd = process.cwd();
try { cwd = fs.realpathSync(cwd); } catch { /* as it is */ }
const mine = Object.keys(map).filter((p) => cwd === p || cwd.startsWith(`${p}/`)).sort((a, b) => b.length - a.length)[0];
if (mine) process.exit(spawnSync(process.execPath, [map[mine], ...args], { stdio: 'inherit' }).status ?? 1);

const input = args.includes('--input') && !process.stdin.isTTY ? fs.readFileSync(0) : undefined;
let noPr = '';
for (const script of new Set(Object.values(map))) {
  const r = spawnSync(process.execPath, [script, ...args], { input: input ?? '', maxBuffer: 64e6 });
  if (r.status === 0) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = 0; noPr = null; break; }
  if (!noPr && /no (open )?pull requests? found/i.test(String(r.stderr))) noPr = String(r.stderr);
}
if (noPr !== null) { process.stderr.write(noPr || 'gh: not a repository of this test\n'); process.exitCode = 1; }
