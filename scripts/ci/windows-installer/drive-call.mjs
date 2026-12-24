// For the "drive-calls" case, run by the installed wmux.exe as Node, so with
// the app's own runtime: one kind of call at a folder on a network drive whose
// server has gone silent, and how long it holds up the thread that makes it.
//   node drive-call.mjs <call> <repository> <other folder> <file to wait for>
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LOCAL = process.env.SystemRoot ?? '/';
const ended = (child) => new Promise((r) => { child.on('error', (err) => r(err.code ?? err.message)); child.on('exit', (code, signal) => r(`exit ${code ?? signal}`)); });
const quiet = { windowsHide: true, stdio: 'ignore' };

export const CALLS = {
  'start git with the folder as cwd': ({ repo }) => ended(spawn('git', ['status'], { cwd: repo, ...quiet })),
  'start git in a local folder with -C': ({ repo }) => ended(spawn('git', ['-C', repo, 'status'], { cwd: LOCAL, ...quiet })),
  'the same with a time limit of 3 s': ({ repo }) => new Promise((r) => { execFile('git', ['-C', repo, 'status'], { cwd: LOCAL, windowsHide: true, timeout: 3000 }, (err) => r(err ? `${err.killed ? 'killed' : 'failed'} ${err.code ?? err.signal ?? ''}` : 'ok')); }),
  'statSync of a folder looked at before': ({ repo }) => fs.statSync(repo).isDirectory(),
  'statSync of another folder': ({ other }) => fs.statSync(other).isDirectory(),
  'statSync, five times in a row': ({ other }) => Array.from({ length: 5 }, (_, i) => {
    const t0 = Date.now();
    try { fs.statSync(path.join(other, String(i))); } catch { /* it takes long, that is all */ }
    return `${Date.now() - t0} ms`;
  }).join(', '),
  'realpathSync.native': ({ repo }) => fs.realpathSync.native(repo),
  'fs.watch': ({ repo }) => { fs.watch(path.join(repo, '.git'), () => {}).close(); return 'watched'; },
  'stat on the thread pool': ({ repo }) => fs.promises.stat(repo).then((s) => s.isDirectory()),
  'a local file, read while four stats wait': ({ repo }) => {
    for (let i = 0; i < 4; i++) fs.promises.stat(path.join(repo, `x${i}`)).catch(() => {});
    return fs.promises.readFile(process.execPath.replace(/[^\\/]+$/, 'LICENSE')).then((b) => `${b.length} bytes`, (err) => err.code);
  },
};

async function main([name, repo, other, go]) {
  // The app has looked at its panes' folder before, and has started git there.
  await ended(spawn('git', ['status'], { cwd: repo, ...quiet }));
  fs.statSync(repo);
  console.log(JSON.stringify({ name, ready: true, runtime: `Node ${process.versions.node}, libuv ${process.versions.uv}` }));
  while (!fs.existsSync(go)) await new Promise((r) => setTimeout(r, 20));
  const t0 = Date.now();
  let last = t0;
  let longest = 0;
  const timer = setInterval(() => { const now = Date.now(); longest = Math.max(longest, now - last); last = now; }, 20);
  let result;
  try { result = CALLS[name]({ repo, other }); } catch (err) { result = err.code ?? err.message; }
  const held = Date.now() - t0;
  console.log(JSON.stringify({ name, held }));
  result = await Promise.resolve(result).catch((err) => err.code ?? err.message);
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(timer);
  console.log(JSON.stringify({ name, held, longest, after: Date.now() - t0 - 100, result: String(result) }));
  process.exit(0);
}
if (/[\\/]drive-call\.mjs$/.test(process.argv[1])) await main(process.argv.slice(2));
