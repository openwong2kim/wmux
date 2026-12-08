// Pane tree usage (daemon/health/paneTreeHealth.ts): the memory and process
// count of each pane's process tree, read by the daemon while this machine's
// memory pressure is warning or worse, so the health warning can name the
// pane whose tree is growing. Local only; nothing here leaves the machine.

import type { MachineHealthState } from './machineHealth';

/** How a pane tree's bytes were measured: macOS physical footprint (what
 *  Activity Monitor shows, compressed pages included), else resident set size. */
export type PaneTreeMetric = 'footprint' | 'rss';

export interface PaneTreeUsage {
  sessionId: string;
  /** Bytes held by every process in the tree, by `metric`. */
  bytes: number;
  /** Processes in the tree, the pane's shell and detached ones included. */
  count: number;
  /** Of `count`, processes that left the tree (re-parented) but still run on
   *  the pane's terminal, started after its shell. */
  detached: number;
  /** Processes whose memory could not be read (counted, 0 bytes). */
  unread: number;
  /** The tree could not be proven to be this pane's, so it is shown and
   *  never acted on: `unstamped` when the shell's start was not stamped at
   *  spawn, `unreadable` when it was but the shell's start cannot be read now. */
  unverifiedRoot?: 'unstamped' | 'unreadable';
}

export interface PaneTreeUsageSnapshot {
  /** Memory pressure as the daemon read it for this sample. */
  pressure: MachineHealthState;
  metric: PaneTreeMetric;
  /** Largest first, at most PANE_TREE_TOP_COUNT. Empty while pressure is normal. */
  panes: PaneTreeUsage[];
  sampledAt: number;
  /** When `panes` were last read: earlier than `sampledAt` when this sample's
   *  table could not be read and the last panes were kept. */
  panesReadAt?: number;
}

/** Daemon RPCs that pause, resume and stop one pane's tree. First-party only
 *  (the wmux app): never reachable through MCP, the CLI, the phone or a
 *  remote PC. Params `{ sessionId }`; result `{ ok: true }` or
 *  `{ ok: false, code }` (health/paneTreePauses.ts PaneTreeActionCode).
 *  `list` takes no params and answers `{ ok: true, paused: PaneTreePausedEntry[] }`. */
export const PANE_TREE_RPC = {
  pause: 'session.treePause',
  resume: 'session.treeResume',
  stop: 'session.treeStop',
  list: 'session.treePausedList',
} as const;

/** One paused pane, as `session.treePausedList` lists it. */
export interface PaneTreePausedEntry {
  sessionId: string;
  at: number;
  by?: 'auto';
}

/** A paused pane as the app shows it: the pause, plus the tree's size and
 *  process count from the latest sample main saw of it (absent when none). */
export interface PaneTreePausedInfo {
  at: number;
  by?: 'auto';
  bytes?: number;
  count?: number;
}

/** The tree acts the app offers (main's IPC → PANE_TREE_RPC). */
export type PaneTreeAction = 'pause' | 'resume' | 'stop';
export function isPaneTreeAction(v: unknown): v is PaneTreeAction {
  return v === 'pause' || v === 'resume' || v === 'stop';
}

/** `session.treePaused` event data: the pane's tree was paused, or no longer
 *  is (`resumed` by the owner, `stopped` by Stop, `ended` with its pane). */
export type PaneTreePausedEvent = { paused: { at: number; by?: 'auto' } } | { paused: null; reason: 'resumed' | 'stopped' | 'ended' };

/** How many pane trees a snapshot carries. */
export const PANE_TREE_TOP_COUNT = 5;

export const EMPTY_PANE_TREE_SNAPSHOT: PaneTreeUsageSnapshot = {
  pressure: 'normal', metric: 'rss', panes: [], sampledAt: 0,
};
