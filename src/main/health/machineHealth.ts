// Machine health: memory pressure (the reader the daemon watchdog already uses,
// shared/daemon/daemonProgress.ts), swap in use, and the process names holding
// the most memory — one `ps` call per sample, no per-process reads. Sampled
// every SAMPLE_INTERVAL_MS while the app runs; local only, nothing is sent.
//
// A known OS daemon far above a sane size (fseventsd at 24 GB on a Mac with
// many worktrees) raises a normal reading to warning: that is the stall people
// hit before the OS's own pressure level moves.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { memoryPressureLevel, type MemoryPressureLevel } from '../../shared/daemon/daemonProgress';
import { darwinSwapUsageText } from '../../shared/darwinSysctl';
import {
  NORMAL_MACHINE_HEALTH,
  SYSTEM_DAEMON_HOG_BYTES,
  type MachineHealthProcess,
  type MachineHealthSnapshot,
  type MachineHealthState,
} from '../../shared/machineHealth';

export const SAMPLE_INTERVAL_MS = 20_000;
export { SYSTEM_DAEMON_HOG_BYTES };
/** Process names that belong to the OS, not to anything the user started. */
export const SYSTEM_DAEMONS: ReadonlySet<string> = new Set([
  // macOS
  'fseventsd', 'mds', 'mds_stores', 'mdworker', 'mdworker_shared', 'corespotlightd', 'spotlightknowledged',
  'WindowServer', 'kernel_task', 'launchd', 'logd', 'syspolicyd', 'cloudd', 'bird', 'photoanalysisd',
  'mediaanalysisd', 'backupd', 'trustd', 'opendirectoryd',
  // Linux
  'systemd', 'systemd-journald', 'gnome-shell', 'Xorg', 'Xwayland', 'tracker-miner-fs-3', 'baloo_file',
  // Windows
  'System', 'Memory Compression', 'MsMpEng.exe', 'SearchIndexer.exe', 'dwm.exe',
]);
const TOP_COUNT = 3;

// ── Pure parsing (tested) ────────────────────────────────────────────────────

const UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `sysctl -n vm.swapusage`: "total = 2048.00M  used = 1234.50M  free = 813.50M  (encrypted)". */
export function parseDarwinSwapUsage(raw: string): { usedBytes: number; totalBytes: number } | null {
  const field = (name: string): number | null => {
    const m = new RegExp(`${name}\\s*=\\s*([\\d.]+)([KMGT])`).exec(raw);
    return m ? Math.round(Number(m[1]) * UNIT[m[2]]) : null;
  };
  const total = field('total');
  const used = field('used');
  return total === null || used === null ? null : { usedBytes: used, totalBytes: total };
}

/** `/proc/meminfo`: SwapTotal − SwapFree. */
export function parseLinuxSwap(meminfo: string): { usedBytes: number; totalBytes: number } | null {
  const total = /SwapTotal:\s+(\d+)/.exec(meminfo)?.[1];
  const free = /SwapFree:\s+(\d+)/.exec(meminfo)?.[1];
  if (total === undefined || free === undefined) return null;
  return { usedBytes: Math.max(0, (Number(total) - Number(free)) * 1024), totalBytes: Number(total) * 1024 };
}

/**
 * `ps -A -o rss= -o comm=` (RSS in KiB, then the command, a full path on
 * macOS and possibly with spaces): every process name with the memory its
 * processes hold added up, largest first. Not cut to the top three here: a
 * system daemon behind three agent groups must still be flagged.
 */
export function parsePsMemory(raw: string): MachineHealthProcess[] {
  const byName = new Map<string, { rssBytes: number; count: number }>();
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = path.posix.basename(m[2]);
    if (!name) continue;
    const row = byName.get(name) ?? { rssBytes: 0, count: 0 };
    row.rssBytes += Number(m[1]) * 1024;
    row.count += 1;
    byName.set(name, row);
  }
  return [...byName.entries()]
    .map(([name, r]) => ({ name, rssBytes: r.rssBytes, count: r.count, systemDaemonHog: isSystemDaemonHog(name, r.rssBytes) }))
    .sort((a, b) => b.rssBytes - a.rssBytes);
}

/** A known OS daemon by name; Linux's `comm` is cut to 15 characters. */
export function isSystemDaemon(name: string): boolean {
  if (SYSTEM_DAEMONS.has(name)) return true;
  return name.length === 15 && [...SYSTEM_DAEMONS].some((d) => d.length > 15 && d.startsWith(name));
}

export function isSystemDaemonHog(name: string, rssBytes: number): boolean {
  return isSystemDaemon(name) && rssBytes > SYSTEM_DAEMON_HOG_BYTES;
}

/**
 * The snapshot for one set of readings (`processes`: every name, largest
 * first): the top three, the largest flagged system daemon wherever it
 * ranks, and a hog raises normal to warning.
 */
export function machineHealthFrom(input: {
  pressure: MemoryPressureLevel;
  swap: { usedBytes: number; totalBytes: number } | null;
  processes: MachineHealthProcess[];
  now: number;
}): MachineHealthSnapshot {
  const hog = input.processes.find((p) => p.systemDaemonHog) ?? null;
  let state: MachineHealthState = input.pressure;
  if (hog && (state === 'normal' || state === 'unknown')) state = 'warning';
  return {
    state,
    pressure: input.pressure,
    swapUsedBytes: input.swap?.usedBytes ?? null,
    swapTotalBytes: input.swap?.totalBytes ?? null,
    top: input.processes.slice(0, TOP_COUNT),
    hog,
    sampledAt: input.now,
  };
}

// ── Reading the OS ───────────────────────────────────────────────────────────

const run = (file: string, args: string[], timeoutMs: number): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout) => resolve(err ? null : stdout));
  });

async function readSwap(): Promise<{ usedBytes: number; totalBytes: number } | null> {
  if (process.platform === 'darwin') {
    // In-process first (no spawn per sample); sysctl when that read fails.
    const out = darwinSwapUsageText() ?? await run('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], 3_000);
    return out === null ? null : parseDarwinSwapUsage(out);
  }
  if (process.platform === 'linux') {
    try { return parseLinuxSwap(fs.readFileSync('/proc/meminfo', 'utf8')); } catch { return null; }
  }
  return null;
}

async function readProcesses(): Promise<MachineHealthProcess[]> {
  // win32: no cheap single call without spawning PowerShell; the pressure
  // level (free RAM share) is all it gets.
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  const out = await run('/bin/ps', ['-A', '-o', 'rss=', '-o', 'comm='], 5_000);
  return out === null ? [] : parsePsMemory(out);
}

/**
 * Test/dev hook for captures: WMUX_MACHINE_HEALTH_FAKE names a JSON file
 * `{ pressure, swapUsedBytes?, swapTotalBytes?, top?: [{ name, rssBytes, count? }] }`
 * read in place of the OS on every sample. Honoured only in an isolated
 * instance (WMUX_DATA_SUFFIX set) or under tests, so a stray variable cannot
 * fake pressure on someone's real instance.
 */
export function fakeReadingPath(env: NodeJS.ProcessEnv): string | null {
  const file = env.WMUX_MACHINE_HEALTH_FAKE;
  if (!file) return null;
  return env.WMUX_DATA_SUFFIX || env.VITEST ? file : null;
}

function readFake(file: string): Parameters<typeof machineHealthFrom>[0] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      pressure?: MemoryPressureLevel; swapUsedBytes?: number; swapTotalBytes?: number;
      top?: { name: string; rssBytes: number; count?: number }[];
    };
    const top = (raw.top ?? []).map((p) => ({ name: p.name, rssBytes: p.rssBytes, count: p.count ?? 1, systemDaemonHog: isSystemDaemonHog(p.name, p.rssBytes) }));
    return {
      pressure: raw.pressure ?? 'normal',
      swap: typeof raw.swapUsedBytes === 'number' ? { usedBytes: raw.swapUsedBytes, totalBytes: raw.swapTotalBytes ?? raw.swapUsedBytes } : null,
      processes: top.sort((a, b) => b.rssBytes - a.rssBytes),
      now: Date.now(),
    };
  } catch { return null; }
}

export async function sampleMachineHealth(): Promise<MachineHealthSnapshot> {
  const fake = fakeReadingPath(process.env);
  if (fake) {
    const input = readFake(fake);
    if (input) return machineHealthFrom(input);
  }
  const [pressure, swap, processes] = await Promise.all([
    memoryPressureLevel().catch((): MemoryPressureLevel => 'unknown'),
    readSwap().catch(() => null),
    readProcesses().catch(() => []),
  ]);
  return machineHealthFrom({ pressure, swap, processes, now: Date.now() });
}

// ── The one shared state in main ─────────────────────────────────────────────

let current: MachineHealthSnapshot = NORMAL_MACHINE_HEALTH;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;
const listeners = new Set<(s: MachineHealthSnapshot) => void>();

/** The latest sample (normal until the first one lands). */
export function getMachineHealth(): MachineHealthSnapshot {
  return current;
}

export function onMachineHealthChange(listener: (s: MachineHealthSnapshot) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Whether two samples would read differently to a person (state, swap, top or hog). */
function readsDifferently(a: MachineHealthSnapshot, b: MachineHealthSnapshot): boolean {
  const key = (s: MachineHealthSnapshot) => JSON.stringify([s.state, s.swapUsedBytes, s.top, s.hog]);
  return key(a) !== key(b);
}

export async function refreshMachineHealth(sample: () => Promise<MachineHealthSnapshot> = sampleMachineHealth): Promise<MachineHealthSnapshot> {
  if (inFlight) return current;
  inFlight = true;
  try {
    const next = await sample();
    const changed = readsDifferently(current, next);
    current = next;
    if (changed) for (const l of listeners) l(next);
  } catch { /* keep the last sample */ } finally {
    inFlight = false;
  }
  return current;
}

/** Start sampling (idempotent); returns the stop. */
export function startMachineHealth(intervalMs = SAMPLE_INTERVAL_MS): () => void {
  if (!timer) {
    void refreshMachineHealth();
    timer = setInterval(() => { void refreshMachineHealth(); }, intervalMs);
    timer.unref?.();
  }
  return () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
}

/** Tests only: back to the state before any sample. */
export function resetMachineHealthForTests(): void {
  current = NORMAL_MACHINE_HEALTH;
  inFlight = false;
  listeners.clear();
}
