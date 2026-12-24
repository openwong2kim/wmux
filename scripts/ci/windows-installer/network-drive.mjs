// For the "network-drive" cases: two network drives of this machine's own, one
// of which can go silent, and how late the app learns a branch meanwhile.
// Windows Firewall does not filter loopback traffic, so the drive that goes
// silent is reached through a proxy (silent-proxy.mjs): the SMB client takes a
// port since Windows Server 2025 and Windows 11 24H2.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, evaluate, jsonLines, log, ps, psJson, psQuote, roleOf, run, sleep, waitFor } from './lib.mjs';

const BASE = path.join(HOME, 'drive-check');
const PORT = 4455;

async function repository(dir) {
  // A person has this for a repository on a share: git refuses the owner of its files otherwise.
  await run('git', ['config', '--global', '--add', 'safe.directory', '*']);
  fs.mkdirSync(dir, { recursive: true });
  // With a commit, so that it has a reflog.
  for (const args of [['init', '-q', '-b', 'main'], ['-c', 'user.name=check', '-c', 'user.email=check@localhost', 'commit', '-q', '--allow-empty', '-m', 'first']]) {
    const r = await run('git', ['-C', dir, ...args]);
    if (!r.ok) throw new Error(`git in ${dir}: ${r.err}`);
  }
}

/** The folders, their shares and the proxy. */
export async function networkDrives() {
  const dirs = { local: ['local'], silent: ['silent', 'repo'], other: ['silent', 'other'], healthy: ['healthy', 'repo'] };
  for (const [name, parts] of Object.entries(dirs)) await repository(dirs[name] = path.join(BASE, ...parts));
  const link = path.join(BASE, 'link');
  fs.symlinkSync('Z:\\other', link, 'dir');
  // One connection per drive: a second channel would go round the proxy.
  const shared = await ps(`$ErrorActionPreference='Stop'; Start-Service LanmanServer; Set-SmbClientConfiguration -EnableMultiChannel $false -Force; foreach ($n in 'silent','healthy') { New-SmbShare -Name "check-$n" -Path (Join-Path ${psQuote(BASE)} $n) -FullAccess ([Security.Principal.WindowsIdentity]::GetCurrent().Name) | Out-Null }; 'shared'`);
  if (!/shared/.test(shared.out)) throw new Error(`no shares: ${shared.err}`);
  const file = path.join(BASE, 'go-silent');
  const proxy = spawn(process.execPath, [path.join(import.meta.dirname, 'silent-proxy.mjs'), String(PORT), '445', file], { windowsHide: true, stdio: 'ignore' });
  const state = async (want) => {
    if (!await waitFor(`the silent drive's server is ${want}`, () => fs.readFileSync(`${file}.state`, 'utf8') === want, { timeoutMs: 10_000, everyMs: 50, quiet: true })) throw new Error(`the proxy is not ${want}`);
  };
  await state('on');
  return {
    dirs,
    /** A folder on C: that is a link to one on Z:. */
    link,
    /** What a person types to get each drive. */
    mapSilent: `net use Z: \\\\127.0.0.1\\check-silent /TCPPORT:${PORT} /persistent:no`,
    mapHealthy: 'net use Y: \\\\localhost\\check-healthy /persistent:no',
    async silence(on) {
      if (on) fs.writeFileSync(file, ''); else fs.rmSync(file);
      await state(on ? 'silent' : 'on');
      log(`----- the server of drive Z: ${on ? 'goes silent' : 'answers again'}`);
    },
    /** Connections of the SMB client that go through the proxy: none, and Z: cannot go silent. */
    async throughProxy() {
      log((await ps('Get-SmbMapping | ForEach-Object { "           drive $($_.LocalPath) $($_.RemotePath) $($_.Status)" }; Get-SmbConnection | ForEach-Object { "           connection to $($_.ServerName) $($_.ShareName), SMB $($_.Dialect)" }')).out.trimEnd());
      return Number((await ps(`@(Get-NetTCPConnection -LocalPort ${PORT} -State Established -ErrorAction SilentlyContinue).Count`)).out);
    },
    close: () => proxy.kill(),
  };
}

/** Another branch, as git switches it: HEAD.lock renamed to HEAD. When it was done. */
function switchBranch(dir, name) {
  const head = path.join(dir, '.git', 'HEAD');
  fs.writeFileSync(`${head}.lock`, `ref: refs/heads/${name}\n`);
  const t = Date.now();
  fs.renameSync(`${head}.lock`, head);
  return t;
}

/** In the app's window: every branch it is told, and how long the app and its daemon take to answer a question. */
export const startRecorder = () => evaluate(`(() => {
  const api = window.electronAPI;
  const seen = window.__check = { branches: [], app: [], daemon: [] };
  api.metadata.onUpdate((p) => { if (typeof p.gitBranch === 'string') seen.branches.push({ t: Date.now(), pty: p.ptyId, branch: p.gitBranch }); });
  const ask = async (rows, question, everyMs) => {
    for (;;) {
      const row = { t: Date.now(), ms: null };
      rows.push(row);
      try { await question(); } catch { /* an answer too */ }
      row.ms = Date.now() - row.t;
      await new Promise((r) => setTimeout(r, everyMs));
    }
  };
  void ask(seen.app, () => api.metadata.snapshot(), 100);
  void ask(seen.daemon, () => api.pty.list(), 500);
  return true;
})()`);

/** What the window recorded so far. The app may be stuck itself: keep asking. */
const recorded = () => waitFor('the window answers', () => evaluate('({ ...window.__check, now: Date.now() })'), { timeoutMs: 180_000, everyMs: 1000, quiet: true });

const DEBUGGER = path.join(process.env['ProgramFiles(x86)'] ?? '', 'Windows Kits', '10', 'Debuggers', 'x64', 'cdb.exe');
const FREEZE_MS = 5000;

/** The calls in what `k` prints, innermost first. */
export const framesIn = (text) => [...text.matchAll(/^(?:[0-9a-f]+ )?[0-9a-f]{8}`[0-9a-f]{8} [0-9a-f]{8}`[0-9a-f]{8} +(?:: +)?(\S+)/gim)].map((m) => m[1]);

/** Each time the app has not answered for 5 s: how long it takes, and what its main thread waits in (the debugger of the Windows SDK looks, and lets go again). */
export function watchForFreezes(pid, out) {
  if (!fs.existsSync(DEBUGGER)) log('           no debugger on this machine: a freeze is only timed');
  let over = false;
  let looks = 0;
  const watching = (async () => {
    for (let seen = 0; !over; await sleep(3000)) {
      const last = await evaluate('window.__check.app.at(-1)').catch(() => null);
      if (!last || last.ms !== null || last.t === seen || Date.now() - last.t < FREEZE_MS) continue;
      seen = last.t;
      log(`           the app has not answered for ${Math.round((Date.now() - last.t) / 1000)} s`);
      if (!fs.existsSync(DEBUGGER) || looks >= 4) continue;
      const file = path.join(out, `freeze-${++looks}.txt`);
      const r = await run(DEBUGGER, ['-pv', '-p', String(pid), '-y', `srv*${path.join(BASE, 'symbols')}*https://msdl.microsoft.com/download/symbols`, '-c', '~0k 60; ~*k 25; qd'], { timeoutMs: 120_000 });
      fs.writeFileSync(file, r.out + r.err);
      log(`           its main thread is in: ${framesIn(r.out).slice(0, 14).join(' < ') || `(nothing read, see ${path.basename(file)})`}`);
    }
  })();
  return { end: () => { over = true; return watching; } };
}

const LATE_MS = 1000;
let switches = 0;

/**
 * Switch the branch of each of `repos` (name → folder) every 2 s for
 * `seconds`: how long until the window is told, per folder. A branch switched
 * again before it was told counts as told with the later one.
 */
export async function measure(label, seconds, repos) {
  log(`----- ${label}: ${seconds} s`);
  const from = Date.now();
  const asked = [];
  while (Date.now() - from < seconds * 1000) {
    const n = ++switches;
    for (const [name, dir] of Object.entries(repos)) asked.push({ name, n, t: switchBranch(dir, `${name}-${n}`) });
    await sleep(2000);
  }
  const memory = await readerMemory();
  await sleep(12_000);
  const seen = await recorded();
  if (!seen) throw new Error('the window did not answer for 3 minutes');
  const told = seen.branches.map((b) => ({ t: b.t, name: /^(\w+)-\d+$/.exec(b.branch)?.[1], n: Number(/-(\d+)$/.exec(b.branch)?.[1]) }));
  const result = { label, from, to: Date.now(), memory };
  for (const name of Object.keys(repos)) {
    const delays = asked.filter((a) => a.name === name).map((a) => (told.find((b) => b.name === name && b.n >= a.n)?.t ?? Infinity) - a.t).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    result[name] = { count: delays.length, median: delays[delays.length >> 1], max: delays.at(-1), late: delays.filter((d) => d > LATE_MS).length };
    log(`           ${name.padEnd(8)} ${delays.length} branches, told after ${result[name].median} ms (median), ${result[name].max} ms (slowest); ${result[name].late} later than ${LATE_MS} ms: ${delays.filter((d) => d > LATE_MS).join(' ')}`);
  }
  for (const who of ['app', 'daemon']) {
    const waits = seen[who].filter((r) => r.t + (r.ms ?? Infinity) >= from).map((r) => r.ms ?? seen.now - r.t);
    result[who] = Math.max(0, ...waits);
    log(`           the ${who} answered ${waits.length} questions, the slowest after ${result[who]} ms`);
  }
  log(`           readers: ${memory.map((m) => `${m.kind}#${m.pid} ${m.privateMb} MB private, ${m.workingMb} MB working set`).join('; ') || 'none'}`);
  return result;
}

/** The git reader processes: the native helper's, or the script a build without it falls back to. */
async function readerMemory() {
  const rows = await psJson("@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'path-reader|TAIL_MAX_BYTES' -and $_.Name -match '^wmux' } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; kind=$(if ($_.Name -eq 'wmux.exe') { 'script' } else { 'native' }); privateMb=[math]::Round($_.PrivatePageCount / 1MB, 1); workingMb=[math]::Round($_.WorkingSetSize / 1MB, 1) } })");
  return rows == null ? [] : [rows].flat();
}

/** How many reader processes started and ended in each phase, from the process watch in `dir`. */
export function readerStarts(dir, phases) {
  const rows = jsonLines(path.join(dir, 'timeline.jsonl')).filter((r) => roleOf({ name: r.name, cmd: r.cmd ?? '', exe: r.exe ?? '' }) === 'path-reader' || /TAIL_MAX_BYTES/.test(r.cmd ?? ''));
  for (const p of phases) {
    const during = (ev) => rows.filter((r) => r.ev === ev && r.t >= p.from && r.t < p.to).length;
    log(`  readers   ${p.label}: ${during('start')} started, ${during('exit')} ended in ${Math.round((p.to - p.from) / 1000)} s`);
  }
}
