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
// on Linux, or its working sets on Windows. Without the native table, one
// `ps` (none on Windows: there the native table with `process-table-tree-v1`
// is required, paneTreeHealthSupported). A healthy machine reads no table at
// all. Windows rows carry no terminal, uid or start, so a Windows tree is the
// shell's descendants only, unverified (never auto-paused), and a ppid that
// names a reused pid is not caught there.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { MemoryPressureLevel } from '../../shared/daemon/daemonProgress';
import {
  EMPTY_PANE_TREE_SNAPSHOT,
  PANE_TREE_TOP_COUNT,
  type PaneTreeMetric,
  type PaneTreeUsageSnapshot,
} from '../../shared/paneTreeUsage';
import { readTreeProcessTable, treeTableUsable } from '../nativeProcessTable';
import { footprintAvailable, processFootprint } from './processFootprint';
import {
  attributePaneTrees,
  parsePsTreeRows,
  selfAndAncestors,
  type PaneRoot,
  type PaneTree,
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
  /** A process's uid when the table row carries none. */
  uidOf?: (pid: number) => number | null;
  broadcast: (snapshot: PaneTreeUsageSnapshot) => void;
  /** Each tick's sample with its trees (none while pressure is not raised), before it is broadcast. */
  onTrees?: (snapshot: PaneTreeUsageSnapshot, trees: PaneTree[]) => void;
  now?: () => number;
}

/** Whether pane trees are sampled here: macOS and Linux always (`ps` stands
 *  in for the native table), Windows only with the native tree table, whose
 *  rows carry the working set. */
export function paneTreeHealthSupported(
  platform: NodeJS.Platform = process.platform,
  treeUsable: () => boolean = treeTableUsable,
): boolean {
  if (platform === 'darwin' || platform === 'linux') return true;
  return platform === 'win32' && treeUsable();
}

const raised = (p: MemoryPressureLevel): boolean => p === 'warning' || p === 'critical';

/** A sample as kept here: when its trees were read, if they were. */
type Sample = PaneTreeUsageSnapshot & { treesReadAt?: number };

export class PaneTreeHealth {
  /** The ticks' sample: what was last broadcast. Only tick() writes it. */
  private current: Sample = EMPTY_PANE_TREE_SNAPSHOT;
  /** A raised sample went out and the normal one that ends it has not yet. */
  private easePending = false;
  /** The last on-demand read, kept apart so it never changes what tick() broadcasts. */
  private onDemand: Sample | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tickInFlight: Promise<Sample> | null = null;
  private demandInFlight: Promise<Sample> | null = null;
  private stopped = true;
  private readonly now: () => number;

  constructor(private readonly deps: PaneTreeHealthDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The ticks' latest sample (empty until pressure first rises). */
  latest(): PaneTreeUsageSnapshot {
    return strip(this.current);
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

  /** A sample with the trees read, whatever the pressure, for an on-demand
   *  read: a tick's or an earlier on-demand sample that read the trees within
   *  ON_DEMAND_FRESH_MS, else a new read. Never broadcasts, never changes the
   *  ticks' state. */
  async sampleNow(): Promise<PaneTreeUsageSnapshot> {
    const fresh = (s: Sample | null): s is Sample =>
      !!s && s.treesReadAt !== undefined && this.now() - s.treesReadAt < ON_DEMAND_FRESH_MS;
    if (fresh(this.current)) return strip(this.current);
    if (fresh(this.onDemand)) return strip(this.onDemand);
    if (!this.demandInFlight) {
      // Fallback when the table cannot be read: the latest sample that read the trees.
      const candidates: Sample[] = [this.current];
      if (this.onDemand) candidates.push(this.onDemand);
      const prev = candidates
        .filter((c) => c.treesReadAt !== undefined)
        .sort((a, b) => (b.treesReadAt ?? 0) - (a.treesReadAt ?? 0))[0] ?? null;
      this.demandInFlight = this.read(true, prev)
        .then((s) => { this.onDemand = s; return s; })
        .finally(() => { this.demandInFlight = null; });
    }
    return strip(await this.demandInFlight);
  }

  /** One tick: read pressure, read the trees while it is raised, broadcast a
   *  raised sample and the first normal one after it. Returns the delay to the next tick. */
  async tick(): Promise<number> {
    if (this.tickInFlight) await this.tickInFlight;
    this.tickInFlight = this.read(false, this.current);
    let next: Sample;
    try {
      next = await this.tickInFlight;
    } finally {
      this.tickInFlight = null;
    }
    this.current = next;
    // An unknown sample keeps a pending ease: the first normal one ends it.
    const send = raised(next.pressure) || (this.easePending && next.pressure === 'normal');
    if (send) {
      this.easePending = raised(next.pressure);
      try { this.deps.broadcast(strip(next)); } catch { /* a broadcast is best-effort */ }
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

  /** A sample; `prev` is kept for its panes when the table cannot be read. */
  private async read(force: boolean, prev: Sample | null): Promise<Sample> {
    const pressure = await this.deps.pressure().catch((): MemoryPressureLevel => 'unknown');
    const sampledAt = this.now();
    if (!force && !raised(pressure)) {
      const calm: Sample = { pressure, metric: prev?.metric ?? 'rss', panes: [], sampledAt };
      try { this.deps.onTrees?.(calm, []); } catch { /* the hook is best-effort */ }
      return calm;
    }
    const table = await this.deps.readTable().catch(() => null);
    if (!table && !force) {
      // No trees to judge: the hook reads it as unknown, which never acts.
      try { this.deps.onTrees?.({ pressure: 'unknown', metric: prev?.metric ?? 'rss', panes: [], sampledAt }, []); } catch { /* best-effort */ }
    }
    if (!table) {
      // Unreadable: keep the last panes rather than report none.
      return { ...(prev ?? EMPTY_PANE_TREE_SNAPSHOT), pressure, sampledAt };
    }
    const trees = attributePaneTrees(table.rows, this.deps.roots(), {
      startOf: this.deps.startOf,
      memoryOf: table.memoryOf,
      protectedPids: selfAndAncestors(table.rows, this.deps.selfPid),
      ownUid: this.deps.ownUid,
      ...(this.deps.uidOf ? { uidOf: this.deps.uidOf } : {}),
    });
    const sample: Sample = {
      pressure,
      metric: table.metric,
      panes: trees.slice(0, PANE_TREE_TOP_COUNT).map((t) => t.usage),
      sampledAt,
      treesReadAt: sampledAt,
    };
    if (!force) {
      try { this.deps.onTrees?.(strip(sample), trees); } catch { /* the hook is best-effort */ }
    }
    return sample;
  }
}

/** The wire form: the internal `treesReadAt` as `panesReadAt`. */
function strip(s: Sample): PaneTreeUsageSnapshot {
  const wire: Sample = { ...s };
  delete wire.treesReadAt;
  if (s.treesReadAt !== undefined) wire.panesReadAt = s.treesReadAt;
  return wire;
}

// ── Reading the OS ───────────────────────────────────────────────────────────

function runPs(): Promise<string | null> {
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  if (!ps) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(ps, ['-A', '-o', 'pid=,ppid=,uid=,tty=,rss=,stat='],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

/** The native table with the tree fields, else one `ps`. macOS measures each
 *  process's footprint (falling back to resident size without koffi). */
export async function readTreeTable(): Promise<TreeTable | null> {
  const footprint = process.platform === 'darwin' && footprintAvailable();
  // macOS rows carry no resident bytes: without footprints, `ps` gives them.
  const native = process.platform === 'darwin' && !footprint ? undefined : await readTreeProcessTable();
  let rows: TreeRow[] | null = native
    ? native.map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      tty: typeof r.tty === 'number' ? String(r.tty) : null,
      uid: typeof r.uid === 'number' ? r.uid : null,
      rssBytes: typeof r.rssBytes === 'number' ? r.rssBytes : null,
      ...(typeof r.stopped === 'boolean' ? { stopped: r.stopped } : {}),
    }))
    : null;
  if (!rows) {
    const out = await runPs();
    if (out === null) return null;
    rows = parsePsTreeRows(out);
    if (rows.length === 0) return null;
  }
  if (footprint) {
    return { rows, metric: 'footprint', memoryOf: (row) => processFootprint(row.pid) };
  }
  return { rows, metric: 'rss', memoryOf: (row) => (typeof row.rssBytes === 'number' ? row.rssBytes : null) };
}

/**
 * The candidate tree against the rest of the machine, all in resident size
 * from one `ps` (macOS refuses other users' footprints, so footprint cannot
 * be compared fairly): the tree's bytes, the largest process-name group
 * outside every pane tree (any user's: a database under its own account
 * counts), and whether a known OS daemon is over the hog size. null when
 * `ps` cannot be read. Run only for a candidate.
 */
export async function compareWithMachine(
  panePids: readonly number[],
  allPanePids: ReadonlySet<number>,
  isHog: (name: string, rssBytes: number) => boolean,
): Promise<{ paneBytes: number; largestOtherBytes: number; systemDaemonHog: boolean } | null> {
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  if (!ps) return null;
  const out = await new Promise<string | null>((resolve) => {
    execFile(ps, ['-A', '-o', 'pid=,uid=,rss=,comm='],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout) => resolve(err ? null : stdout));
  });
  if (out === null) return null;
  const mine = new Set(panePids);
  let paneBytes = 0;
  const groups = new Map<string, number>();
  const everyone = new Map<string, number>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const bytes = Number(m[3]) * 1024;
    const name = m[4].slice(m[4].lastIndexOf('/') + 1);
    everyone.set(name, (everyone.get(name) ?? 0) + bytes);
    if (mine.has(pid)) { paneBytes += bytes; continue; }
    if (allPanePids.has(pid)) continue;
    groups.set(name, (groups.get(name) ?? 0) + bytes);
  }
  return {
    paneBytes,
    largestOtherBytes: Math.max(0, ...groups.values()),
    systemDaemonHog: [...everyone].some(([name, bytes]) => isHog(name, bytes)),
  };
}

/** A process's effective uid from its /proc directory's owner (Linux), null when unreadable. */
export function procUid(pid: number): number | null {
  try {
    return fs.statSync(`/proc/${pid}`).uid;
  } catch {
    return null;
  }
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
