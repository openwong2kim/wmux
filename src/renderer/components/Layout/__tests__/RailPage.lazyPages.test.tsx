// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RailPage, { preloadRailPages } from '../RailPage';
import { useStore } from '../../../stores';

vi.mock('../../Git/GitPage', () => ({ default: () => <div>The Git page</div> }));

describe('rail pages load after the start', () => {
  it('opens a page that was not loaded yet', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const previousRoute = useStore.getState().appRoute;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => { useStore.setState({ appRoute: 'git' }); root.render(<RailPage />); });
      await vi.waitFor(() => expect(host.textContent).toContain('The Git page'), { timeout: 5_000 });
    } finally {
      act(() => root.unmount());
      useStore.setState({ appRoute: previousRoute });
    }
  });

  // One static import of a page puts it, and what it imports, back in the
  // chunk every start compiles.
  it('RailPage imports none of its pages statically', () => {
    const source = fs.readFileSync(path.join(__dirname, '../RailPage.tsx'), 'utf8');
    for (const page of ['Bots/BotsPage', 'FleetView/FleetView', 'Schedules/SchedulesView', 'Remote/RemotePage', 'Plugins/PluginsPage', 'Git/GitPage', 'Settings/SettingsPanel']) {
      expect(source).toContain(`import('../${page}')`);
      expect(source).not.toMatch(new RegExp(`^import .*'\\.\\./${page}'`, 'm'));
    }
  });
});

describe('preloadRailPages', () => {
  const idle: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => { idle.push(cb); return idle.length; });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); idle.length = 0; });
  const runIdle = async () => { idle.shift()?.(); await vi.advanceTimersByTimeAsync(0); };

  it('waits for the start to be over, then loads one page per idle moment, past one that fails', async () => {
    const loaded: string[] = [];
    preloadRailPages([
      async () => { loaded.push('a'); },
      async () => { loaded.push('b'); throw new Error('no chunk'); },
      async () => { loaded.push('c'); },
    ]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(idle).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loaded).toEqual([]);
    await runIdle();
    expect(loaded).toEqual(['a']);
    await runIdle();
    await runIdle();
    expect(loaded).toEqual(['a', 'b', 'c']);
    expect(idle).toHaveLength(0);
  });

  it('stops when the app unmounts it', async () => {
    const loader = vi.fn(async () => undefined);
    const cancel = preloadRailPages([loader]);
    await vi.advanceTimersByTimeAsync(4_000);
    cancel();
    await runIdle();
    expect(loader).not.toHaveBeenCalled();
  });
});
