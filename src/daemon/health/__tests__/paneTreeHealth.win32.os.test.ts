import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Pane tree usage on Windows: sampled only with the native tree table
// (`process-table-tree-v1`), whose rows carry the working set as rssBytes and
// no terminal, uid or start. The native table is stubbed; the platform is
// spoofed as win32.
const native = vi.hoisted(() => ({ readTreeProcessTable: vi.fn(), treeTableUsable: vi.fn() }));
vi.mock('../../nativeProcessTable', () => native);

import { PaneTreeHealth, paneTreeHealthSupported, readTreeTable } from '../paneTreeHealth';

const MiB = 1024 * 1024;
const realPlatform = process.platform;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  native.readTreeProcessTable.mockReset();
  native.treeTableUsable.mockReset();
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
});

describe('pane tree health on Windows', () => {
  it('is sampled with the native tree table, and not without it', () => {
    native.treeTableUsable.mockReturnValue(true);
    expect(paneTreeHealthSupported()).toBe(true);
    native.treeTableUsable.mockReturnValue(false);
    expect(paneTreeHealthSupported()).toBe(false);
    // macOS and Linux never depend on it (`ps` stands in).
    expect(paneTreeHealthSupported('linux', () => false)).toBe(true);
    expect(paneTreeHealthSupported('darwin', () => false)).toBe(true);
  });

  it('attributes each pane its tree\'s working sets from tree-v1 rows', async () => {
    native.readTreeProcessTable.mockResolvedValue([
      { pid: 4, ppid: 0, name: 'System', rssBytes: MiB },
      { pid: 100, ppid: 4, name: 'pwsh.exe', rssBytes: 10 * MiB },
      { pid: 200, ppid: 100, name: 'claude.exe', rssBytes: 300 * MiB },
      { pid: 300, ppid: 200, name: 'node.exe', rssBytes: 60 * MiB },
      // Gone from the kernel list between the two reads: kept, unread.
      { pid: 400, ppid: 100, name: 'git.exe' },
      { pid: 999, ppid: 4, name: 'chrome.exe', rssBytes: 500 * MiB },
    ]);
    const table = await readTreeTable();
    expect(table?.metric).toBe('rss');
    const health = new PaneTreeHealth({
      pressure: async () => 'normal',
      roots: () => [{ sessionId: 's', pid: 100 }],
      readTable: readTreeTable,
      // Windows has no kernel start (processStartTime) and no uid.
      startOf: () => null,
      selfPid: 5_000,
      ownUid: null,
      broadcast: vi.fn(),
    });
    const sample = await health.sampleNow();
    expect(sample.metric).toBe('rss');
    expect(sample.panes).toEqual([expect.objectContaining({
      sessionId: 's',
      bytes: 370 * MiB,
      count: 4,
      detached: 0,
      unread: 1,
      unverifiedRoot: 'unstamped',
    })]);
  });
});
