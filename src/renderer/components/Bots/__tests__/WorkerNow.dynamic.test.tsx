// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerPanelNow, WorkerRowNow, stepClock } from '../WorkerNow';
import { useStore } from '../../../stores';
import type { WorkerSteps, WorkerStepsReply } from '../../../../shared/workerNow';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join('|')})` : key);
const ws = { id: 't1', name: 'w', rootPane: { type: 'leaf', id: 'p', surfaces: [{ id: 's', ptyId: 'pty-1', surfaceType: 'terminal' }], activeSurfaceId: 's' }, activePaneId: 'p' };
const STEPS: WorkerSteps = { count: 7, startedAt: 1_000, lastAt: 119_000, recent: [{ verb: 'read', target: 'a.ts' }, { verb: 'read', target: 'b.ts' }, { verb: 'ran', target: 'npm' }] };

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); vi.unstubAllGlobals(); });

async function mount(node: React.ReactNode, steps: WorkerStepsReply, activity?: string, ago = 0) {
  const ask = vi.fn(async (): Promise<WorkerStepsReply> => steps);
  (window as unknown as { electronAPI: unknown }).electronAPI = { chat: { steps: ask } };
  act(() => useStore.setState({ workspaces: [ws], surfaceActivity: activity ? { 'pty-1': activity } : {}, surfaceActivityAt: { 'pty-1': 1_000_000 - ago }, agentClockMs: 1_000_000 } as never));
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(node));
  cleanups.push(() => { act(() => root.unmount()); el.remove(); });
  return { el, ask };
}

describe('what a worker does now', () => {
  it('says it on the row with the count, a command without its arguments', async () => {
    const { el, ask } = await mount(<WorkerRowNow workspaceId="t1" targets t={t} />, STEPS, '$ npm test --token abc');
    expect(ask).toHaveBeenCalledWith('pty-1');
    expect(el.textContent).toBe('fleet.nowing.ran(npm test) · botsPage.steps.many(7|1:58)');
  });

  it('lists the steps in the panel, the same kind in a row on one line, the running one marked, the older behind Show more', async () => {
    const { el } = await mount(<WorkerPanelNow workspaceId="t1" running targets t={t} />, STEPS, '→ c.ts');
    expect(el.querySelector('[data-bots-worker-now]')?.textContent).toContain('botsPage.steps.now · botsPage.steps.many(7|1:58)');
    const said = (root: Element) => [...root.querySelectorAll('li')].map((li) => li.textContent);
    expect(said(el)).toEqual(['botsPage.did.read (2)', 'fleet.now.ran(npm)']);
    expect(el.querySelector('[aria-current]')).toBeNull();
    expect(el.querySelector('[data-bots-worker-steps-toggle]')).toBeNull();
    const verbs = ['read', 'ran', 'read', 'ran', 'read'] as const;
    const long = await mount(<WorkerPanelNow workspaceId="t1" running targets t={t} />, { ...STEPS, recent: verbs.map((verb, n) => ({ verb, target: `s${n}` })) }, '→ c.ts');
    expect(said(long.el)).toHaveLength(4);
    // What it does now is the newest line: that one still runs.
    expect(long.el.querySelector('[aria-current="step"]')?.textContent).toBe('fleet.now.read(s4)');
    const toggle = long.el.querySelector<HTMLButtonElement>('[data-bots-worker-steps-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(said(long.el)).toHaveLength(5);
  });

  it('names nothing for a task that is signed in or not known', async () => {
    const { el } = await mount(<WorkerPanelNow workspaceId="t1" running targets={false} t={t} />, STEPS, '→ c.ts');
    expect(el.textContent).toContain('botsPage.now.read');
    expect(el.innerHTML).not.toMatch(/npm|[abc]\.ts/);
  });

  it('shows no old line once it stopped, and nothing when there is nothing to say', async () => {
    const stopped = await mount(<WorkerPanelNow workspaceId="t1" running={false} targets t={t} />, STEPS, '→ c.ts');
    expect(stopped.el.textContent).not.toContain('nowing');
    expect((await mount(<WorkerPanelNow workspaceId="t1" running targets t={t} />, null)).el.innerHTML).toBe('');
  });

  it('drops a line not heard of again: an agent that died sends no end', async () => {
    const { el } = await mount(<WorkerRowNow workspaceId="t1" targets t={t} />, STEPS, '$ npm test', 121_000);
    expect(el.textContent).toBe('botsPage.steps.many(7|1:58)');
  });

  it('reads a stopped worker again when the window shows, and while a long transcript is read', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { el, ask } = await mount(<WorkerPanelNow workspaceId="t1" running={false} targets t={t} />, STEPS);
    expect(ask).not.toHaveBeenCalled();
    hidden.mockRestore();
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(el.textContent).toContain('botsPage.steps.many(7|1:58)');

    vi.useFakeTimers();
    try {
      const long = await mount(<WorkerPanelNow workspaceId="t1" running={false} targets t={t} />, 'reading');
      expect(long.el.innerHTML).toBe('');
      long.ask.mockResolvedValue(STEPS);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
      expect(long.el.textContent).toContain('botsPage.steps.many(7|1:58)');
      const asked = long.ask.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
      expect(long.ask.mock.calls.length).toBeLessThanOrEqual(asked + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes the time as a clock', () => {
    expect([0, 9_400, 118_000, 3_723_000].map(stepClock)).toEqual(['0:00', '0:09', '1:58', '1:02:03']);
  });

  it('is not used where a bot\'s conversation, its cards or the ledger are written', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__'));
    const using = files.filter((f) => /workerNow'|workerSteps'/.test(readFileSync(join('src', f), 'utf8'))).map((f) => f.replaceAll('\\', '/')).sort();
    expect(using).toEqual(['daemon/index.ts', 'daemon/transcript/workerSteps.ts', 'daemon/web/WebTerminalServer.ts', 'renderer/components/Bots/WorkerNow.tsx', 'shared/transcript/turnEvents.ts']);
  });
});
