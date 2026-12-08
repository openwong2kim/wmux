// The Fleet line names a pane only when its tree holds more than anything
// else, and pane data older than two of main's samples is dropped.
import { describe, expect, it } from 'vitest';
import {
  MACHINE_HEALTH_PANES_STALE_MS,
  machineHealthFacts,
  machineHealthLeadPane,
  NORMAL_MACHINE_HEALTH,
  withPaneTrees,
  type MachineHealthSnapshot,
} from '../machineHealth';
import type { PaneTreeUsage, PaneTreeUsageSnapshot } from '../paneTreeUsage';

const GB = 1024 ** 3;
const pane = (sessionId: string, bytes: number, count = 3): PaneTreeUsage => ({ sessionId, bytes, count, detached: 0, unread: 0 });
const trees = (panes: PaneTreeUsage[], sampledAt = 1_000): PaneTreeUsageSnapshot => ({ pressure: 'critical', metric: 'footprint', panes, sampledAt });
const critical: MachineHealthSnapshot = {
  ...NORMAL_MACHINE_HEALTH, state: 'critical', pressure: 'critical', swapUsedBytes: 9.2 * GB, swapTotalBytes: 12 * GB,
  top: [{ name: 'node', rssBytes: 13 * GB, count: 180, systemDaemonHog: false }],
};

describe('pane trees on the machine-health snapshot', () => {
  it('rides along while fresh, and is dropped when stale or empty', () => {
    const t = trees([pane('a', 14 * GB)]);
    expect(withPaneTrees(critical, t, 1_000 + MACHINE_HEALTH_PANES_STALE_MS).panes?.panes.map((p) => p.sessionId)).toEqual(['a']);
    expect(withPaneTrees(critical, t, 1_001 + MACHINE_HEALTH_PANES_STALE_MS).panes).toBeUndefined();
    expect(withPaneTrees(critical, trees([]), 1_000).panes).toBeUndefined();
    expect(withPaneTrees({ ...critical, panes: t }, null, 1_000).panes).toBeUndefined();
    // A later sample that could not read the table keeps old panes: aged by their read.
    const kept = { ...t, sampledAt: 1_000 + MACHINE_HEALTH_PANES_STALE_MS, panesReadAt: 1_000 };
    expect(withPaneTrees(critical, kept, 1_001 + MACHINE_HEALTH_PANES_STALE_MS).panes).toBeUndefined();
  });

  it('leads with the pane only when its tree is the largest holder of all', () => {
    const big = withPaneTrees(critical, trees([pane('a', 14 * GB, 212)]), 1_000);
    expect(machineHealthLeadPane(big)?.sessionId).toBe('a');
    expect(machineHealthFacts(big, '#w243-3 14 GB, 212 processes')).toBe('swap 9.2 GB · #w243-3 14 GB, 212 processes');
    const small = withPaneTrees(critical, trees([pane('a', 2 * GB)]), 1_000);
    expect(machineHealthLeadPane(small)).toBeNull();
    const hog = withPaneTrees({ ...critical, hog: { name: 'fseventsd', rssBytes: 24 * GB, count: 1, systemDaemonHog: true } }, trees([pane('a', 14 * GB)]), 1_000);
    expect(machineHealthLeadPane(hog)).toBeNull();
  });

  it('reads as before without a pane lead', () => {
    expect(machineHealthFacts(critical)).toBe('swap 9.2 GB · node ×180 13 GB');
  });
});
