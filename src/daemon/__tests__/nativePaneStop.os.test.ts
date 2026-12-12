import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createNativePaneStop, type PaneStopNative } from '../nativePaneStop';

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

  it('the daemon pushes the setting at start and on change, and disarms where a clean exit is decided', () => {
    const src = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
    expect(src).toMatch(/paneJob\.enter\(\);[\s\S]{0,200}nativePaneStop\.setKeep\(paneCloseStopper\.keepBackgroundProcesses\(\)\)/);
    expect(src).toMatch(/paneCloseStopper\.set\(\{ keepBackgroundProcesses: keep \}\);\s*nativePaneStop\.setKeep\(keep\);/);
    const shutdown = src.slice(src.indexOf('async function shutdown('));
    const disarm = shutdown.indexOf('nativePaneStop.disarm()');
    expect(disarm).toBeGreaterThan(shutdown.indexOf('paneJob.disarm()'));
    // Before anything awaits: a kill budget can end the shutdown at any await.
    expect(disarm).toBeLessThan(shutdown.indexOf('await '));
    expect(disarm).toBeLessThan(shutdown.indexOf('sessionManager.disposeAll()'));
  });
});
