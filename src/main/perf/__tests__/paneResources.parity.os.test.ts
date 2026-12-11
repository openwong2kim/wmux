import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { loadNativeTerminalCore } from '../../../shared/nativeTerminalCore';
import { deliberateSleep } from '../../../test-utils/waitFor';
import {
  aggregatePaneResources,
  snapshotProcessesCim,
  snapshotProcessesNative,
  type ProcSnapshot,
} from '../paneResources';

// Fleet's pane chips from the native process table against the PowerShell CIM
// query they replace, on Windows. Run by native-terminal-core.yml after the
// module is built; elsewhere it skips when the module is absent.
let native = false;
if (process.platform === 'win32') {
  try {
    loadNativeTerminalCore('process-table-tree-v1');
    native = true;
  } catch (error) {
    if (process.env.WMUX_REQUIRE_RUST_CORE === '1') throw error;
  }
}

const MiB = 1024 * 1024;

/** The rows both snapshots show as the same process (same pid, parent and image). */
function shared(a: ProcSnapshot, b: ProcSnapshot): Set<number> {
  const out = new Set<number>();
  for (const [pid, row] of a) {
    const other = b.get(pid);
    if (other && other.ppid === row.ppid && other.name.toLowerCase() === row.name.toLowerCase()) out.add(pid);
  }
  return out;
}

const only = (snapshot: ProcSnapshot, pids: Set<number>): ProcSnapshot =>
  new Map([...snapshot].filter(([pid]) => pids.has(pid)));

describe.runIf(native)('pane resources: native table parity with CIM', () => {
  let child: ChildProcess | undefined;
  let grandchild: number | undefined;
  afterAll(() => {
    child?.kill();
    try { if (grandchild) process.kill(grandchild); } catch { /* already gone */ }
  });

  it('reads the same rows and the same per-pane memory', async () => {
    // A pane stand-in: an idle node with an idle node child, so the tree has
    // a descendant and its working set holds still between the two reads.
    child = spawn(process.execPath, ['-e',
      "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' }); setTimeout(() => {}, 120000)"],
    { windowsHide: true, stdio: 'ignore' });
    const root = child.pid as number;
    // Wait for the grandchild, then for both to finish starting up.
    await expect.poll(async () => {
      const snap = await snapshotProcessesNative();
      grandchild = snap ? [...snap].find(([, r]) => r.ppid === root)?.[0] : undefined;
      return grandchild !== undefined;
    }, { timeout: 15_000 }).toBe(true);
    await deliberateSleep(2_000, 'a just-started node keeps faulting pages in; let both settle before reading');

    // Back to back: native first, then CIM (about 650 ms on its own).
    const fromNative = await snapshotProcessesNative();
    const fromCim = await snapshotProcessesCim();
    expect(fromNative).toBeDefined();
    expect(fromCim.size).toBeGreaterThan(0);

    // The row sets: nearly every process either read shows, the other shows
    // too; only those that started or exited between the reads differ.
    const both = shared(fromNative!, fromCim);
    expect(both.size).toBeGreaterThan(Math.min(fromNative!.size, fromCim.size) * 0.9);
    expect(both.has(root)).toBe(true);

    // Per-pane memory over the rows both read, the same walk Fleet runs.
    const panes = new Map([['idle', root]]);
    const a = aggregatePaneResources(only(fromNative!, both), panes).idle;
    const b = aggregatePaneResources(only(fromCim, both), panes).idle;
    expect(a.image?.toLowerCase()).toBe(b.image?.toLowerCase());
    expect(b.rss).toBeGreaterThan(0);
    // Both read the same kernel counter (SYSTEM_PROCESS_INFORMATION's
    // WorkingSetSize), but not at the same moment: the CIM query runs for
    // most of a second after the native read, and an idle node's working set
    // still moves by pages (timers, GC, the memory manager trimming or
    // faulting pages back). 15% of the pane, or 4 MiB for a small one,
    // covers that drift; a wrong field (a virtual size) is off by far more.
    expect(Math.abs(a.rss - b.rss)).toBeLessThanOrEqual(Math.max(b.rss * 0.15, 4 * MiB));
  }, 90_000);
});
