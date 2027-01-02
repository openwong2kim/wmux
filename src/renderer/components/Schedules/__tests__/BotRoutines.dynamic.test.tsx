// @vitest-environment jsdom
//
// The bots' own routines on the Schedules page: rows (title, bot, schedule,
// next run or why paused), re-read on a bot event, not drawn when there are
// none. A row selects its routine into the main pane, where the owner runs,
// pauses, resumes or deletes it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotRoutine } from '../../../../shared/botRoutine';
import { ko } from '../../../i18n/locales/ko';
import { useStore } from '../../../stores';
import SchedulesView from '../SchedulesView';
import { routineLine, routineMeta, routineScheduleText, routineStateText, useBotRoutines } from '../BotRoutines';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NOW = new Date(2026, 9, 13, 8, 0).getTime();

function routine(id: string, over: Partial<BotRoutine> = {}): BotRoutine {
  return {
    id, botId: 'bot-0000000a', workspaceId: 'ws-1', title: `Routine ${id}`, prompt: 'p',
    schedule: { kind: 'interval', everyMs: 60 * 60_000 }, state: 'active', createdAt: 1, updatedAt: 1, nextDueAt: NOW + 60 * 60_000, ...over,
  };
}

describe('routine text', () => {
  it('says the schedule and the state in words', () => {
    expect(routineScheduleText({ kind: 'interval', everyMs: 15 * 60_000 })).toBe('Every 15 min');
    expect(routineScheduleText({ kind: 'interval', everyMs: 2 * 60 * 60_000 })).toBe('Every 2 h');
    expect(routineScheduleText({ kind: 'daily', hour: 9, minute: 5 })).toMatch(/09:05$/);
    expect(routineStateText(routine('r-1'), NOW)).toMatch(/09:00/);
    expect(routineStateText(routine('r-2', { state: 'paused', paused: { reason: 'stop', at: 1 } }))).toBe('Paused (stopped)');
    expect(routineStateText(routine('r-3', { state: 'paused', paused: { reason: 'park', at: 1 } }))).toBe('Paused (bot parked)');
    expect([1, 30, 31].map((day) => routineScheduleText({ kind: 'monthly', day, hour: 9, minute: 5 }))).toEqual(['Monthly on day 1, 09:05', 'Monthly on day 30 (or the last day), 09:05', 'Monthly on the last day, 09:05']);
    const nine = new Date(2026, 9, 13, 9, 5).getTime();
    expect(routineScheduleText({ kind: 'once', at: nine }, NOW)).toMatch(/^Once .*09:05/);
    expect(routineStateText(routine('r-4', { schedule: { kind: 'once', at: nine }, nextDueAt: nine }), NOW)).toBe('Active');
    expect(routineStateText(routine('r-5', { schedule: { kind: 'once', at: nine }, state: 'done', done: { reason: 'fired', at: nine } }))).toBe('Done');
    expect(routineStateText(routine('r-6', { schedule: { kind: 'once', at: nine }, state: 'done', done: { reason: 'missed', at: nine } }))).toBe('Missed (not run)');
  });

  it('the line is cut at its end: what needs the owner stands first, and the address of a page last', () => {
    const schedule = { kind: 'page' as const, url: 'https://example.com/notices?category=all', everyMs: 60 * 60_000 };
    const names = { 'bot-0000000a': 'Dev' };
    const watched = (page: object, over: Partial<BotRoutine> = {}) => routine('r-page0001', { schedule, page: { next: 1, ...page } as BotRoutine['page'], ...over });
    const signIn = routineStateText(watched({ trouble: 'sign_in' }));
    expect(routineMeta(watched({ trouble: 'sign_in' }), names)).toBe(`${signIn} · Dev · When the page changes · example.com/notices?category=all`);
    expect(routineMeta(watched({}, { state: 'paused', paused: { reason: 'stop', at: 1 } }), names)).toBe('Paused (stopped) · Dev · When the page changes · example.com/notices?category=all');
    expect(routineMeta(watched({ waiting: true }), names)).toBe('Dev · When the page changes · Something new waits for the bot · example.com/notices?category=all');
    expect(routineLine(watched({ trouble: 'sign_in' }))).toBe(`${signIn} · When the page changes · example.com/notices?category=all`);
    expect(routineMeta(routine('r-7', { state: 'paused', paused: { reason: 'stop', at: 1 } }), names)).toBe('Paused (stopped) · Dev · Every 1 h');
  });

  it('in Korean no particle has to fit a name, an address or the words of a page', () => {
    const open = Object.entries(ko).filter(([key]) => /^(?:schedules\.(?:newPage\.|routines\.page)|room\.notice\.page\.)/.test(key)).filter(([, text]) => /\((?:이|가|은|는|을|를|으|와|과)\)/.test(text));
    expect(open).toEqual([]);
  });
});

describe('Schedules › Bot routines', () => {
  type OwnerResult = { ok: true } | { ok: false; code: string; message: string };
  async function mount(routines: BotRoutine[], owner: (action: string) => OwnerResult = () => ({ ok: true }), kept = { newer: 0, unread: false }) {
    let onEvent: (() => void) | null = null;
    const listRoutines = vi.fn(async () => routines);
    const routineOwner = vi.fn(async (action: string, _botId: string, _routineId: string, _card?: undefined, _app?: string) => owner(action));
    vi.stubGlobal('electronAPI', {
      factory: {
        listRoutines,
        keptRoutines: async () => kept,
        listBots: async () => ({ bots: [{ bot: { id: 'bot-0000000a', name: 'Wmux Issue' } }] }),
        onBotEvent: (cb: () => void) => { onEvent = cb; return () => { onEvent = null; }; },
        routineOwner,
      },
    });
    useStore.setState({ automations: [], automationRuns: [], schedulesSelectedId: null, schedulesRoutineId: null, toasts: [] });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<SchedulesView />));
    return { container, root, listRoutines, routineOwner, fire: () => onEvent?.() };
  }

  it('lists each routine with its bot and state; a bot event re-reads them', async () => {
    const { container, root, listRoutines, fire } = await mount([routine('r-a'), routine('r-b', { state: 'paused', paused: { reason: 'bot', at: 1 } })]);
    const rows = [...container.querySelectorAll('[data-bot-routine]')];
    expect(rows.map((r) => r.getAttribute('data-bot-routine'))).toEqual(['r-a', 'r-b']);
    expect(rows[0].textContent).toContain('Routine r-a');
    expect(rows[0].textContent).toContain('Wmux Issue · Every 1 h');
    expect(rows[1].querySelector('[data-off="true"]')).not.toBeNull();
    expect(rows[1].textContent).toContain('Paused by the bot');
    expect(container.querySelector('[data-routine-detail]')).toBeNull();
    vi.useFakeTimers();
    act(() => fire());
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(listRoutines).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
    container.remove();
  });

  it('draws nothing without routines', async () => {
    const { container, root } = await mount([]);
    expect(container.querySelector('[data-bot-routines]')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  it('says how many routines are from a newer wmux, also when there are no others', async () => {
    const { container, root } = await mount([], undefined, { newer: 1, unread: true });
    expect(container.querySelector('[data-routines-unread]')?.textContent).toBe('Monthly routines could not be read, so none of them runs. Their file is left as it is.');
    expect(container.querySelector('[data-routines-newer]')?.textContent).toBe('1 routine needs a newer wmux. It is kept, and does not run here.');
    act(() => root.unmount());
    container.remove();
  });

  const click = async (el: Element | null) => {
    expect(el).not.toBeNull();
    await act(async () => { (el as HTMLElement).click(); });
  };
  const detail = (c: HTMLElement) => c.querySelector('[data-routine-detail]');

  it('selects a routine into the main pane instead of the schedule', async () => {
    const { container, root } = await mount([routine('r-a', { prompt: 'Check the open PRs' })]);
    useStore.setState({ schedulesSelectedId: 'auto-1' });
    await click(container.querySelector('[data-bot-routine="r-a"] button'));
    expect(useStore.getState().schedulesSelectedId).toBeNull();
    expect(container.querySelector('[data-bot-routine="r-a"] button')?.getAttribute('aria-current')).toBe('true');
    expect(detail(container)?.getAttribute('data-routine-detail')).toBe('r-a');
    expect(container.querySelector('[data-routine-meta]')?.textContent).toContain('Wmux Issue · Every 1 h');
    expect(container.querySelector('[data-routine-prompt]')?.textContent).toBe('Check the open PRs');
    act(() => root.unmount());
    container.remove();
  });

  it('shows the apps a routine reads and how its last run ended, and takes one away', async () => {
    const { container, root, routineOwner } = await mount([routine('r-a', { apps: ['google-calendar', 'gmail'], lastRun: { at: NOW, ended: 'nothing' } })]);
    await click(container.querySelector('[data-bot-routine="r-a"] button'));
    expect(container.querySelector('[data-routine-apps]')?.textContent).toMatch(/Google Calendar.*Gmail/);
    expect(container.querySelector('[data-routine-last-run]')?.textContent).toMatch(/nothing to report$/);
    await click(container.querySelector('[data-routine-drop-app="gmail"]'));
    expect(routineOwner).toHaveBeenCalledWith('drop-app', 'bot-0000000a', 'r-a', undefined, 'gmail');
    act(() => root.unmount());
    container.remove();
  });

  it('runs an active routine now, through the owner command, and reads the list again', async () => {
    const { container, root, routineOwner, listRoutines } = await mount([routine('r-a')]);
    await click(container.querySelector('[data-bot-routine="r-a"] button'));
    expect(container.querySelector('[data-routine-resume]')).toBeNull();
    const reads = listRoutines.mock.calls.length;
    await click(container.querySelector('[data-routine-run]'));
    expect(routineOwner).toHaveBeenCalledWith('run', 'bot-0000000a', 'r-a');
    expect(useStore.getState().toasts.map((x) => x.message)).toContain('Routine started');
    expect(listRoutines.mock.calls.length).toBeGreaterThan(reads);
    await click(container.querySelector('[data-routine-pause]'));
    expect(routineOwner).toHaveBeenLastCalledWith('pause', 'bot-0000000a', 'r-a');
    act(() => root.unmount());
    container.remove();
  });

  it('offers Resume and no Run now on a paused routine, and only Delete on a done one', async () => {
    const { container, root, routineOwner } = await mount([
      routine('r-p', { state: 'paused', paused: { reason: 'owner', at: 1 } }),
      routine('r-d', { schedule: { kind: 'once', at: NOW }, state: 'done', done: { reason: 'fired', at: NOW } }),
    ]);
    await click(container.querySelector('[data-bot-routine="r-p"] button'));
    expect(container.querySelector('[data-routine-run]')).toBeNull();
    expect(container.querySelector('[data-routine-pause]')).toBeNull();
    await click(container.querySelector('[data-routine-resume]'));
    expect(routineOwner).toHaveBeenCalledWith('resume', 'bot-0000000a', 'r-p');
    await click(container.querySelector('[data-bot-routine="r-d"] button'));
    expect(['run', 'pause', 'resume', 'delete'].filter((k) => container.querySelector(`[data-routine-${k}]`))).toEqual(['delete']);
    act(() => root.unmount());
    container.remove();
  });

  it('deletes after the confirm, and the pane goes back to empty', async () => {
    const { container, root, routineOwner } = await mount([routine('r-a')]);
    await click(container.querySelector('[data-bot-routine="r-a"] button'));
    await click(container.querySelector('[data-routine-delete]'));
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Delete this routine?');
    expect(dialog?.textContent).toContain('Only "Routine r-a" is removed. The bot is not changed.');
    expect(routineOwner).not.toHaveBeenCalled();
    await click(document.querySelector('[data-routine-delete-confirm]'));
    expect(routineOwner).toHaveBeenCalledWith('remove', 'bot-0000000a', 'r-a');
    expect(useStore.getState().schedulesRoutineId).toBeNull();
    expect(detail(container)).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  it('shows a refusal as an error toast with the reason and keeps the routine selected', async () => {
    const { container, root } = await mount([routine('r-a')], () => ({ ok: false, code: 'already_running', message: 'this routine is already queued or running' }));
    await click(container.querySelector('[data-bot-routine="r-a"] button'));
    await click(container.querySelector('[data-routine-run]'));
    const toast = useStore.getState().toasts.at(-1);
    expect(toast?.level).toBe('error');
    expect(toast?.message).toBe('The routine was not changed: this routine is already queued or running');
    await click(container.querySelector('[data-routine-delete]'));
    await click(document.querySelector('[data-routine-delete-confirm]'));
    expect(useStore.getState().schedulesRoutineId).toBe('r-a');
    act(() => root.unmount());
    container.remove();
  });
});

describe('Schedules › Bot routines, out of order', () => {
  it('routines that could not be read are not an empty list, until a read works', async () => {
    let onEvent: (() => void) | null = null;
    const listRoutines = vi.fn(async (): Promise<BotRoutine[]> => []).mockRejectedValueOnce(new Error('no'));
    vi.stubGlobal('electronAPI', {
      factory: { listRoutines, listBots: async () => ({ bots: [] }), onBotEvent: (cb: () => void) => { onEvent = cb; return () => undefined; } },
    });
    const seen: Array<ReturnType<typeof useBotRoutines>> = [];
    function Probe() { seen.push(useBotRoutines()); return null; }
    const root = createRoot(document.createElement('div'));
    vi.useFakeTimers();
    await act(async () => root.render(<Probe />));
    expect(seen[0]).toBeNull();
    expect(seen.at(-1)).toEqual({ routines: [], names: {}, failed: true });
    await act(async () => { onEvent?.(); await vi.advanceTimersByTimeAsync(300); });
    expect(seen.at(-1)).toEqual({ routines: [], names: {} });
    act(() => root.unmount());
  });

  it('applies only the newest read when reads overlap', async () => {
    const active = routine('r-a');
    const paused = routine('r-a', { state: 'paused', paused: { reason: 'owner', at: 1 } });
    const pending: Array<(v: BotRoutine[]) => void> = [];
    let onEvent: (() => void) | null = null;
    vi.stubGlobal('electronAPI', {
      factory: {
        listRoutines: () => new Promise<BotRoutine[]>((resolve) => { pending.push(resolve); }),
        listBots: async () => ({ bots: [] }),
        onBotEvent: (cb: () => void) => { onEvent = cb; return () => undefined; },
        routineOwner: async () => ({ ok: true }),
      },
    });
    useStore.setState({ automations: [], automationRuns: [], schedulesSelectedId: null, schedulesRoutineId: 'r-a', toasts: [] });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<SchedulesView />));
    await act(async () => { pending[0]([active]); });
    vi.useFakeTimers();
    act(() => (onEvent as unknown as () => void)());
    await act(async () => { vi.advanceTimersByTime(300); });
    vi.useRealTimers();
    expect(pending).toHaveLength(2);
    // The owner pauses; its read starts after the bot event's read.
    await act(async () => { (container.querySelector('[data-routine-pause]') as HTMLElement).click(); });
    expect(pending).toHaveLength(3);
    await act(async () => { pending[2]([paused]); });
    await act(async () => { pending[1]([active]); });
    expect(container.querySelector('[data-routine-resume]')).not.toBeNull();
    expect(container.querySelector('[data-routine-pause]')).toBeNull();
    act(() => root.unmount());
    container.remove();
  });

  it('a delete that finishes after another routine was picked leaves that one selected', async () => {
    let finish: ((v: { ok: true }) => void) | null = null;
    vi.stubGlobal('electronAPI', {
      factory: {
        listRoutines: async () => [routine('r-a'), routine('r-b')],
        listBots: async () => ({ bots: [] }),
        routineOwner: () => new Promise((resolve) => { finish = resolve; }),
      },
    });
    useStore.setState({ automations: [], automationRuns: [], schedulesSelectedId: null, schedulesRoutineId: 'r-a', toasts: [] });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<SchedulesView />));
    await act(async () => { (container.querySelector('[data-routine-delete]') as HTMLElement).click(); });
    await act(async () => { (document.querySelector('[data-routine-delete-confirm]') as HTMLElement).click(); });
    await act(async () => { (container.querySelector('[data-bot-routine="r-b"] button') as HTMLElement).click(); });
    await act(async () => { (finish as unknown as (v: { ok: true }) => void)({ ok: true }); });
    expect(useStore.getState().schedulesRoutineId).toBe('r-b');
    expect(container.querySelector('[data-routine-detail]')?.getAttribute('data-routine-detail')).toBe('r-b');
    act(() => root.unmount());
    container.remove();
  });
});

describe('opening a routine from a bot profile', () => {
  it('goes to Schedules with the routine selected, after the Bots page lets it leave', () => {
    let pending: (() => void) | null = null;
    useStore.setState({ appRoute: 'bots', schedulesSelectedId: 'auto-1', schedulesRoutineId: null, botsLeaveGuard: (go) => { pending = go; return true; } });
    useStore.getState().openRoutineInSchedules('r-a');
    expect(useStore.getState().appRoute).toBe('bots');
    expect(useStore.getState().schedulesRoutineId).toBeNull();
    useStore.setState({ botsLeaveGuard: null });
    (pending as unknown as () => void)();
    expect(useStore.getState().appRoute).toBe('schedules');
    expect(useStore.getState().schedulesRoutineId).toBe('r-a');
    expect(useStore.getState().schedulesSelectedId).toBeNull();
  });
});
