// Machine health (main/health/machineHealth.ts): memory pressure, swap and the
// processes holding the most memory, sampled locally so wmux can say so before
// a machine full of agents stalls, and so fan-out can stop adding to it.
// Nothing here leaves the machine.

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

/** The facts after the state: "swap 9.2 GB · fseventsd 24 GB" (the hog, else the top process). */
export function machineHealthFacts(s: MachineHealthSnapshot): string {
  const parts: string[] = [];
  if (s.swapUsedBytes !== null && s.swapUsedBytes > 0) parts.push(`swap ${formatMemoryBytes(s.swapUsedBytes)}`);
  const lead = s.hog ?? s.top[0];
  if (lead) parts.push(machineHealthProcessText(lead));
  return parts.join(' · ');
}
