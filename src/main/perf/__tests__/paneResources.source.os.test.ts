import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { collectPaneResources } from '../paneResources';
import { readTreeProcessTable, type NativeProcessRow } from '../../../daemon/nativeProcessTable';

// Which source serves Fleet's pane chips on Windows, with the native table and
// PowerShell stubbed: the native table when it answers, CIM otherwise.
vi.mock('../../../daemon/nativeProcessTable', () => ({ readTreeProcessTable: vi.fn() }));
// The CIM path's PowerShell call: promisify(execFile) resolves the callback's
// second argument, so the fake hands back `{ stdout }`.
const execFile = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile }));

const MB = 1024 * 1024;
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
