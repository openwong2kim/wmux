// Machine health (main/health/machineHealth.ts): memory pressure, swap and the
// processes holding the most memory, sampled locally so wmux can say so before
// a machine full of agents stalls, and so fan-out can stop adding to it.
// Nothing here leaves the machine.

import type { PaneTreeUsage, PaneTreeUsageSnapshot } from './paneTreeUsage';

/** `normal` draws nothing; `unknown` (the OS would not say) reads as normal. */
export type MachineHealthState = 'normal' | 'warning' | 'critical' | 'unknown';

/** One process name's share of memory: every process of that name added up. */
export interface MachineHealthProcess {
  name: string;
  rssBytes: number;
  /** How many processes of that name. */
  count: number;
  /** A known OS daemon holding more than SYSTEM_DAEMON_HOG_BYTES. */
  systemDaemonHog: boolean;
}

export interface MachineHealthSnapshot {
  state: MachineHealthState;
  /** What the OS's own pressure signal said, before a hog raised it. */
  pressure: MachineHealthState;
  /** Swap in use and its size; null where it is not read (win32) or failed. */
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
  /** The three process names holding the most memory, largest first. */
  top: MachineHealthProcess[];
  /** The largest known system daemon over the threshold, or null. */
  hog: MachineHealthProcess | null;
  sampledAt: number;
  /** The daemon's pane trees (health.paneTrees), largest first; absent when
   *  it sent none, or none fresher than MACHINE_HEALTH_PANES_STALE_MS. */
  panes?: Pick<PaneTreeUsageSnapshot, 'metric' | 'panes' | 'sampledAt'>;
}

/** Pane trees older than two of main's samples are dropped (a hung daemon
 *  leaves the line as it reads without them). */
export const MACHINE_HEALTH_PANES_STALE_MS = 40_000;

/** `s` with the daemon's pane trees when they are fresh and not empty, else without. */
export function withPaneTrees(s: MachineHealthSnapshot, trees: PaneTreeUsageSnapshot | null, now: number): MachineHealthSnapshot {
  const base: MachineHealthSnapshot = { ...s };
  delete base.panes;
  // Aged by the last tree read that worked, not the last attempt.
  if (!trees || trees.panes.length === 0 || now - (trees.panesReadAt ?? trees.sampledAt) > MACHINE_HEALTH_PANES_STALE_MS) return base;
  return { ...base, panes: { metric: trees.metric, panes: trees.panes, sampledAt: trees.sampledAt } };
}

/** The pane tree the line names: the largest one, only when it holds more
 *  than every process name and the flagged daemon (sizes as each was read:
 *  a tree's footprint on macOS against names' RSS). */
export function machineHealthLeadPane(s: MachineHealthSnapshot): PaneTreeUsage | null {
  const pane = s.panes?.panes[0];
  if (!pane) return null;
  const largestName = Math.max(s.hog?.rssBytes ?? 0, s.top[0]?.rssBytes ?? 0);
  return pane.bytes > largestName ? pane : null;
}

/** A known system daemon holding more than this is flagged (one fixed threshold, no baseline). */
export const SYSTEM_DAEMON_HOG_BYTES = 8 * 1024 ** 3;

export const NORMAL_MACHINE_HEALTH: MachineHealthSnapshot = {
  state: 'normal', pressure: 'normal', swapUsedBytes: null, swapTotalBytes: null, top: [], hog: null, sampledAt: 0,
};

/** What fan-out does when it would start workers under critical pressure. */
export type MachineHealthSpawnPolicy = 'warn' | 'hold';
export const MACHINE_HEALTH_SPAWN_POLICIES: readonly MachineHealthSpawnPolicy[] = ['warn', 'hold'];
/** Permissive by default (owner decision 2026-11-13): warn, never refuse. */
export const DEFAULT_MACHINE_HEALTH_SPAWN_POLICY: MachineHealthSpawnPolicy = 'warn';

/** What the daemon does with the one pane tree about to freeze the machine
 *  (daemon/health/autoPausePolicy.ts). Off by default: warn only. */
export type MachineHealthAutoPause = 'off' | 'pause-top';
export const DEFAULT_MACHINE_HEALTH_AUTO_PAUSE: MachineHealthAutoPause = 'off';

export function isMachineHealthAutoPause(v: unknown): v is MachineHealthAutoPause {
  return v === 'off' || v === 'pause-top';
}

export function isMachineHealthSpawnPolicy(v: unknown): v is MachineHealthSpawnPolicy {
  return v === 'warn' || v === 'hold';
}

/** Whether the state is worth a line (warning or worse). */
export function machineHealthShown(state: MachineHealthState): boolean {
  return state === 'warning' || state === 'critical';
}

/** "9.2 GB", "512 MB": one decimal from 10 GB down, whole numbers above. */
export function formatMemoryBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 10) return `${Math.round(gb)} GB`;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / 1024 ** 2))} MB`;
}

/** "fseventsd 24 GB", "claude ×12 18 GB". */
export function machineHealthProcessText(p: MachineHealthProcess): string {
  return `${p.name}${p.count > 1 ? ` ×${p.count}` : ''} ${formatMemoryBytes(p.rssBytes)}`;
}

/** The facts after the state: "swap 9.2 GB · fseventsd 24 GB" (the hog, else
 *  the top process), or `paneLead` in its place when the caller names the
 *  pane tree that leads (machineHealthLeadPane). */
export function machineHealthFacts(s: MachineHealthSnapshot, paneLead?: string): string {
  const parts: string[] = [];
  if (s.swapUsedBytes !== null && s.swapUsedBytes > 0) parts.push(`swap ${formatMemoryBytes(s.swapUsedBytes)}`);
  const lead = s.hog ?? s.top[0];
  if (paneLead) parts.push(paneLead);
  else if (lead) parts.push(machineHealthProcessText(lead));
  return parts.join(' · ');
}
