// For the "network-drive" cases: two network drives of this machine's own, one
// of which can go silent, and how late the app learns a branch meanwhile.
// Windows Firewall does not filter loopback traffic, so the drive that goes
// silent is reached through a proxy (silent-proxy.mjs): the SMB client takes a
// port since Windows Server 2025 and Windows 11 24H2.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, appDir, evaluate, jsonLines, log, ps, psJson, psQuote, roleOf, run, sleep, waitFor } from './lib.mjs';
import { CALLS } from './drive-call.mjs';

const BASE = path.join(HOME, 'drive-check');
const PORT = 4455;
/** Where a build with trace-calls.ts in it writes down its looks at the drives. */
const TRACES = path.join(BASE, 'calls');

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
  fs.mkdirSync(TRACES);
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

/** In the app's window: every branch it is told, and how long the app takes to answer a question, and the daemon one that goes through the app. */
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
const recorded = (timeoutMs) => waitFor('the window answers', () => evaluate('({ ...window.__check, now: Date.now() })'), { timeoutMs, everyMs: 1000, quiet: true });

const DEBUGGER = path.join(process.env['ProgramFiles(x86)'] ?? '', 'Windows Kits', '10', 'Debuggers', 'x64', 'cdb.exe');
const FREEZE_MS = 5000;

/** The calls in what `k` prints, innermost first. */
export const framesIn = (text) => [...text.matchAll(/^(?:[0-9a-f]+ )?[0-9a-f]{8}`[0-9a-f]{8} [0-9a-f]{8}`[0-9a-f]{8} +(?:: +)?(\S+)/gim)].map((m) => m[1]);

/**
 * Each time the app has not answered for 5 s: how long it takes, and what its
 * main thread waits in, then and every 40 s (the debugger of the Windows SDK
 * looks, and lets go again). The window is asked through that thread, so no
 * answer from it counts.
 */
export function watchForFreezes(pid, out) {
  if (!fs.existsSync(DEBUGGER)) log('           no debugger on this machine: a freeze is only timed');
  let over = false;
  let looks = 0;
  const watching = (async () => {
    let since = null;
    let next = FREEZE_MS;
    let before = '';
    for (; !over; await sleep(2000)) {
      const asked = Date.now();
      const last = await evaluate('window.__check.app.at(-1)').catch(() => null);
      const frozenFrom = last === null ? since ?? asked : last.ms === null && Date.now() - last.t >= 1000 ? last.t : null;
      if (frozenFrom === null) {
        if (next > FREEZE_MS) log(`           the app answers again, after ${Math.round((Date.now() - since) / 1000)} s`);
        [since, next, before] = [null, FREEZE_MS, ''];
        continue;
      }
      since = frozenFrom;
      if (Date.now() - since < next) continue;
      next = Date.now() - since + 40_000;
      log(`           the app has not answered for ${Math.round((Date.now() - since) / 1000)} s`);
      if (!fs.existsSync(DEBUGGER) || looks >= 12) continue;
      const file = path.join(out, `freeze-${++looks}.txt`);
      const r = await run(DEBUGGER, ['-pv', '-p', String(pid), '-y', `srv*${path.join(BASE, 'symbols')}*https://msdl.microsoft.com/download/symbols`, '-c', '~0k 60; ~*k 25; qd'], { timeoutMs: 120_000 });
      fs.writeFileSync(file, r.out + r.err);
      const now = framesIn(r.out).slice(0, 14).join(' < ');
      log(`           its main thread is in: ${now && now === before ? 'the same' : now || `(nothing read, see ${path.basename(file)})`}`);
      before = now;
    }
  })();
  return { end: () => { over = true; return watching; } };
}

const LATE_MS = 1000;
let switches = 0;

/**
 * Switch the branch of each of `repos` (name → folder) every 2 s for
 * `seconds`: how long until the window is told, per folder. A branch switched
 * again before it was told counts as told with the later one. A window that
 * does not answer for `patienceMs` gets `rescue` before it is given up.
 */
export async function measure(label, seconds, repos, { patienceMs = 180_000, rescue } = {}) {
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
  let seen = await recorded(patienceMs);
  if (!seen && rescue) {
    await rescue();
    seen = await recorded(180_000);
  }
  if (!seen) throw new Error('the window does not answer any more');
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

/**
 * What the build under test wrote down since `from` about its looks at the
 * drives (trace-calls.ts): each way that leads to one, once, with how often it
 * was taken and how long it held up its thread at most. `slow`: only what took
 * long, and a call the app has not come back from.
 */
export function tracedCalls(from, { slow = false } = {}) {
  const ways = new Map();
  for (const name of fs.existsSync(TRACES) ? fs.readdirSync(TRACES) : []) {
    const [who] = name.split('-');
    const rows = jsonLines(path.join(TRACES, name));
    const held = new Map(rows.filter((r) => r.held !== undefined).map((r) => [r.id, r.held]));
    // A direct call, or a start, without its end: its thread has not come back, or its process was ended in it.
    const last = rows.at(-1);
    if (last?.call && last.kind !== 'pool') held.set(last.id, Date.now() - last.t);
    for (const r of rows.filter((x) => x.call && x.t >= from && (!slow || held.get(x.id) >= 1000))) {
      const key = [who, r.kind, r.call, ...r.by].join('|');
      const way = ways.get(key) ?? { who, kind: r.kind, call: r.call, at: r.at, by: r.by, times: 0, held: 0 };
      way.times++;
      way.held = Math.max(way.held, held.get(r.id) ?? 0);
      ways.set(key, way);
    }
  }
  const order = { direct: 0, start: 1, pool: 2 };
  const all = [...ways.values()].sort((a, b) => a.who.localeCompare(b.who) || order[a.kind] - order[b.kind] || b.held - a.held);
  for (const w of all) log(`  call      ${w.who} ${w.kind.padEnd(6)} ${w.call} ×${w.times}${w.held ? `, up to ${w.held} ms` : ''} ${w.at} | ${w.by.slice(0, slow ? 14 : 7).join(' < ')}`);
  if (!all.length) log(`  call      none${slow ? ' that took a second' : ''}`);
  return all;
}
/** The raw rows, for the evidence. */
export const saveTraces = (out) => { if (fs.existsSync(TRACES)) fs.cpSync(TRACES, path.join(out, 'calls'), { recursive: true }); };

/** Each of drive-call.mjs's calls in a process of its own, all at the moment the server has gone silent. */
export async function callsOnSilentDrive(drives) {
  const go = path.join(BASE, 'go');
  const script = path.join(import.meta.dirname, 'drive-call.mjs');
  const rows = Object.keys(CALLS).map((name) => {
    const row = { name, said: {} };
    row.child = spawn(path.join(appDir(), 'wmux.exe'), [script, name, 'Z:\\repo', 'Z:\\other', go], { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    row.child.stdout.on('data', (b) => { text += b; for (const l of text.split('\n').slice(0, -1)) Object.assign(row.said, JSON.parse(l)); text = text.slice(text.lastIndexOf('\n') + 1); });
    row.child.stderr.on('data', (b) => { row.err = `${row.err ?? ''}${b}`.slice(0, 300); });
    return row;
  });
  await waitFor('every call is ready', () => rows.every((r) => r.said.ready), { timeoutMs: 60_000, everyMs: 200 });
  log(`           ${rows[0].said.runtime}`);
  await drives.silence(true);
  await sleep(3000);
  fs.writeFileSync(go, '');
  await waitFor('every call has come back', () => rows.every((r) => r.said.after !== undefined), { timeoutMs: 420_000, everyMs: 500 });
  await drives.silence(false);
  await sleep(20_000);
  for (const { name, said, err } of rows) log(`  RESULT    ${name}: the call itself ${said.held === undefined ? 'NOT BACK' : `${said.held} ms`}, thread held up for ${said.longest ?? '?'} ms at most, over after ${said.after ?? '?'} ms: ${said.result ?? 'no result'}${err ? ` (${err.trim()})` : ''}`);
  for (const { child } of rows) child.kill();
}

/** drive-watch.mjs on the drive that answers, in the app's runtime and in this Node. */
export async function watchOnDrive({ dirs }) {
  const args = [path.join(import.meta.dirname, 'drive-watch.mjs'), path.join(dirs.healthy, '.git'), 'Y:\\repo\\.git', '\\\\localhost\\check-healthy\\repo\\.git'];
  for (const [exe, env] of [[path.join(appDir(), 'wmux.exe'), { ...process.env, ELECTRON_RUN_AS_NODE: '1' }], [process.execPath, process.env]]) {
    const r = await run(exe, args, { env, timeoutMs: 60_000 });
    for (const line of (r.out + r.err).trim().split(/\r?\n/)) log(`  watch     ${line}`);
  }
}

/** One watch at a time on the drive that answers, by Node and by Windows itself: what comes, and which error. */
export async function oneWatch({ dirs }) {
  const disk = path.join(dirs.healthy, '.git');
  const ways = { 'its disk': disk, 'the drive': 'Y:\\repo\\.git', 'the address': '\\\\localhost\\check-healthy\\repo\\.git' };
  for (const [name, dir] of Object.entries(ways)) {
    for (const [through, change] of Object.entries(ways)) {
      const r = await run(process.execPath, [path.join(import.meta.dirname, 'drive-watch-one.mjs'), dir, change], { timeoutMs: 40_000 });
      log(`  watch     Node, watched by ${name}, changed through ${through}: ${(r.out + r.err).trim().slice(0, 900)}`);
    }
    for (const [size, filter] of [[4096, 0x17F], [65_536, 0x17F], [4096, 0x1]]) {
      const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, 'drive-watch.ps1'), '-Watched', dir, '-Changed', ways['the drive'], '-Size', String(size), '-Filter', String(filter)], { timeoutMs: 40_000 });
      log(`  watch     Windows, watched by ${name}, buffer ${size}, filter 0x${filter.toString(16)}: ${(r.out + r.err).trim().slice(0, 300) || 'NOTHING within 40 s'}`);
    }
  }
}
