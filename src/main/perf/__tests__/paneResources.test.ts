import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  aggregatePaneResources,
  collectPaneResources,
  parseCimCsv,
  snapshotFromNativeRows,
  type ProcSnapshot,
} from '../paneResources';
import { readTreeProcessTable, type NativeProcessRow } from '../../../daemon/nativeProcessTable';

vi.mock('../../../daemon/nativeProcessTable', () => ({ readTreeProcessTable: vi.fn() }));
// The CIM path's PowerShell call: promisify(execFile) resolves the callback's
// second argument, so the fake hands back `{ stdout }`.
const execFile = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile }));

const MB = 1024 * 1024;

function snap(rows: Array<[number, number, number, string]>): ProcSnapshot {
  const m: ProcSnapshot = new Map();
  for (const [pid, ppid, rss, name] of rows) m.set(pid, { ppid, rss, name });
  return m;
}

describe('aggregatePaneResources', () => {
  it('sums the shell PID plus its whole descendant tree', () => {
    // 100 = pwsh shell, 200 = claude (child), 300 = node (grandchild via claude)
    const snapshot = snap([
      [100, 1, 10 * MB, 'pwsh.exe'],
      [200, 100, 300 * MB, 'claude.exe'],
      [300, 200, 60 * MB, 'node.exe'],
      // Unrelated process — must NOT be attributed to the pane.
      [999, 1, 500 * MB, 'chrome.exe'],
    ]);
    const out = aggregatePaneResources(snapshot, new Map([['pty-a', 100]]));
    expect(out['pty-a'].rss).toBe((10 + 300 + 60) * MB);
    // Dominant DESCENDANT (not the shell) is claude.exe.
    expect(out['pty-a'].image).toBe('claude.exe');
  });

  it('picks the single heaviest descendant as the label, excluding the shell', () => {
    // Shell itself is huge, but the chip should name the heaviest CHILD.
    const snapshot = snap([
      [100, 1, 900 * MB, 'pwsh.exe'],
      [200, 100, 120 * MB, 'node.exe'],
      [300, 100, 370 * MB, 'claude.exe'],
    ]);
    const out = aggregatePaneResources(snapshot, new Map([['pty-a', 100]]));
    expect(out['pty-a'].rss).toBe((900 + 120 + 370) * MB);
    expect(out['pty-a'].image).toBe('claude.exe');
  });

  it('is cycle-safe: a PID whose parent points back at a descendant terminates', () => {
    // 100 -> 200 -> 300 -> (300's child claims to be 200 again = cycle)
    const snapshot = snap([
      [100, 1, 10 * MB, 'pwsh.exe'],
      [200, 100, 20 * MB, 'claude.exe'],
      [300, 200, 30 * MB, 'node.exe'],
      // 400 is a child of 300 but its own ppid ALSO makes 200 look like 400's
      // child via a corrupt back-edge; the visited-set must stop the walk.
      [400, 300, 40 * MB, 'python.exe'],
    ]);
    // Inject a real cycle: make 200 also a "child" of 400 by adding a phantom
    // adjacency — simulate by pointing 200's ppid consideration. We model the
    // cycle directly: 500 <-> 600.
    snapshot.set(500, { ppid: 600, rss: 5 * MB, name: 'a.exe' });
    snapshot.set(600, { ppid: 500, rss: 6 * MB, name: 'b.exe' });

    const out = aggregatePaneResources(
      snapshot,
      new Map([
        ['pty-a', 100],
        ['pty-cycle', 500],
      ]),
    );
    // Linear tree still fully summed.
    expect(out['pty-a'].rss).toBe((10 + 20 + 30 + 40) * MB);
    // Cycle walk terminates and sums each node exactly once (500 + 600).
    expect(out['pty-cycle'].rss).toBe((5 + 6) * MB);
    expect(out['pty-cycle'].image).toBe('b.exe'); // heaviest descendant of 500
  });

  it('orphan case: a root PID absent from the snapshot yields rss 0 and no image', () => {
    const snapshot = snap([[100, 1, 10 * MB, 'pwsh.exe']]);
    const out = aggregatePaneResources(snapshot, new Map([['pty-gone', 4242]]));
    expect(out['pty-gone']).toEqual({ rss: 0 });
    expect(out['pty-gone'].image).toBeUndefined();
  });

  it('shell with no descendants: rss is the shell only, no image', () => {
    const snapshot = snap([[100, 1, 12 * MB, 'pwsh.exe']]);
    const out = aggregatePaneResources(snapshot, new Map([['pty-a', 100]]));
    expect(out['pty-a']).toEqual({ rss: 12 * MB });
  });

  it('attributes multiple panes independently from one snapshot', () => {
    const snapshot = snap([
      [100, 1, 10 * MB, 'pwsh.exe'],
      [200, 100, 300 * MB, 'claude.exe'],
      [101, 1, 10 * MB, 'bash.exe'],
      [201, 101, 80 * MB, 'node.exe'],
    ]);
    const out = aggregatePaneResources(
      snapshot,
      new Map([
        ['pty-a', 100],
        ['pty-b', 101],
      ]),
    );
    expect(out['pty-a'].rss).toBe((10 + 300) * MB);
    expect(out['pty-a'].image).toBe('claude.exe');
    expect(out['pty-b'].rss).toBe((10 + 80) * MB);
    expect(out['pty-b'].image).toBe('node.exe');
  });
});

describe('parseCimCsv', () => {
  it('parses the ConvertTo-Csv projection into a PID map (by header name)', () => {
    const csv = [
      '"ProcessId","ParentProcessId","WorkingSetSize","Name"',
      '"100","4","10485760","pwsh.exe"',
      '"200","100","314572800","claude.exe"',
    ].join('\r\n');
    const m = parseCimCsv(csv);
    expect(m.size).toBe(2);
    expect(m.get(100)).toEqual({ ppid: 4, rss: 10485760, name: 'pwsh.exe' });
    expect(m.get(200)!.name).toBe('claude.exe');
  });

  it('honors column reorder (parses by header name, not position)', () => {
    const csv = [
      '"Name","WorkingSetSize","ProcessId","ParentProcessId"',
      '"claude.exe","314572800","200","100"',
    ].join('\n');
    const m = parseCimCsv(csv);
    expect(m.get(200)).toEqual({ ppid: 100, rss: 314572800, name: 'claude.exe' });
  });

  it('skips rows with an unparseable ProcessId and empty input', () => {
    expect(parseCimCsv('').size).toBe(0);
    const csv = [
      '"ProcessId","ParentProcessId","WorkingSetSize","Name"',
      '"","4","10","x.exe"',
      '"300","4","20","y.exe"',
    ].join('\n');
    const m = parseCimCsv(csv);
    expect(m.size).toBe(1);
    expect(m.has(300)).toBe(true);
  });
});

describe('snapshotProcesses: native table first, CIM as the fallback', () => {
  const realPlatform = process.platform;
  const readTree = vi.mocked(readTreeProcessTable);
  const cimCsv = [
    '"ProcessId","ParentProcessId","WorkingSetSize","Name"',
    '"100","1","1048576","pwsh.exe"',
    '"200","100","2097152","cim-only.exe"',
  ].join('\r\n');
  const row = (pid: number, ppid: number, name: string, rssBytes?: number): NativeProcessRow =>
    ({ pid, ppid, name, ...(rssBytes === undefined ? {} : { rssBytes }) });

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    readTree.mockReset();
    execFile.mockReset();
    execFile.mockImplementation((...args: unknown[]) => {
      (args[args.length - 1] as (e: null, out: { stdout: string }) => void)(null, { stdout: cimCsv });
    });
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform });
    vi.restoreAllMocks();
  });

  it('reads the native working sets and spawns no PowerShell', async () => {
    readTree.mockResolvedValue([
      row(100, 1, 'pwsh.exe', 10 * MB),
      row(200, 100, 'claude.exe', 300 * MB),
      row(999, 1, 'chrome.exe', 500 * MB),
    ]);
    const out = await collectPaneResources(new Map([['pty-a', 100]]));
    expect(out['pty-a']).toEqual({ rss: 310 * MB, image: 'claude.exe' });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('falls back to CIM when the native table is unavailable (missing, no tree-v1, latched off, failed)', async () => {
    readTree.mockResolvedValue(undefined);
    const out = await collectPaneResources(new Map([['pty-a', 100]]));
    expect(out['pty-a']).toEqual({ rss: 3 * MB, image: 'cim-only.exe' });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('falls back to CIM when the read rejects', async () => {
    readTree.mockRejectedValue(new Error('boom'));
    const out = await collectPaneResources(new Map([['pty-a', 100]]));
    expect(out['pty-a'].image).toBe('cim-only.exe');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('falls back to CIM when no native row carries a working set', async () => {
    readTree.mockResolvedValue([row(100, 1, 'pwsh.exe'), row(200, 100, 'claude.exe')]);
    const out = await collectPaneResources(new Map([['pty-a', 100]]));
    expect(out['pty-a'].image).toBe('cim-only.exe');
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('lets an overlapping caller wait for a native read instead of spawning PowerShell', async () => {
    let release: () => void = () => undefined;
    readTree.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve([row(100, 1, 'pwsh.exe', MB), row(200, 100, 'tui.exe', MB)]);
    }));
    readTree.mockResolvedValueOnce([row(100, 1, 'pwsh.exe', MB)]);
    const first = collectPaneResources(new Map([['pty-a', 100]]));
    const second = collectPaneResources(new Map([['pty-a', 100]]));
    await Promise.resolve();
    // The second read starts only after the first settles.
    expect(readTree).toHaveBeenCalledTimes(1);
    release();
    expect((await first)['pty-a']).toEqual({ rss: 2 * MB, image: 'tui.exe' });
    expect((await second)['pty-a']).toEqual({ rss: MB });
    expect(readTree).toHaveBeenCalledTimes(2);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('snapshotFromNativeRows', () => {
  it('keeps a row without a working set at 0 bytes, so its descendants stay in the walk', () => {
    const snapshot = snapshotFromNativeRows([
      { pid: 100, ppid: 1, name: 'pwsh.exe', rssBytes: 4 * MB },
      { pid: 200, ppid: 100, name: 'gone-from-kernel-list.exe', rssBytes: null },
      { pid: 300, ppid: 200, name: 'node.exe', rssBytes: 6 * MB },
    ])!;
    expect(snapshot.get(200)).toEqual({ ppid: 100, rss: 0, name: 'gone-from-kernel-list.exe' });
    const out = aggregatePaneResources(snapshot, new Map([['pty-a', 100]]));
    expect(out['pty-a']).toEqual({ rss: 10 * MB, image: 'node.exe' });
  });

  it('is undefined when no row carries a working set', () => {
    expect(snapshotFromNativeRows([{ pid: 1, ppid: 0, name: 'x.exe' }])).toBeUndefined();
  });
});
