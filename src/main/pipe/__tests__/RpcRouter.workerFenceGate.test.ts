// A fenced bot worker's pane does not get the pipe methods behind the wmux
// tools its fence refuses, whichever pane hint the call carries; the rest of
// the pipe, and every other pane, are as before.

import { beforeEach, describe, expect, it } from 'vitest';
import { RpcRouter } from '../RpcRouter';
import { WORKER_FENCE_REFUSED_RPC } from '../../../shared/botWorkerGuard';
import { ALL_RPC_METHODS } from '../../../shared/rpc';
import { browserWorkerAnswer, type BrowserWorkerDeps } from '../../browser-session/botBrowserAccess';
import { mintBotToken, revokeCommanderToken } from '../../deck/commanderTrust';

let router: RpcRouter;
let reached: string[];
const FENCED = 'pty-fenced';

beforeEach(() => {
  router = new RpcRouter();
  reached = [];
  for (const m of [...WORKER_FENCE_REFUSED_RPC, 'input.readScreen', 'a2a.task.send']) {
    router.register(m as never, async () => {
      reached.push(m);
      return { ok: true };
    });
  }
  router.setFencedWorkerPty((pty) => pty === FENCED);
});

const call = (method: string, extra: Record<string, unknown> = {}, params: Record<string, unknown> = {}) =>
  router.dispatch({ id: method, method: method as never, params, clientName: 'claude-code', ...extra }, { externalWire: true });

describe('the worker fence gate', () => {
  it('refuses the fenced methods to a fenced pane, by its envelope or its sender', async () => {
    for (const m of WORKER_FENCE_REFUSED_RPC) {
      const byEnvelope = await call(m, { callerPtyId: FENCED });
      expect(byEnvelope.ok, m).toBe(false);
      expect((byEnvelope as { error: string }).error).toBe(`${m}: not available inside the worker fence`);
      expect((await call(m, {}, { senderPtyId: FENCED })).ok, m).toBe(false);
    }
    expect(reached).toEqual([]);
  });

  it('refuses fan-out to a fenced pane', async () => {
    expect(WORKER_FENCE_REFUSED_RPC.has('task.fanout.start')).toBe(true);
    const res = await call('task.fanout.start', { callerPtyId: FENCED });
    expect((res as { error: string }).error).toBe('task.fanout.start: not available inside the worker fence');
    expect(reached).toEqual([]);
  });

  it('marks a fenced pane\'s other calls for their handlers, and no other pane\'s', async () => {
    let seen: unknown = 'unset';
    router.register('a2a.task.query' as never, async (_p, ctx) => {
      seen = ctx?.fencedWorker;
      return {};
    });
    await call('a2a.task.query', { callerPtyId: FENCED });
    expect(seen).toBe(true);
    await call('a2a.task.query', { callerPtyId: 'pty-other' });
    expect(seen).toBeUndefined();
  });

  it('lets a fenced pane read and message, and every other pane send', async () => {
    expect((await call('input.readScreen', { callerPtyId: FENCED })).ok).toBe(true);
    expect((await call('a2a.task.send', { callerPtyId: FENCED })).ok).toBe(true);
    expect((await call('input.send', { callerPtyId: 'pty-other' })).ok).toBe(true);
    expect(reached).toEqual(['input.readScreen', 'a2a.task.send', 'input.send']);
  });

  it('refuses when the check itself fails, and refuses nothing when unset', async () => {
    router.setFencedWorkerPty(() => {
      throw new Error('record unreadable');
    });
    expect((await call('pane.split', { callerPtyId: 'pty-other' })).ok).toBe(false);
    router.setFencedWorkerPty(undefined);
    expect((await call('pane.split', { callerPtyId: FENCED })).ok).toBe(true);
  });
});

describe('the browser is not a bot worker\'s', () => {
  const WORKER = 'pty-bot-worker';
  const BROWSER = ALL_RPC_METHODS.filter((m) => m.startsWith('browser.'));
  const refused = (m: string) => `${m}: BROWSER_SCOPE_REFUSED: not available to a bot's worker`;
  // A bot's ordinary task: its panes are the only ones recorded with a task.
  const deps: BrowserWorkerDeps = {
    taskOf: (pty) => (pty === WORKER ? 'wtask-1' : undefined),
    row: () => ({ taskWorkspaceId: 'ws-task', status: 'working', dispatch: { origin: { kind: 'bot', botId: 'bot-0000beef' }, preset: 'default' } }),
    bot: () => ({ browser: { enabled: true, source: 'bot' } }),
  };

  beforeEach(() => {
    router.setBrowserWorkerCheck((c) => browserWorkerAnswer(c, deps));
    for (const m of BROWSER) {
      router.register(m as never, async () => {
        reached.push(m);
        return { ok: true };
      });
    }
  });

  it('refuses every browser method to a bot\'s worker, fenced or not, by its envelope or its sender', async () => {
    expect(BROWSER.length).toBeGreaterThan(40);
    for (const m of BROWSER) {
      expect(await call(m, { callerPtyId: WORKER }), m).toMatchObject({ ok: false, error: refused(m) });
      expect(await call(m, {}, { senderPtyId: WORKER }), m).toMatchObject({ ok: false, error: refused(m) });
    }
    expect(reached).toEqual([]);
    // Its other calls go on as before.
    expect((await call('a2a.task.send', { callerPtyId: WORKER })).ok).toBe(true);
  });

  it('leaves the owner\'s own panes and ordinary fan-out workers as they were', async () => {
    for (const m of BROWSER) expect((await call(m, { callerPtyId: 'pty-owner-agent' })).ok, m).toBe(true);
    expect((await call('browser.navigate')).ok).toBe(true);
    expect(reached).toEqual([...BROWSER, 'browser.navigate']);
    router.setBrowserWorkerCheck((c) => browserWorkerAnswer(c, { ...deps, taskOf: () => { throw new Error('not read'); } }));
    expect((await call('browser.navigate', { callerPtyId: 'pty-owner-agent' })).ok).toBe(true);
  });

  it('a call from a browser worker\'s own server is refused when no browser task is found for it', async () => {
    expect((await call('browser.navigate', { callerPtyId: 'pty-owner-agent', browserWorker: true })).ok).toBe(false);
    expect((await call('browser.open', { browserWorker: true })).ok).toBe(false);
    expect(reached).toEqual([]);
  });

  it('leaves the owner\'s window and the phone\'s browser stream as they were (main calls as the operator)', async () => {
    for (const m of ['browser.evaluate', 'browser.screenshot', 'browser.click.cdp', 'browser.type.cdp', 'browser.press.cdp', 'browser.navigate', 'browser.emulate', 'browser.tabs']) {
      const res = await router.dispatch({ id: m, method: m as never, params: { workspaceId: 'ws-task' } }, { operator: true });
      expect(res.ok, m).toBe(true);
    }
  });

  it('leaves a bot\'s own turn to the bot gate, whose answer does not change', async () => {
    const token = mintBotToken({ workspaceId: 'ws-1', botId: 'bot-0000beef', role: 'lead' });
    try {
      const withCheck = await call('browser.navigate', { commanderToken: token });
      router.setBrowserWorkerCheck(undefined);
      expect(withCheck).toEqual(await call('browser.navigate', { commanderToken: token }));
      expect(JSON.stringify(withCheck)).not.toContain('a bot\'s worker');
    } finally {
      revokeCommanderToken(token);
    }
  });
});
