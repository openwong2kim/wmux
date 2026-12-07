// The daemon's pane tree usage sampler (shared/paneTreeUsage.ts).
//
// The daemon reads it, not main: it owns the PTYs and the shells' identity
// stamps, and a tree keeps growing while the app window is closed or on a
// machine with no app at all. main keeps its own name-grouped sample
// (main/health/machineHealth.ts) and shows it alone when this is missing.
//
// Cost. Memory pressure is read every PRESSURE_INTERVAL_MS, in process (a
// sysctl on macOS, /proc/meminfo on Linux), with nothing spawned. The trees
// are read only while pressure is warning (every WARNING_INTERVAL_MS) or
// critical (every CRITICAL_INTERVAL_MS): one native process table (the walk
// PortWatcher already takes every 10 s), then each tree pid's footprint on
// macOS (in process, about a microsecond each) or the table's resident bytes
// on Linux. Without the native table, one `ps`. A healthy machine reads no
// table at all. Windows is not sampled (no cheap per-process memory read yet).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { MemoryPressureLevel } from '../../shared/daemon/daemonProgress';
import {
  EMPTY_PANE_TREE_SNAPSHOT,
  PANE_TREE_TOP_COUNT,
  type PaneTreeMetric,
  type PaneTreeUsageSnapshot,
} from '../../shared/paneTreeUsage';
import { readTreeProcessTable } from '../nativeProcessTable';
import { footprintAvailable, processFootprint } from './processFootprint';
import {
  attributePaneTrees,
  parsePsTreeRows,
  selfAndAncestors,
  type PaneRoot,
  type TreeRow,
} from './paneTreeUsage';

export const PRESSURE_INTERVAL_MS = 20_000;
export const WARNING_INTERVAL_MS = 20_000;
export const CRITICAL_INTERVAL_MS = 5_000;
/** An on-demand read (Fleet's Details) reuses a sample this fresh. */
export const ON_DEMAND_FRESH_MS = 2_000;
const PS_TIMEOUT_MS = 2_000;

export interface TreeTable {
  rows: TreeRow[];
  metric: PaneTreeMetric;
  memoryOf: (row: TreeRow) => number | null;
}

export interface PaneTreeHealthDeps {
  pressure: () => Promise<MemoryPressureLevel>;
  /** The live panes to attribute (no exec runs, no WSL panes). */
  roots: () => PaneRoot[];
  /** One table, or null when it cannot be read. */
  readTable: () => Promise<TreeTable | null>;
  startOf: (pid: number) => string | null;
  selfPid: number;
  ownUid: number | null;
  broadcast: (snapshot: PaneTreeUsageSnapshot) => void;
  now?: () => number;
}

const raised = (p: MemoryPressureLevel): boolean => p === 'warning' || p === 'critical';

export class PaneTreeHealth {
  private current: PaneTreeUsageSnapshot = EMPTY_PANE_TREE_SNAPSHOT;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<PaneTreeUsageSnapshot> | null = null;
  private stopped = true;
  private readonly now: () => number;

  constructor(private readonly deps: PaneTreeHealthDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The latest sample (empty until pressure first rises). */
  latest(): PaneTreeUsageSnapshot {
    return this.current;
  }

  /** Start sampling (idempotent). */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A sample now, for an on-demand read: the last one when it is fresh, else
   *  a new one (trees read whatever the pressure). Never broadcasts. */
  async sampleNow(): Promise<PaneTreeUsageSnapshot> {
    if (this.current.sampledAt > 0 && this.now() - this.current.sampledAt < ON_DEMAND_FRESH_MS) return this.current;
    return this.sample(true);
  }

  /** One tick: read pressure, read the trees while it is raised, broadcast a
   *  raised sample and the first normal one after it. Returns the delay to the next tick. */
  async tick(): Promise<number> {
    const before = this.current.pressure;
    const next = await this.sample(false);
    if (raised(next.pressure) || raised(before)) {
      try { this.deps.broadcast(next); } catch { /* a broadcast is best-effort */ }
    }
    if (next.pressure === 'critical') return CRITICAL_INTERVAL_MS;
    return next.pressure === 'warning' ? WARNING_INTERVAL_MS : PRESSURE_INTERVAL_MS;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().then(
        (delay) => this.schedule(delay),
        () => this.schedule(PRESSURE_INTERVAL_MS),
      );
    }, delayMs);
    this.timer.unref?.();
  }

  private sample(force: boolean): Promise<PaneTreeUsageSnapshot> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.read(force).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async read(force: boolean): Promise<PaneTreeUsageSnapshot> {
    const pressure = await this.deps.pressure().catch((): MemoryPressureLevel => 'unknown');
    const sampledAt = this.now();
    if (!force && !raised(pressure)) {
      this.current = { pressure, metric: this.current.metric, panes: [], sampledAt };
      return this.current;
    }
    const table = await this.deps.readTable().catch(() => null);
    if (!table) {
      // Unreadable: keep the last panes rather than report none.
      this.current = { ...this.current, pressure, sampledAt };
      return this.current;
    }
    const trees = attributePaneTrees(table.rows, this.deps.roots(), {
      startOf: this.deps.startOf,
      memoryOf: table.memoryOf,
      protectedPids: selfAndAncestors(table.rows, this.deps.selfPid),
      ownUid: this.deps.ownUid,
    });
    this.current = {
      pressure,
      metric: table.metric,
      panes: trees.slice(0, PANE_TREE_TOP_COUNT).map((t) => t.usage),
      sampledAt,
    };
    return this.current;
  }
}

// ── Reading the OS ───────────────────────────────────────────────────────────

function runPs(): Promise<string | null> {
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  if (!ps) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(ps, ['-A', '-o', 'pid=,ppid=,uid=,tty=,rss='],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

/** The native table with the tree fields, else one `ps`. macOS measures each
 *  process's footprint (falling back to resident size without koffi). */
export async function readTreeTable(): Promise<TreeTable | null> {
  const native = await readTreeProcessTable();
  let rows: TreeRow[] | null = native
    ? native.map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      tty: typeof r.tty === 'number' ? String(r.tty) : null,
      uid: typeof r.uid === 'number' ? r.uid : null,
      rssBytes: typeof r.rssBytes === 'number' ? r.rssBytes : null,
    }))
    : null;
  if (!rows) {
    const out = await runPs();
    if (out === null) return null;
    rows = parsePsTreeRows(out);
    if (rows.length === 0) return null;
  }
  if (process.platform === 'darwin' && footprintAvailable()) {
    return { rows, metric: 'footprint', memoryOf: (row) => processFootprint(row.pid) };
  }
  return { rows, metric: 'rss', memoryOf: (row) => (typeof row.rssBytes === 'number' ? row.rssBytes : null) };
}

/** Pressure from WMUX_MACHINE_HEALTH_FAKE's `pressure` when the fake is
 *  honoured (main/health/machineHealth.ts fakeReadingPath), else null. */
export function fakePressure(file: string | null): MemoryPressureLevel | null {
  if (!file) return null;
  try {
    const p = (JSON.parse(fs.readFileSync(file, 'utf8')) as { pressure?: unknown }).pressure;
    return p === 'normal' || p === 'warning' || p === 'critical' || p === 'unknown' ? p : null;
  } catch {
    return null;
  }
}
