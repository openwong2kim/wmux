import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createNativePaneStop, packagedReaperExe, reaperExeCandidates, type PaneStopNative } from '../nativePaneStop';
import { deliberateSleep } from '../../test-utils/waitFor';

function fake(overrides: Partial<PaneStopNative> = {}) {
  const native: PaneStopNative = {
    setPaneCloseKeep: vi.fn(),
    disarmPaneJobs: vi.fn(() => ({ cleared: 2, refused: 0 })),
    ...overrides,
  };
  return native;
}

describe('createNativePaneStop', () => {
  it('on Windows hands the keep setting and the clean-exit disarm to the core', () => {
    const native = fake();
    const logs: string[] = [];
    const stop = createNativePaneStop({ log: (_l, m) => logs.push(m), platform: 'win32', load: () => native });
    stop.setKeep(true);
    stop.setKeep(false);
    stop.disarm();
    expect(native.setPaneCloseKeep).toHaveBeenNthCalledWith(1, true);
    expect(native.setPaneCloseKeep).toHaveBeenNthCalledWith(2, false);
    expect(native.disarmPaneJobs).toHaveBeenCalledOnce();
    expect(logs.join('\n')).toMatch(/2 pane job\(s\) disarmed/);
  });

  it('elsewhere never loads the core', () => {
    const load = vi.fn(() => fake());
    const stop = createNativePaneStop({ log: () => undefined, platform: 'darwin', load });
    stop.setKeep(true);
    stop.disarm();
    expect(load).not.toHaveBeenCalled();
  });

  it('a core without the contract is logged once and never throws', () => {
    const logs: string[] = [];
    const load = vi.fn(() => { throw new Error('Native terminal core lacks pane-stop-v1'); });
    const stop = createNativePaneStop({ log: (_l, m) => logs.push(m), platform: 'win32', load });
    expect(() => { stop.setKeep(true); stop.disarm(); stop.setKeep(false); }).not.toThrow();
    expect(load).toHaveBeenCalledOnce();
    expect(logs).toHaveLength(1);
  });

  it('a refused disarm is a warning', () => {
    const logs: string[] = [];
    const native = fake({ disarmPaneJobs: vi.fn(() => ({ cleared: 1, refused: 1 })) });
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => native }).disarm();
    expect(logs).toEqual([expect.stringMatching(/^warn .*1 pane job\(s\) could not be disarmed/)]);
  });

  it('starts the pane reaper from the binary it is given', async () => {
    const startPaneReaper = vi.fn(async () => ({ pid: 42, brokeAway: true }));
    const logs: string[] = [];
    const stop = createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => fake({ startPaneReaper }), reaperExe: () => 'C:\\wmux\\resources\\native-hooks\\wmux-native.exe' });
    stop.startReaper();
    expect(startPaneReaper).toHaveBeenCalledWith('C:\\wmux\\resources\\native-hooks\\wmux-native.exe');
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^info .*pane reaper 42 started/)]), { timeout: 5_000 });
  });

  it('returns before the reaper is created, and logs the start once it is', async () => {
    let created!: (started: { pid: number; brokeAway: boolean }) => void;
    const startPaneReaper = vi.fn(() => new Promise<{ pid: number; brokeAway: boolean }>((resolve) => { created = resolve; }));
    const logs: string[] = [];
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => fake({ startPaneReaper }), reaperExe: () => 'x.exe' }).startReaper();
    expect(startPaneReaper).toHaveBeenCalledTimes(1);
    await deliberateSleep(20, 'negative: nothing is logged while the create runs');
    expect(logs).toEqual([]);
    created({ pid: 42, brokeAway: true });
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^info .*pane reaper 42 started/)]), { timeout: 5_000 });
  });

  it('a core that returns the result itself is still logged', async () => {
    const logs: string[] = [];
    const native = fake({ startPaneReaper: vi.fn(() => ({ pid: 42, brokeAway: true })) });
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => native, reaperExe: () => 'x.exe' }).startReaper();
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^info .*pane reaper 42 started/)]), { timeout: 5_000 });
  });

  it('a reaper left inside a job that refuses breakaway is a warning', async () => {
    const logs: string[] = [];
    const native = fake({ startPaneReaper: vi.fn(async () => ({ pid: 42, brokeAway: false })) });
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => native, reaperExe: () => 'x.exe' }).startReaper();
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^warn .*refuses breakaway/)]), { timeout: 5_000 });
  });

  it('runs without a reaper when there is no binary, no contract, or the start fails', async () => {
    const startPaneReaper = vi.fn(() => { throw new Error('CreateProcessW error 2'); });
    const logs: string[] = [];
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => fake({ startPaneReaper }), reaperExe: () => null }).startReaper();
    expect(startPaneReaper).not.toHaveBeenCalled();
    expect(logs).toEqual([expect.stringMatching(/^info .*no wmux-native/)]);
    expect(() => createNativePaneStop({ log: () => undefined, platform: 'win32', load: () => fake(), reaperExe: () => 'x.exe' }).startReaper()).not.toThrow();
    logs.length = 0;
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => fake({ startPaneReaper }), reaperExe: () => 'x.exe' }).startReaper();
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^warn .*could not start \(CreateProcessW error 2\)/)]), { timeout: 5_000 });
    // A rejection from the core is the same warning.
    logs.length = 0;
    const rejected = vi.fn(async () => { throw new Error('CreateProcessW error 2'); });
    createNativePaneStop({ log: (l, m) => logs.push(`${l} ${m}`), platform: 'win32', load: () => fake({ startPaneReaper: rejected }), reaperExe: () => 'x.exe' }).startReaper();
    await vi.waitFor(() => expect(logs).toEqual([expect.stringMatching(/^warn .*could not start \(CreateProcessW error 2\)/)]), { timeout: 5_000 });
  });

  it('the packaged reaper is wmux-native under resources/native-hooks, found from the daemon bundle too', () => {
    const resources = path.join('C:', 'wmux', 'resources');
    const exe = path.join(resources, 'native-hooks', 'wmux-native.exe');
    expect(reaperExeCandidates(path.join(resources, 'daemon-bundle'), resources)).toEqual([exe, exe]);
    // The daemon runs as node, where process.resourcesPath may be unset.
    expect(reaperExeCandidates(path.join(resources, 'daemon-bundle'), undefined)).toEqual([exe]);
    expect(packagedReaperExe(path.join(__dirname, 'no-such-bundle'), undefined)).toBeNull();
  });

  it('the daemon pushes the setting at start and on change, and disarms where a clean exit is decided', () => {
    const src = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
    expect(src).toMatch(/paneJob\.enter\(\);[\s\S]{0,200}nativePaneStop\.setKeep\(paneCloseStopper\.keepBackgroundProcesses\(\)\)/);
    expect(src).toMatch(/nativePaneStop\.setKeep\(paneCloseStopper\.keepBackgroundProcesses\(\)\);[\s\S]{0,120}nativePaneStop\.startReaper\(\);/);
    expect(src).toMatch(/paneCloseStopper\.set\(\{ keepBackgroundProcesses: keep \}\);\s*nativePaneStop\.setKeep\(keep\);/);
    const shutdown = src.slice(src.indexOf('async function shutdown('));
    const disarm = shutdown.indexOf('nativePaneStop.disarm()');
    expect(disarm).toBeGreaterThan(shutdown.indexOf('paneJob.disarm()'));
    // Before anything awaits: a kill budget can end the shutdown at any await.
    expect(disarm).toBeLessThan(shutdown.indexOf('await '));
    expect(disarm).toBeLessThan(shutdown.indexOf('sessionManager.disposeAll()'));
  });
});
