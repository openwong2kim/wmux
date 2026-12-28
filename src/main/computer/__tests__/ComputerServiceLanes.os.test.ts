// Input lanes in ComputerService (inputLanes.ts): agents on different apps
// run at once, one app's actions run in order, real input stays one agent at a
// time, and a helper without `input.deferForeground` keeps the old single lock.
// Each lane rule runs for a Windows and a macOS helper; which actions take the
// lease up front follows the helper's OS (foregroundCertain).

import { readFileSync } from 'node:fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComputerError, formatComputerError } from '../../../shared/computer/errors';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';
import { HelperProcess } from '../HelperProcess';
import { OWNER_IDLE_MS } from '../windowOwners';
import { COMPUTER_PROTOCOL_VERSION, SNAPSHOT_TTL_MS, type ActionResult, type AppInfo, type AppState, type HelperHello, type HelperMethod, type WindowInfo } from '../../../shared/computer/protocol';
import {
  ABORT_COOLDOWN_MS,
  CONTROL_RATE_PER_MINUTE,
  ComputerService,
  INPUT_LOCK_IDLE_MS,
  type ComputerAgent,
  type ComputerServiceDeps,
  type ControlParams,
  type HelperLike,
} from '../ComputerService';

const notepad: AppInfo = { id: 'c:\\windows\\notepad.exe', name: 'Notepad', pid: 10, path: 'C:\\Windows\\notepad.exe' };
const paint: AppInfo = { id: 'c:\\windows\\mspaint.exe', name: 'Paint', pid: 12, path: 'C:\\Windows\\mspaint.exe' };
const win = (app: AppInfo, id: unknown = `w-${app.pid}`): WindowInfo => ({
  id: String(id),
  appId: app.id,
  pid: app.pid,
  title: `${app.name} window`,
  bounds: { x: 0, y: 0, width: 1600, height: 900 },
});
const APPS: Record<string, AppInfo> = { Notepad: notepad, Paint: paint };

const AGENT_A: ComputerAgent = { key: 'agent-a', label: 'agent A' };
const AGENT_B: ComputerAgent = { key: 'agent-b', label: 'agent B' };
/** Another window of the same app: two agents never share one (windowOwners.ts). */
const SECOND = 'w-second';

const CONTROL = new Set(['click', 'setValue', 'type', 'pressKey', 'hotkey', 'scroll']);

interface PendingCall {
  method: HelperMethod;
  params: Record<string, unknown>;
  resolve: (r: ActionResult) => void;
  reject: (e: unknown) => void;
}

/**
 * A helper whose input calls stay pending until the test answers them, so
 * the test sees which calls reach it while others are still running.
 * `defer`: what the hello says about `input.deferForeground`; undefined
 * leaves the method out (a helper that predates it). `os`: the hello's OS.
 */
function controllableHelper(defer: boolean | undefined, os: HelperHello['os']) {
  let seq = 0;
  const pending: PendingCall[] = [];
  const controlCalls: Array<{ method: HelperMethod; params: Record<string, unknown> }> = [];
  const hello: HelperHello = {
    type: 'hello',
    protocolVersion: COMPUTER_PROTOCOL_VERSION,
    os,
    helperVersion: 'test',
    capabilities: {
      actions: [],
      modes: ['ax'],
      permissions: { accessibility: true, screenRecording: true },
      input: { backgroundPointer: true, focusWithoutRaise: true, keyAuth: true, ...(defer !== undefined && { deferForeground: defer }) },
    },
  };
  const helper: HelperLike = {
    hello,
    request: (async (method: HelperMethod, params: Record<string, unknown>) => {
      const found = APPS[params.app as string] ?? Object.values(APPS).find((a) => a.id === params.app || `pid:${a.pid}` === params.app);
      const app = (): AppInfo => {
        if (!found) throw new ComputerError('app_not_found', 'no such app');
        return found;
      };
      switch (method) {
        case 'resolveTarget':
          return { app: app(), window: win(app(), params.window) };
        case 'getAppState': {
          const state: AppState = {
            snapshotId: `s${++seq}`,
            app: app(),
            window: win(app(), params.window),
            tree: '0 window',
            screenshotStatus: { status: 'skipped' },
          };
          return state;
        }
        case 'capabilities':
          return { actions: [], modes: ['ax'], permissions: { accessibility: true, screenRecording: true } };
        default:
          if (!CONTROL.has(method)) return {};
          controlCalls.push({ method, params });
          return new Promise<ActionResult>((resolve, reject) => pending.push({ method, params, resolve, reject }));
      }
    }) as HelperLike['request'],
    abort: vi.fn(() => {
      for (const p of pending.splice(0)) p.reject(new ComputerError('aborted', 'stopped by the user'));
    }),
    dispose: vi.fn(),
    ...(defer !== undefined && { defersForeground: async () => defer }),
  };
  const done = (call: PendingCall, delivery: 'background' | 'foreground' = 'background') =>
    call.resolve({ method: 'synthetic', verification: 'unverified', delivery });
  const needsForeground = (call: PendingCall, disposition: 'not_delivered' | 'delivered_unverified' = 'not_delivered') =>
    call.reject(new ComputerError('needs_foreground', 'needs real input', disposition));
  return { helper, pending, controlCalls, done, needsForeground };
}

function makeService(defer: boolean | undefined, os: HelperHello['os'] = 'win32', front: Pick<ComputerServiceDeps, 'bringToFront'> = {}) {
  let now = 1_000_000;
  const stopKey = { held: true };
  const h = controllableHelper(defer, os);
  const service = new ComputerService({
    isEnabled: () => true,
    askPerApp: () => false,
    createHelper: () => h.helper,
    requestConsent: async () => 'approved',
    stopKey: { arm: () => stopKey.held, release: vi.fn() },
    blockContext: () => ({ selfPids: new Set([1]) }),
    now: () => now,
    platform: os,
    ...front,
  });
  return { service, ...h, stopKey, advance: (ms: number) => { now += ms; } };
}

/** The oldest input call still waiting at the helper. */
function oldest(pending: PendingCall[]): PendingCall {
  const call = pending.shift();
  if (!call) throw new Error('no input call is waiting at the helper');
  return call;
}

/** Runs every queued promise reaction (setImmediate is not faked). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Whether a promise settled, and how. */
function track<T>(p: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  p.then(
    (value) => { state.settled = true; state.value = value; },
    (error: unknown) => { state.settled = true; state.error = error; },
  );
  return state;
}

/**
 * A deadline on fake timers: rejects if `p` has not settled by then. Time
 * moves in steps, with every pending reaction run between them, so a promise
 * that can settle does so before the deadline fires.
 */
async function withinDeadline<T>(p: Promise<T>, ms = 5_000): Promise<T> {
  const state = track(p);
  const deadline = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms (deadlock?)`)), ms));
  const raced = Promise.race([p, deadline]);
  raced.catch(() => undefined);
  for (let elapsed = 0; elapsed < ms && !state.settled; elapsed += 100) {
    await settle();
    if (!state.settled) await vi.advanceTimersByTimeAsync(100);
  }
  return raced;
}

/**
 * Per helper OS, an action foregroundCertain sends with `allow` (the lease up
 * front): a chord on Windows, a right click on macOS (where a chord goes with
 * `refuse` and the helper decides). `realClick` is such a click: the middle
 * button on Windows (where a right click goes with `refuse`: the helper posts
 * it to a Chromium window), a right click on macOS.
 */
const HELPER_OSES: Array<{ os: HelperHello['os']; fg: (snapshotId: string) => ControlParams; realClick: (snapshotId: string) => ControlParams & { button: 'middle' | 'right' } }> = [
  { os: 'win32', fg: (snapshotId) => ({ action: 'hotkey', snapshotId, keys: ['alt', 's'] }), realClick: (snapshotId) => ({ action: 'click', snapshotId, index: 0, button: 'middle' }) },
  { os: 'darwin', fg: (snapshotId) => ({ action: 'click', snapshotId, index: 0, button: 'right' }), realClick: (snapshotId) => ({ action: 'click', snapshotId, index: 0, button: 'right' }) },
];

describe.each(HELPER_OSES)('ComputerService input lanes ($os helper)', ({ os, fg, realClick }) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs two agents on different apps at once: neither is busy, the second does not wait for the first', async () => {
    const { service, pending, controlCalls, done } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const first = track(service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }));
    await settle();
    const second = track(service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }));
    await settle();
    // Both are at the helper while the first is still running.
    expect(controlCalls.map((c) => (c.params.target as { pid: number }).pid)).toEqual([10, 12]);
    expect(controlCalls.every((c) => c.params.foreground === 'refuse')).toBe(true);
    expect(first.settled).toBe(false);
    for (const call of pending.splice(0)) done(call);
    await settle();
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect((second.value as ActionResult).disposition).toBe('delivered_unverified');
  });

  it('runs two agents on one app in arrival order', async () => {
    const { service, pending, controlCalls, done } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const first = track(service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }));
    const second = track(service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }));
    await settle();
    expect(controlCalls.map((c) => c.params.key)).toEqual(['a']);
    done(oldest(pending));
    await settle();
    expect(first.settled).toBe(true);
    expect(controlCalls.map((c) => c.params.key)).toEqual(['a', 'b']);
    done(oldest(pending));
    await settle();
    expect(second.error).toBeUndefined();
  });

  it('after A drives in the foreground, B may still post in the background but gets input_busy for real input', async () => {
    const { service, pending, controlCalls, done, advance } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    // A foreground-certain action: A takes the lease up front.
    const chord = service.control(AGENT_A, fg(a.snapshotId));
    await settle();
    expect(controlCalls[0].params.foreground).toBe('allow');
    done(oldest(pending), 'foreground');
    await chord;
    advance(INPUT_LOCK_IDLE_MS - 1);

    const background = service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' });
    await settle();
    done(oldest(pending));
    expect((await background).disposition).toBe('delivered_unverified');

    const before = controlCalls.length;
    const busy = await service.control(AGENT_B, realClick(b.snapshotId)).catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(ComputerError);
    expect((busy as ComputerError).code).toBe('input_busy');
    expect((busy as ComputerError).disposition).toBe('not_delivered');
    expect(controlCalls.length).toBe(before);
  });

  it('upgrades a needs_foreground answer once, in allow mode, and keeps the app\'s next action behind it', async () => {
    const { service, pending, controlCalls, done, needsForeground } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const upgraded = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' });
    const later = track(service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }));
    await settle();
    needsForeground(oldest(pending));
    await settle();
    // The re-send is A's, in allow mode; B is still queued behind it.
    expect(controlCalls.map((c) => [c.params.key, c.params.foreground])).toEqual([['a', 'refuse'], ['a', 'allow']]);
    done(oldest(pending), 'foreground');
    const result = await withinDeadline(upgraded);
    expect(result.delivery).toBe('foreground');
    await settle();
    expect(controlCalls.map((c) => c.params.key)).toEqual(['a', 'a', 'b']);
    done(oldest(pending));
    await settle();
    expect(later.settled).toBe(true);
    expect(later.error).toBeUndefined();
    expect(service.inputHolder()).toBe('agent A');
  });

  it('ends an upgrade input_busy, not_delivered, while another agent holds real input', async () => {
    const { service, pending, controlCalls, done, needsForeground } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const chord = service.control(AGENT_A, fg(a.snapshotId));
    await settle();
    done(oldest(pending), 'foreground');
    await chord;

    const blocked = service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e);
    await settle();
    needsForeground(oldest(pending));
    const err = await withinDeadline(blocked);
    expect((err as ComputerError).code).toBe('input_busy');
    expect((err as ComputerError).disposition).toBe('not_delivered');
    // Sent once (refuse), never re-sent.
    expect(controlCalls.filter((c) => c.params.key === 'b').map((c) => c.params.foreground)).toEqual(['refuse']);
    // And the app's slot was given back.
    const again = service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'c' });
    await settle();
    done(oldest(pending));
    expect((await again).disposition).toBe('delivered_unverified');
  });

  it('never shows needs_foreground to an agent and re-sends it only once', async () => {
    const { service, pending, controlCalls, needsForeground } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const result = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
    await settle();
    needsForeground(oldest(pending));
    await settle();
    needsForeground(oldest(pending));
    const err = (await withinDeadline(result)) as ComputerError;
    expect(err.code).not.toBe('needs_foreground');
    expect(err.code).toBe('internal');
    expect(err.disposition).toBe('not_delivered');
    expect(controlCalls.map((c) => c.params.foreground)).toEqual(['refuse', 'allow']);
  });

  it('ends every queued action aborted, not_delivered, on a stop, without reaching the helper', async () => {
    const { service, controlCalls } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const running = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
    const queued = [
      service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e),
      service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'c' }).catch((e: unknown) => e),
    ];
    await settle();
    expect(controlCalls).toHaveLength(1);
    service.abort();
    for (const q of queued) {
      const err = (await withinDeadline(q)) as ComputerError;
      expect(err.code).toBe('aborted');
      expect(err.disposition).toBe('not_delivered');
    }
    expect(((await running) as ComputerError).code).toBe('aborted');
    expect(controlCalls).toHaveLength(1);
  });

  it('gives a helper without deferForeground the single lock of before, for every input', async () => {
    const { service, pending, controlCalls, done } = makeService(undefined, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const first = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' });
    await settle();
    expect(controlCalls[0].params).not.toHaveProperty('foreground');
    const busy = await service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e);
    expect((busy as ComputerError).code).toBe('input_busy');
    expect((busy as ComputerError).disposition).toBe('not_delivered');
    expect(controlCalls).toHaveLength(1);
    done(oldest(pending));
    await first;
  });

  it('treats a helper whose hello says deferForeground: false like one without it', async () => {
    const { service, pending, controlCalls, done } = makeService(false, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const first = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' });
    await settle();
    expect(controlCalls[0].params).not.toHaveProperty('foreground');
    expect((await service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e) as ComputerError).code).toBe('input_busy');
    done(oldest(pending));
    await first;
  });

  it('runs a foreground action on an app behind that app\'s queued background action, slot then lease', async () => {
    const { service, pending, controlCalls, done } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    // B's background action holds Notepad's slot (the helper holds it)...
    const background = track(service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }));
    await settle();
    // ...so A's foreground action on the same app waits for it, then runs in allow mode.
    const foreground = service.control(AGENT_A, fg(a.snapshotId));
    await settle();
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['pressKey', 'refuse']]);
    done(oldest(pending));
    await settle();
    expect(background.settled).toBe(true);
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['pressKey', 'refuse'], [fg('').action, 'allow']]);
    done(oldest(pending), 'foreground');
    const result = await withinDeadline(foreground);
    expect(result.delivery).toBe('foreground');
    expect(service.inputHolder()).toBe('agent A');
  });

  it('re-sends needs_foreground only when the helper says nothing was sent', async () => {
    const { service, pending, controlCalls, needsForeground } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const result = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
    await settle();
    needsForeground(oldest(pending), 'delivered_unverified');
    const err = (await withinDeadline(result)) as ComputerError;
    expect(err.code).not.toBe('needs_foreground');
    expect(err.disposition).toBe('delivered_unverified');
    expect(controlCalls.map((c) => c.params.foreground)).toEqual(['refuse']);
    // Nor did it take the lease.
    expect(service.inputHolder()).toBeNull();
  });

  it('checks the snapshot before taking the lease on an upgrade, so a failed check leaves no lease', async () => {
    const { service, pending, controlCalls, done, needsForeground, advance } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const result = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
    await settle();
    // The snapshot expires while the helper works on the background attempt.
    advance(SNAPSHOT_TTL_MS + 1);
    needsForeground(oldest(pending));
    const err = (await withinDeadline(result)) as ComputerError;
    expect(err.code).toBe('snapshot_unknown');
    expect(err.disposition).toBe('not_delivered');
    expect(service.inputHolder()).toBeNull();
    // B's foreground action right after is not busy.
    const fresh = await service.getAppState(AGENT_B, { app: 'Paint' });
    const chord = service.control(AGENT_B, fg(fresh.snapshotId));
    await settle();
    expect(controlCalls.at(-1)?.method).toBe(fg('').action);
    done(oldest(pending), 'foreground');
    expect((await chord).delivery).toBe('foreground');
  });

  it('charges no rate budget for actions that ended while queued', async () => {
    const { service, pending, controlCalls, done, advance } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const p = await service.getAppState(AGENT_B, { app: 'Paint' });
    const running = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
    const queued = Array.from({ length: CONTROL_RATE_PER_MINUTE }, () =>
      service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e));
    await settle();
    service.abort();
    for (const q of queued) expect(((await q) as ComputerError).code).toBe('aborted');
    await running;
    advance(ABORT_COOLDOWN_MS + 1);
    // B has used none of its budget: its next action goes to the helper.
    const next = service.control(AGENT_B, { action: 'pressKey', snapshotId: p.snapshotId, key: 'c' });
    await settle();
    expect(controlCalls.at(-1)?.params.key).toBe('c');
    done(oldest(pending));
    expect((await next).disposition).toBe('delivered_unverified');
  });

  it('refuses stop_key_unavailable, not_delivered, when the stop key was lost while the action waited', async () => {
    const { service, pending, controlCalls, done, stopKey } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const first = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' });
    const waiting = service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' }).catch((e: unknown) => e);
    await settle();
    stopKey.held = false;
    done(oldest(pending));
    await first;
    const err = (await withinDeadline(waiting)) as ComputerError;
    expect(err.code).toBe('stop_key_unavailable');
    expect(err.disposition).toBe('not_delivered');
    expect(controlCalls.map((c) => c.params.key)).toEqual(['a']);
  });

  it('sends a hotkey without modifiers in refuse mode, like the helper\'s own table', async () => {
    const { service, pending, controlCalls, done } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const plain = service.control(AGENT_A, { action: 'hotkey', snapshotId: a.snapshotId, keys: ['Enter'] });
    await settle();
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['hotkey', 'refuse']]);
    done(oldest(pending));
    await plain;
  });

  it('keeps the lease busy while its real input waits at the helper, and starts the idle time when it settles', async () => {
    const { service, pending, controlCalls, done, advance } = makeService(true, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const d = await service.getAppState(AGENT_B, { app: 'Paint' });
    // A's chord sits at the helper (behind other agents' requests) for 20 s.
    const chord = service.control(AGENT_A, fg(a.snapshotId));
    await settle();
    advance(16_000);
    const early = await service.control(AGENT_B, realClick(d.snapshotId)).catch((e: unknown) => e);
    expect((early as ComputerError).code).toBe('input_busy');
    expect((early as ComputerError).disposition).toBe('not_delivered');
    advance(4_000);
    done(oldest(pending), 'foreground');
    await withinDeadline(chord);
    advance(INPUT_LOCK_IDLE_MS);
    const fresh = await service.getAppState(AGENT_B, { app: 'Paint' });
    expect((await service.control(AGENT_B, realClick(fresh.snapshotId)).catch((e: unknown) => e) as ComputerError).code).toBe('input_busy');
    advance(1);
    const late = service.control(AGENT_B, realClick(fresh.snapshotId));
    await settle();
    expect(controlCalls.at(-1)?.params.button).toBe(realClick('').button);
    done(oldest(pending), 'foreground');
    expect((await withinDeadline(late)).delivery).toBe('foreground');
  });

  it('a real-input request that outlives a stop does not release the same agent\'s next lease', async () => {
    const h = makeService(true, os);
    const { service, pending, controlCalls, done, advance } = h;
    // The request is not at the helper yet (it waits for a replacement
    // helper), so the stop cannot kill it: it settles after the stop.
    h.helper.abort = vi.fn();
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const old = service.control(AGENT_A, fg(a.snapshotId)).catch((e: unknown) => e);
    await settle();
    const oldCall = oldest(pending);
    service.abort();
    advance(ABORT_COOLDOWN_MS + 1);

    const p = await service.getAppState(AGENT_A, { app: 'Paint' });
    const next = service.control(AGENT_A, fg(p.snapshotId));
    await settle();
    const nextCall = oldest(pending);
    done(oldCall, 'foreground');
    await withinDeadline(old);

    // A's new real input is still on its way: B must not get the lease.
    advance(INPUT_LOCK_IDLE_MS + 1);
    const b = await service.getAppState(AGENT_B, { app: 'Notepad', window: SECOND });
    const before = controlCalls.length;
    const busy = service.control(AGENT_B, realClick(b.snapshotId)).catch((e: unknown) => e);
    await settle();
    expect(controlCalls.length).toBe(before);
    expect(((await withinDeadline(busy)) as ComputerError).code).toBe('input_busy');
    done(nextCall, 'foreground');
    await withinDeadline(next);
  });

  it.each([
    ['a foreground-certain action', true, 'not_delivered', 'not_delivered'],
    ['a foreground-certain action', true, 'delivered_unverified', 'delivered_unverified'],
    ['a helper without deferForeground', undefined, 'not_delivered', 'not_delivered'],
    ['a helper without deferForeground', undefined, 'delivered_unverified', 'delivered_unverified'],
  ] as const)('never surfaces needs_foreground from an allowed send (%s, %s)', async (_what, defer, helperSays, expected) => {
    const { service, pending, controlCalls, needsForeground } = makeService(defer, os);
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const result = service.control(AGENT_A, fg(a.snapshotId)).catch((e: unknown) => e);
    await settle();
    needsForeground(oldest(pending), helperSays);
    const err = (await withinDeadline(result)) as ComputerError;
    expect(err.code).toBe('internal');
    expect(err.disposition).toBe(expected);
    expect(controlCalls).toHaveLength(1);
    // Not stuck busy: its idle time started when the send settled, or it is
    // free at once when nothing was sent.
    expect(service.inputHolder()).toBe(expected === 'not_delivered' ? null : 'agent A');
  });
});

describe.each(HELPER_OSES)('one window, one agent ($os helper)', ({ os, fg }) => {
  const press = (snapshotId: string): ControlParams => ({ action: 'pressKey', snapshotId, key: 'a' });
  const C: ComputerAgent = { key: 'agent-c', label: 'agent C', ptyId: 'pty-c' };
  type Made = ReturnType<typeof makeService>;
  const see = (m: Made, agent: ComputerAgent) => m.service.getAppState(agent, { app: 'Notepad' });
  /** One action of `agent` that the helper answers. */
  async function act(m: Made, agent: ComputerAgent, snapshotId: string) {
    const call = m.service.control(agent, press(snapshotId));
    call.catch(() => undefined);
    await settle();
    if (m.pending.length > 0) m.done(oldest(m.pending));
    return call;
  }

  it('refuses a second agent, tells it who works there and what to do, and lets it look', async () => {
    const m = makeService(true, os);
    const a = await see(m, AGENT_A);
    const b = await see(m, AGENT_B);
    expect(b.usedBy).toBeUndefined();
    await act(m, AGENT_A, a.snapshotId);
    const err = await act(m, AGENT_B, b.snapshotId).catch((e: unknown) => e as ComputerError) as ComputerError;
    expect(err).toMatchObject({ code: 'window_in_use', disposition: 'not_delivered' });
    const told = formatComputerError(err.toPayload());
    expect(told).toContain('agent A is working in this window of Notepad');
    expect(told).toContain('open a second one from your terminal');
    expect(m.controlCalls).toHaveLength(1);
    expect((await see(m, AGENT_B)).usedBy).toBe('agent A');
    expect((await see(m, AGENT_A)).usedBy).toBeUndefined();
  });

  it('decides again once an action has waited for the app: the first to act wins', async () => {
    const m = makeService(true, os);
    const a = await see(m, AGENT_A);
    const b = await see(m, AGENT_B);
    const first = m.service.control(AGENT_A, press(a.snapshotId));
    const second = track(m.service.control(AGENT_B, press(b.snapshotId)));
    await settle();
    m.done(oldest(m.pending));
    await first;
    await settle();
    expect(second.error).toMatchObject({ code: 'window_in_use', disposition: 'not_delivered' });
    expect(m.controlCalls).toHaveLength(1);
  });

  it('an action still waiting when its pane ends sends nothing and takes nothing', async () => {
    const m = makeService(true, os);
    const other = await m.service.getAppState(AGENT_A, { app: 'Notepad', window: SECOND });
    const c = await see(m, C);
    const first = m.service.control(AGENT_A, press(other.snapshotId)); // holds the app's slot
    const waiting = track(m.service.control(C, press(c.snapshotId)));
    await settle();
    m.service.endPane('pty-c');
    m.done(oldest(m.pending));
    await first;
    await settle();
    expect(waiting.error).toMatchObject({ code: 'aborted', disposition: 'not_delivered' });
    expect(m.controlCalls).toHaveLength(1);
    await expect(act(m, AGENT_B, (await see(m, AGENT_B)).snapshotId)).resolves.toBeTruthy();
  });

  it('takes nothing with an action that sent nothing', async () => {
    const m = makeService(true, os, { bringToFront: () => 'never' });
    const a = await see(m, AGENT_A);
    const b = await see(m, AGENT_B);
    await expect(m.service.control(AGENT_A, fg(a.snapshotId))).rejects.toMatchObject({ code: 'front_not_allowed' });
    await expect(act(m, AGENT_B, b.snapshotId)).resolves.toBeTruthy();
  });

  it.each([
    ['its pane ends', (m: Made) => m.service.endPane('pty-c'), 0],
    ['the stop key', (m: Made) => m.service.abort(), ABORT_COOLDOWN_MS + 1],
    ['ten idle minutes', () => undefined, OWNER_IDLE_MS + 1],
  ] as const)('frees the window on %s', async (_what, end, wait) => {
    const m = makeService(true, os);
    await act(m, C, (await see(m, C)).snapshotId);
    await expect(act(m, AGENT_B, (await see(m, AGENT_B)).snapshotId)).rejects.toMatchObject({ code: 'window_in_use' });
    end(m);
    m.advance(wait);
    await expect(act(m, AGENT_B, (await see(m, AGENT_B)).snapshotId)).resolves.toBeTruthy();
  });

  it('refuses the window the person has in front until the agent says it means that one', async () => {
    const m = makeService(true, os);
    const request = m.helper.request;
    m.helper.request = (async (method: HelperMethod, params: never) => {
      const result = await request(method, params) as { app: AppInfo; window: WindowInfo };
      return method === 'getAppState' ? { ...result, app: { ...result.app, frontmost: true }, window: { ...result.window, focused: true } } : result;
    }) as HelperLike['request'];
    const a = await see(m, AGENT_A);
    const err = await act(m, AGENT_A, a.snapshotId).catch((e: unknown) => e as ComputerError) as ComputerError;
    expect(err).toMatchObject({ code: 'person_window', disposition: 'not_delivered' });
    expect(formatComputerError(err.toPayload())).toContain('personWindow: true');
    const meant = m.service.control(AGENT_A, { ...press(a.snapshotId), personWindow: true });
    await settle();
    expect(m.controlCalls[0].params).not.toHaveProperty('personWindow');
    m.done(oldest(m.pending));
    await meant;
    // From then on it is the agent's window.
    await expect(act(m, AGENT_A, (await see(m, AGENT_A)).snapshotId)).resolves.toBeTruthy();
    // personWindow is no way into another agent's window.
    const b = await see(m, AGENT_B);
    await expect(m.service.control(AGENT_B, { ...press(b.snapshotId), personWindow: true })).rejects.toMatchObject({ code: 'window_in_use' });
  });
});

describe.each(HELPER_OSES)('Settings › Bring windows to the front ($os helper)', ({ os, fg }) => {
  async function setUp(bringToFront: 'always' | 'never') {
    const made = makeService(true, os, { bringToFront: () => bringToFront });
    const { snapshotId } = await made.service.getAppState(AGENT_A, { app: 'Notepad' });
    return { ...made, snapshotId };
  }
  const refused = { code: 'front_not_allowed', disposition: 'not_delivered' };

  it('never: refuses input that needs the front before it reaches the helper, and says what to do', async () => {
    const { service, controlCalls, snapshotId } = await setUp('never');
    const err = await service.control(AGENT_A, fg(snapshotId)).catch((e: unknown) => e as ComputerError);
    expect(err).toMatchObject(refused);
    expect(controlCalls).toEqual([]);
    const { code, message, disposition } = err as ComputerError;
    const told = formatComputerError({ code, message, disposition });
    expect(told).toContain('does not let agents bring windows to the front');
    expect(told).toContain('Go on with steps that do not need');
    expect(told).toContain('Settings › Computer use › Bring windows to the front');
  });

  it('never: background input goes on, and a needs_foreground answer is not sent again', async () => {
    const { service, pending, controlCalls, done, needsForeground, snapshotId } = await setUp('never');
    const posted = service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a' });
    await settle();
    done(oldest(pending));
    expect(await posted).toMatchObject({ disposition: 'delivered_unverified' });
    const upgrade = track(service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'b' }));
    await settle();
    needsForeground(oldest(pending));
    await settle();
    expect(upgrade.error).toMatchObject(refused);
    expect(controlCalls.map((c) => c.params.foreground)).toEqual(['refuse', 'refuse']);
  });

  it('never: names tryBackground when only the kind of window is unknown, and passes it on', async () => {
    const { service, controlCalls, pending, done, snapshotId } = await setUp('never');
    const first = track(service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a' }));
    await settle();
    oldest(pending).reject(new ComputerError('needs_foreground', 'this needs real input (a reason; tryBackground: true tries it); nothing was sent', 'not_delivered'));
    await settle();
    expect(first.error).toMatchObject({ ...refused, message: expect.stringMatching(/Nothing was sent: a reason; tryBackground: true tries it$/) });
    const second = service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a', tryBackground: true });
    await settle();
    done(oldest(pending));
    await second;
    expect(controlCalls.map((c) => c.params.tryBackground)).toEqual([undefined, true]);
  });

  it('never: says what works for a row of a list, and for an entry of a combo box', async () => {
    const { service, pending, snapshotId } = await setUp('never');
    const source = readFileSync(path.join(__dirname, '../../../../native/computer-use-windows/src/Core/Background.cs'), 'utf8');
    for (const name of ['RowCanBeOpened', 'ComboEntry']) {
      const text = new RegExp(`string ${name} =\\s*"([^"]+)"`).exec(source)![1];
      const click = track(service.control(AGENT_A, { action: 'click', snapshotId, index: 1 }));
      await settle();
      oldest(pending).reject(new ComputerError('needs_foreground', `this needs real input (${text}); nothing was sent`, 'not_delivered'));
      await settle();
      expect(click.error).toMatchObject({ ...refused, message: expect.stringContaining(`Nothing was sent: ${text}`) });
    }
  });

  it('asks again when the request\'s turn has come, for real input only', async () => {
    const setting = { value: 'always' as 'always' | 'never' };
    const { service, helper, pending, done } = makeService(true, os, { bringToFront: () => setting.value });
    const { snapshotId } = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const request = vi.spyOn(helper, 'request');
    const chord = service.control(AGENT_A, fg(snapshotId));
    await settle();
    const beforeSend = request.mock.calls[0][2];
    expect(() => beforeSend?.()).not.toThrow();
    setting.value = 'never';
    expect(() => beforeSend?.()).toThrow(/does not let agents bring windows/);
    done(oldest(pending), 'foreground');
    await chord;
    const posted = service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a' });
    await settle();
    expect(() => request.mock.calls[1][2]?.()).not.toThrow();
    done(oldest(pending));
    await posted;
  });

  it('drops keepFront under never, by the setting at the request\'s turn', async () => {
    const setting = { value: 'always' as 'always' | 'never' };
    const { service, helper, pending, done } = makeService(true, os, { bringToFront: () => setting.value });
    const { snapshotId } = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const request = vi.spyOn(helper, 'request');
    const posted = service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a', keepFront: true });
    await settle();
    const [, params, beforeSend] = request.mock.calls[0];
    beforeSend?.();
    expect(params).toMatchObject({ foreground: 'refuse', keepFront: true });
    expect(params).not.toHaveProperty('neverFront');
    setting.value = 'never'; // changed while the request waits
    beforeSend?.();
    expect(params).toMatchObject({ foreground: 'refuse', key: 'a' });
    expect(params).not.toHaveProperty('keepFront');
    // Only then may the Windows helper post to toolkit windows.
    expect((params as { neverFront?: boolean }).neverFront).toBe(os === 'win32' ? true : undefined);
    done(oldest(pending));
    await posted;
  });

  describe('Only when I\'m away', () => {
    async function away(whenAway = true) {
      const setting = { value: 'away' as 'always' | 'away' | 'never' };
      const made = makeService(true, os, { bringToFront: () => setting.value });
      const input = made.helper.hello?.capabilities.input;
      if (input && whenAway) input.whenAway = true;
      const { snapshotId } = await made.service.getAppState(AGENT_A, { app: 'Notepad' });
      return { ...made, setting, snapshotId, request: vi.spyOn(made.helper, 'request') };
    }

    it('leaves it to the helper whether the person is there, and tells the agent what to do then', async () => {
      const { service, request, pending, snapshotId } = await away();
      const step = track(service.control(AGENT_A, fg(snapshotId)));
      await settle();
      const [, params, beforeSend] = request.mock.calls[0];
      beforeSend?.();
      expect(params).toMatchObject({ foreground: 'allow', awayMs: 180_000 });
      expect(params).not.toHaveProperty('neverFront');
      oldest(pending).reject(new ComputerError('front_not_allowed', 'the helper says no', 'not_delivered'));
      await settle();
      expect(step.error).toMatchObject(refused);
      const told = formatComputerError((step.error as ComputerError).toPayload());
      expect(told).toContain('the user, who is at the computer and lets agents do that only when away (no keyboard or mouse for three minutes). Nothing was sent. Go on with work that does not need it, or try again later');
      // It took nothing: another agent may have the front.
      expect(service.inputHolder()).toBeNull();
    });

    it('does not say that nothing was sent when the person came back in the middle', async () => {
      const { service, pending, snapshotId } = await away();
      const step = track(service.control(AGENT_A, fg(snapshotId)));
      await settle();
      oldest(pending).reject(new ComputerError('front_not_allowed', 'the user came back', 'delivered_unverified'));
      await settle();
      expect(step.error).toMatchObject({ code: 'front_not_allowed', message: 'the user came back', disposition: 'delivered_unverified' });
    });

    it('tries in the background first, then asks for the front, and keeps the hint about tryBackground', async () => {
      const { service, request, pending, controlCalls, snapshotId } = await away();
      const step = track(service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a', keepFront: true }));
      await settle();
      request.mock.calls[0][2]?.();
      expect(controlCalls[0].params).toMatchObject({ foreground: 'refuse', awayMs: 180_000, keepFront: true });
      oldest(pending).reject(new ComputerError('needs_foreground', 'this needs real input (a reason; tryBackground: true tries it); nothing was sent', 'not_delivered'));
      await settle();
      expect(controlCalls[1].params).toMatchObject({ foreground: 'allow' });
      oldest(pending).reject(new ComputerError('front_not_allowed', 'the helper says no', 'not_delivered'));
      await settle();
      expect(step.error).toMatchObject({ ...refused, message: expect.stringMatching(/try again later: a reason; tryBackground: true tries it$/) });
    });

    it('goes by the setting at the request\'s turn', async () => {
      const { service, request, pending, done, setting, snapshotId } = await away();
      const step = service.control(AGENT_A, { action: 'pressKey', snapshotId, key: 'a' });
      await settle();
      const [, params, beforeSend] = request.mock.calls[0];
      beforeSend?.();
      expect(params).toHaveProperty('awayMs');
      setting.value = 'never';
      beforeSend?.();
      expect(params).not.toHaveProperty('awayMs');
      expect((params as { neverFront?: boolean }).neverFront).toBe(os === 'win32' ? true : undefined);
      done(oldest(pending));
      await step;
    });

    it('says Never when the setting became that while the step waited', async () => {
      const { service, request, pending, setting, snapshotId } = await away();
      const step = track(service.control(AGENT_A, fg(snapshotId)));
      await settle();
      setting.value = 'never';
      let thrown: unknown;
      try { request.mock.calls[0][2]?.(); } catch (e) { thrown = e; }
      oldest(pending).reject(thrown as Error);
      await settle();
      expect(step.error).toMatchObject({ ...refused, message: expect.stringContaining('does not let agents bring windows') });
    });

    it('asks the next helper when the one before it is gone', async () => {
      const { service, helper, controlCalls, pending, done, snapshotId } = await away();
      const { hello } = helper;
      Object.assign(helper, { hello: null });
      const step = service.control(AGENT_A, fg(snapshotId));
      await settle();
      expect(controlCalls).toHaveLength(1);
      Object.assign(helper, { hello });
      done(oldest(pending), 'foreground');
      await step;
    });

    it('is as Never with a helper that cannot tell', async () => {
      const { service, controlCalls, snapshotId } = await away(false);
      await expect(service.control(AGENT_A, fg(snapshotId))).rejects.toMatchObject(refused);
      expect(controlCalls).toEqual([]);
    });
  });

  it('a refusal, and a step the helper stopped before sending, leave the front free for another agent', async () => {
    const { service, pending, done, snapshotId } = await setUp('always');
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const stopped = track(service.control(AGENT_A, fg(snapshotId)));
    await settle();
    oldest(pending).reject(new ComputerError('user_input_active', 'the user is typing', 'not_delivered'));
    await settle();
    expect(stopped.error).toMatchObject({ code: 'user_input_active' });
    const other = service.control(AGENT_B, fg(b.snapshotId));
    await settle();
    done(oldest(pending), 'foreground');
    await other;
  });
});

describe('ComputerService input lanes on a macOS helper', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a scroll with refuse and takes no lease: the helper decides', async () => {
    const { service, pending, controlCalls, done } = makeService(true, 'darwin');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const scroll = service.control(AGENT_A, { action: 'scroll', snapshotId: a.snapshotId, index: 0 });
    await settle();
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['scroll', 'refuse']]);
    done(oldest(pending));
    expect((await withinDeadline(scroll)).disposition).toBe('delivered_unverified');
    expect(service.inputHolder()).toBeNull();
    // B's real input right after is not busy.
    const right = service.control(AGENT_B, { action: 'click', snapshotId: b.snapshotId, index: 0, button: 'right' });
    await settle();
    expect(controlCalls.at(-1)?.params.foreground).toBe('allow');
    done(oldest(pending), 'foreground');
    expect((await withinDeadline(right)).delivery).toBe('foreground');
  });

  it('sends a right click with allow under the lease', async () => {
    const { service, pending, controlCalls, done } = makeService(true, 'darwin');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const right = service.control(AGENT_A, { action: 'click', snapshotId: a.snapshotId, index: 0, button: 'right' });
    await settle();
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['click', 'allow']]);
    // A holds real input while the click is at the helper.
    expect(service.inputHolder()).toBe('agent A');
    const busy = await service.control(AGENT_B, { action: 'click', snapshotId: b.snapshotId, index: 0, button: 'right' }).catch((e: unknown) => e);
    expect((busy as ComputerError).code).toBe('input_busy');
    expect((busy as ComputerError).disposition).toBe('not_delivered');
    expect(controlCalls).toHaveLength(1);
    done(oldest(pending), 'foreground');
    expect((await withinDeadline(right)).delivery).toBe('foreground');
  });
});

// #2978: a UIA call (the click ladder, setValue) brings a covered window to
// the front on Windows, so it is foreground input. Main still sends these
// with `refuse` (only the helper knows whether the target is in front); the
// helper answers needs_foreground before such a call on a covered target,
// and only then does main take the lease.
describe('ComputerService input lanes: accessibility actions on a Windows helper', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Actions the Windows helper may keep in the background, depending on the target.
  const HELPER_DECIDES: Array<{ name: string; params: (snapshotId: string) => ControlParams }> = [
    { name: 'an index click', params: (snapshotId) => ({ action: 'click', snapshotId, index: 0 }) },
    { name: 'a right click', params: (snapshotId) => ({ action: 'click', snapshotId, index: 0, button: 'right' }) },
    { name: 'a double click', params: (snapshotId) => ({ action: 'click', snapshotId, index: 0, clickCount: 2 }) },
    { name: 'setValue', params: (snapshotId) => ({ action: 'setValue', snapshotId, index: 0, value: 'v' }) },
    { name: 'a vertical scroll', params: (snapshotId) => ({ action: 'scroll', snapshotId, index: 0, direction: 'up' }) },
  ];

  it('sends a horizontal scroll with allow under the lease', async () => {
    const { service, pending, controlCalls, done } = makeService(true, 'win32');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const scroll = service.control(AGENT_A, { action: 'scroll', snapshotId: a.snapshotId, index: 0, direction: 'right' });
    await settle();
    expect(controlCalls.map((c) => [c.method, c.params.foreground])).toEqual([['scroll', 'allow']]);
    expect(service.inputHolder()).toBe('agent A');
    done(oldest(pending), 'foreground');
    expect((await withinDeadline(scroll)).delivery).toBe('foreground');
  });

  it.each(HELPER_DECIDES)('sends $name with refuse and takes no lease while the helper keeps it in the background', async ({ params }) => {
    const { service, pending, controlCalls, done } = makeService(true, 'win32');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const action = service.control(AGENT_A, params(a.snapshotId));
    await settle();
    expect(controlCalls.map((c) => c.params.foreground)).toEqual(['refuse']);
    expect(service.inputHolder()).toBeNull();
    done(oldest(pending));
    expect((await withinDeadline(action)).delivery).toBe('background');
    expect(service.inputHolder()).toBeNull();
  });

  it.each(HELPER_DECIDES)('re-sends $name under the lease when the helper says the covered target needs the foreground', async ({ params }) => {
    const { service, pending, controlCalls, done, needsForeground } = makeService(true, 'win32');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const action = service.control(AGENT_A, params(a.snapshotId));
    await settle();
    needsForeground(oldest(pending));
    await settle();
    expect(controlCalls.map((c) => c.params.foreground)).toEqual(['refuse', 'allow']);
    // The re-send holds real input: the target comes to the front under the lease.
    expect(service.inputHolder()).toBe('agent A');
    done(oldest(pending), 'foreground');
    expect((await withinDeadline(action)).delivery).toBe('foreground');
  });

  it.each(HELPER_DECIDES)('ends $name input_busy, not_delivered, when it needs the foreground another agent holds', async ({ params }) => {
    const { service, pending, controlCalls, done, needsForeground } = makeService(true, 'win32');
    const a = await service.getAppState(AGENT_A, { app: 'Notepad' });
    const b = await service.getAppState(AGENT_B, { app: 'Paint' });
    const chord = service.control(AGENT_A, { action: 'hotkey', snapshotId: a.snapshotId, keys: ['ctrl', 's'] });
    await settle();
    done(oldest(pending), 'foreground');
    await chord;

    const blocked = service.control(AGENT_B, params(b.snapshotId)).catch((e: unknown) => e);
    await settle();
    needsForeground(oldest(pending));
    const err = (await withinDeadline(blocked)) as ComputerError;
    expect(err.code).toBe('input_busy');
    expect(err.disposition).toBe('not_delivered');
    // B never reached the helper with allow: A's front window stayed A's.
    expect(controlCalls.slice(1).map((c) => c.params.foreground)).toEqual(['refuse']);
  });
});

// Real timers and a real helper process: every helper request made while a
// pid slot is held settles at its timeout (HelperProcess kills and replaces
// the helper), so a helper that never answers cannot park an app's lane.
describe('input lanes over a real helper process', () => {
  it('releases a slot whose helper request times out, and then runs the next action on that app', async () => {
    const logFile = path.join(trackedTempDir('wmux-lanes-', { until: 'file' }), 'requests.log');
    const proc = new HelperProcess({
      command: process.execPath,
      args: [path.join(__dirname, 'fixtures', 'fakeHelper.mjs'), 'deferring-hang-once', logFile],
      helloTimeoutMs: 5_000,
      timeoutFor: (method) => (method === 'pressKey' ? 500 : 5_000),
    });
    const service = new ComputerService({
      isEnabled: () => true,
      askPerApp: () => false,
      createHelper: () => proc,
      requestConsent: async () => 'approved',
      stopKey: { arm: () => true, release: vi.fn() },
      blockContext: () => ({ selfPids: new Set([1]) }),
      platform: 'win32',
    });
    try {
      const a = await service.getAppState(AGENT_A, { app: 'Fake' });
      const b = await service.getAppState(AGENT_B, { app: 'Fake', window: SECOND });
      const hung = service.control(AGENT_A, { action: 'pressKey', snapshotId: a.snapshotId, key: 'a' }).catch((e: unknown) => e);
      const next = service.control(AGENT_B, { action: 'pressKey', snapshotId: b.snapshotId, key: 'b' });
      const err = (await hung) as ComputerError;
      expect(err.code).toBe('timeout');
      expect(err.disposition).toBe('delivered_unverified');
      // The slot came back at the timeout: B's action on the same app ran.
      expect((await next).disposition).toBe('delivered_unverified');
    } finally {
      service.dispose();
    }
  }, 20_000);
});
