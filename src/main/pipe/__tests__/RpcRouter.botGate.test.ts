// Agent factory — the bot role gate through the real dispatch pipeline. A bot
// token reaches exactly its role's surface: anything else is refused before
// enforcement in shadow AND enforce mode, and every refusal is reported to the
// onBotRefused listeners. A surface method goes on to normal enforcement
// (the bot lane), whatever clientName the bot's agent host reports. Commander
// tokens keep their existing behaviour.

import { startConversation } from '../../factory/conversationMarks';
import { pageMayOpen } from '../../factory/webAddresses';
import { BOT_TOOL_RPC, PAGE_TURN_TOOLS, SHARED_SURFACE_TOOLS } from '../../../shared/botSurface';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcRouter } from '../RpcRouter';
import { PluginTrustStore } from '../../mcp/PluginTrustStore';
import { registerMcpPluginRpc } from '../handlers/mcp.rpc';
import {
  botTokenBinding,
  commanderTokenWorkspace,
  mintBotToken,
  mintCommanderToken,
  resolveCommanderToken,
  revokeCommanderToken,
} from '../../deck/commanderTrust';
import type { RpcContext, RpcMethod } from '../../../shared/rpc';
import type { BotRefusal } from '../../../shared/botSurface';
import type { WakeItem } from '../../../shared/wake';
import { WakeTaint, expectWakeTaint, setWakeTaint } from '../../factory/wakeTaint';

let tmpDir = '';
let store: PluginTrustStore;
let router: RpcRouter;
let seen: { method: string; ctx?: RpcContext }[];

const HERMES = 'hermes-acp';
const VERIFIER = { workspaceId: 'ws-v', botId: 'bot-0000beef', role: 'verifier' as const };
const MOA = { workspaceId: 'ws-hq', botId: 'bot-0000cafe', role: 'moa' as const };

function wire(mode: 'shadow' | 'enforce'): void {
  registerMcpPluginRpc(router, store);
  for (const method of ['verify.recordVerdict', 'room.post', 'room.read', 'input.send', 'task.fanout.start', 'pane.list', 'pane.close', 'plan.propose', 'bot.park', 'bot.update', 'bot.setJob', 'bot.webRead', 'botApp.ask'] as RpcMethod[]) {
    router.register(method, async (_params, ctx) => {
      seen.push({ method, ctx });
      return { ok: true };
    });
  }
  router.setTrustLookup(async (name) => store.get(name));
  router.setEnforcementMode(mode);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-gate-'));
  store = new PluginTrustStore(path.join(tmpDir, 'plugin-trust.json'));
  router = new RpcRouter();
  seen = [];
});

afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

function call(method: string, token: string, clientName = HERMES) {
  return router.dispatch(
    { id: `t-${method}`, method: method as RpcMethod, params: {}, clientName, commanderToken: token },
    { externalWire: true },
  );
}

describe('bot tokens (commanderTrust)', () => {
  it('resolves to the binding and to its workspace', () => {
    const token = mintBotToken(VERIFIER);
    try {
      expect(botTokenBinding(token)).toEqual(VERIFIER);
      expect(commanderTokenWorkspace(token)).toBe('ws-v');
      expect(resolveCommanderToken(token)).toEqual({ workspaceId: 'ws-v', bot: VERIFIER });
    } finally {
      revokeCommanderToken(token);
    }
    expect(botTokenBinding(token)).toBeNull();
  });

  it('refuses to mint for a malformed binding', () => {
    expect(() => mintBotToken({ workspaceId: '', botId: 'bot-0000beef', role: 'lead' })).toThrow();
    expect(() => mintBotToken({ workspaceId: 'ws', botId: 'x', role: 'lead' })).toThrow();
    expect(() => mintBotToken({ workspaceId: 'ws', botId: 'bot-0000beef', role: 'merge' as never })).toThrow();
  });

  it('a commander token has no bot binding', () => {
    const token = mintCommanderToken('ws-brain');
    try {
      expect(botTokenBinding(token)).toBeNull();
      expect(resolveCommanderToken(token)).toEqual({ workspaceId: 'ws-brain' });
    } finally {
      revokeCommanderToken(token);
    }
  });
});

describe.each(['shadow', 'enforce'] as const)('bot role gate (%s mode)', (mode) => {
  beforeEach(() => wire(mode));

  it('refuses an off-surface method before any handler runs, and reports it', async () => {
    const refusals: BotRefusal[] = [];
    const off = router.onBotRefused((r) => refusals.push(r));
    const token = mintBotToken(VERIFIER);
    try {
      for (const method of ['input.send', 'bot.park', 'bot.update']) {
        const res = await call(method, token);
        expect(res.ok, method).toBe(false);
        if (!res.ok) expect(res.error).toContain('not on the bot surface');
      }
      const teardown = await call('pane.close', token);
      expect(teardown.ok).toBe(false);
      if (!teardown.ok) expect(teardown.error).toContain('teardown');
      expect(seen).toEqual([]);
      expect(refusals.map((r) => [r.method, r.reason])).toEqual([
        ['input.send', 'surface'],
        ['bot.park', 'surface'],
        ['bot.update', 'surface'],
        ['pane.close', 'teardown'],
      ]);
      expect(refusals[0].bot).toEqual(VERIFIER);
    } finally {
      off();
      revokeCommanderToken(token);
    }
  });

  it('lets a surface method through to the handler with ctx.bot set, for a non-first-party host', async () => {
    const token = mintBotToken(VERIFIER);
    try {
      const res = await call('verify.recordVerdict', token);
      expect(res.ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0].ctx?.bot).toEqual(VERIFIER);
      expect(seen[0].ctx?.commanderWorkspace).toBe('ws-v');
    } finally {
      revokeCommanderToken(token);
    }
  });

  it('gives every role tag the same shared surface, and no bot parks another', async () => {
    for (const binding of [MOA, VERIFIER]) {
      const token = mintBotToken(binding);
      try {
        expect((await call('plan.propose', token)).ok).toBe(true);
        expect((await call('task.fanout.start', token)).ok).toBe(true);
        expect((await call('verify.recordVerdict', token)).ok).toBe(true);
        expect((await call('bot.setJob', token)).ok).toBe(true);
        expect((await call('bot.park', token)).ok).toBe(false);
      } finally {
        revokeCommanderToken(token);
      }
    }
  });

  it('a no-web token (a Hermes bot wmux runs) reaches all but the page reader and app_ask', async () => {
    const token = mintBotToken(MOA, 'no-web');
    try {
      expect((await call('room.read', token)).ok).toBe(true);
      for (const method of ['bot.webRead', 'botApp.ask']) {
        const res = await call(method, token);
        expect(res.ok, method).toBe(false);
        if (!res.ok) expect(res.error).toContain('not on the bot surface');
      }
    } finally {
      revokeCommanderToken(token);
    }
  });

  it('a room-post token (a bot on My Hermes) reaches room.post and its handshake only; a managed bot token keeps today\'s methods', async () => {
    const own = mintBotToken(VERIFIER, 'room-post');
    const managed = mintBotToken(MOA);
    try {
      expect(resolveCommanderToken(own)?.surface).toBe('room-post');
      seen.length = 0;
      expect((await call('room.post', own)).ok).toBe(true);
      // The handler is told (room.post confines it to its 1:1).
      expect(seen.at(-1)?.ctx?.botSurface).toBe('room-post');
      expect((await call('mcp.identify', own)).ok).toBe(true);
      for (const method of ['room.read', 'plan.propose', 'task.fanout.start', 'verify.recordVerdict', 'bot.setJob']) {
        const res = await call(method, own);
        expect(res.ok, method).toBe(false);
        if (!res.ok) expect(res.error).toContain('not on the bot surface');
      }
      // Nothing narrows or widens for a token minted without the flag.
      expect(resolveCommanderToken(managed)?.surface).toBeUndefined();
      for (const method of ['room.post', 'room.read', 'plan.propose', 'task.fanout.start', 'verify.recordVerdict', 'bot.setJob', 'mcp.identify']) {
        expect((await call(method, managed)).ok, method).toBe(true);
      }
      expect(seen.at(-1)?.ctx?.botSurface).toBeUndefined();
      expect((await call('bot.park', managed)).ok).toBe(false);
    } finally {
      revokeCommanderToken(own);
      revokeCommanderToken(managed);
    }
  });

  it('a revoked bot token fails the whole request closed', async () => {
    const token = mintBotToken(VERIFIER);
    revokeCommanderToken(token);
    const res = await call('verify.recordVerdict', token);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('invalid or revoked');
    expect(seen).toEqual([]);
  });

  it('a commander token is unaffected: no ctx.bot, its own lane, no bot refusal', async () => {
    const listener = vi.fn();
    router.onBotRefused(listener);
    const token = mintCommanderToken('ws-brain');
    try {
      const res = await call('pane.list', token);
      expect(res.ok).toBe(true);
      expect(seen[0].ctx?.bot).toBeUndefined();
      expect(seen[0].ctx?.commanderWorkspace).toBe('ws-brain');
      const teardown = await call('pane.close', token);
      expect(teardown.ok).toBe(false);
      if (!teardown.ok) expect(teardown.error).toContain('orchestrator brains (teardown gate)');
      expect(listener).not.toHaveBeenCalled();
    } finally {
      revokeCommanderToken(token);
    }
  });
});

describe('bot role gate — a throwing refusal listener never changes the dispatch', () => {
  it('still refuses', async () => {
    wire('shadow');
    router.onBotRefused(() => {
      throw new Error('boom');
    });
    const token = mintBotToken(VERIFIER);
    try {
      const res = await call('input.send', token);
      expect(res.ok).toBe(false);
    } finally {
      revokeCommanderToken(token);
    }
  });
});

describe('the guest gate: a wake not known clean reaches only GUEST_SAFE_RPC', () => {
  beforeEach(() => {
    wire('enforce');
    for (const method of ['pr.read', 'input.readScreen'] as RpcMethod[]) {
      router.register(method, async (_params, ctx) => {
        seen.push({ method, ctx });
        return { ok: true };
      });
    }
  });
  afterEach(() => {
    setWakeTaint(null);
    expectWakeTaint(false);
  });
  const G = '0b5f6a7e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
  const item = (reason: WakeItem['reason']): WakeItem => ({ id: 'w-1', botId: VERIFIER.botId, workspaceId: 'ws-v', reason, priority: 1, enqueuedAt: 1, attempts: 1, state: 'running' });
  const tracker = (running: () => WakeItem | null): void => {
    const runningWake = () => { const it = running(); return it ? { item: it, startedAt: 1 } : null; };
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  };

  it('a guest wake replies in its room; work, repository and terminal calls are refused and reported', async () => {
    tracker(() => item({ kind: 'guest', guestId: G, guestName: 'G', cardId: 'c', text: 'hi' }));
    const refusals: BotRefusal[] = [];
    const off = router.onBotRefused((r) => refusals.push(r));
    const token = mintBotToken(VERIFIER);
    try {
      expect(await call('room.post', token)).toMatchObject({ ok: true });
      expect(seen.map((x) => x.method)).toEqual(['room.post']);
      expect(seen[0].ctx?.bot).toEqual(VERIFIER);
      for (const method of ['task.fanout.start', 'verify.recordVerdict', 'pr.read', 'input.readScreen', 'plan.propose', 'bot.setJob']) {
        const res = await call(method, token);
        expect(res.ok, method).toBe(false);
        if (!res.ok) expect(res.error).toContain('external guest');
      }
      expect(seen).toHaveLength(1);
      expect(refusals.map((r) => [r.method, r.reason])).toEqual([
        ['task.fanout.start', 'guest'], ['verify.recordVerdict', 'guest'], ['pr.read', 'guest'], ['input.readScreen', 'guest'], ['plan.propose', 'guest'], ['bot.setJob', 'guest'],
      ]);
    } finally {
      off();
      revokeCommanderToken(token);
    }
  });

  it('a clean wake passes; no running wake, or a tracker that is expected but missing, counts as not known clean', async () => {
    let running: WakeItem | null = item({ kind: 'human', text: 'hi', source: 'desktop' });
    tracker(() => running);
    const token = mintBotToken(VERIFIER);
    try {
      expect(await call('task.fanout.start', token)).toMatchObject({ ok: true });
      running = null;
      expect(await call('task.fanout.start', token)).toMatchObject({ ok: false });
      setWakeTaint(null);
      expectWakeTaint();
      expect(await call('verify.recordVerdict', token)).toMatchObject({ ok: false });
      expect(await call('room.post', token)).toMatchObject({ ok: true });
      expect(seen.map((x) => x.method)).toEqual(['task.fanout.start', 'room.post']);
    } finally {
      revokeCommanderToken(token);
    }
  });
});

describe('the look gate: a look around reaches only LOOK_SAFE_RPC', () => {
  const reads = ['pr.read', 'issue.read', 'ci.read', 'room.read', 'fact.poll', 'botApproval.list', 'look.suggest'] as const;
  beforeEach(() => {
    wire('enforce');
    for (const method of [...reads, 'memory.update', 'routine.set', 'skill.propose', 'skill.read', 'botApproval.request', 'bot.workerMessage', 'bot.resumeWorker', 'handoff.send'] as RpcMethod[]) {
      router.register(method, async (_params, ctx) => {
        seen.push({ method, ctx });
        return { ok: true };
      });
    }
  });
  afterEach(() => {
    setWakeTaint(null);
    expectWakeTaint(false);
  });
  const item = (reason: WakeItem['reason']): WakeItem => ({ id: 'w-look', botId: VERIFIER.botId, workspaceId: 'ws-v', reason, priority: 2, enqueuedAt: 1, attempts: 1, state: 'running' });
  const tracker = (running: () => WakeItem | null): void => {
    const runningWake = () => { const it = running(); return it ? { item: it, startedAt: 1 } : null; };
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  };

  it('reads and suggests; every write, worker, memory and approval call is refused and reported', async () => {
    tracker(() => item({ kind: 'look', slot: 1 }));
    const refusals: BotRefusal[] = [];
    const off = router.onBotRefused((r) => refusals.push(r));
    const token = mintBotToken(VERIFIER);
    // skill.read records the skill's use: refused too.
    const writes = ['room.post', 'handoff.send', 'task.fanout.start', 'bot.workerMessage', 'bot.resumeWorker', 'memory.update', 'routine.set', 'skill.propose', 'skill.read', 'botApproval.request', 'verify.recordVerdict', 'plan.propose', 'bot.setJob'];
    try {
      for (const method of reads) {
        const res = await call(method, token);
        expect(res, method).toMatchObject({ ok: true });
      }
      for (const method of writes) {
        const res = await call(method, token);
        expect(res.ok, method).toBe(false);
        if (!res.ok) expect(res.error).toContain('looking around can only read');
      }
      expect(seen.map((x) => x.method)).toEqual([...reads]);
      expect(refusals.map((r) => [r.method, r.reason])).toEqual(writes.map((m) => [m, 'look']));
    } finally {
      off();
      revokeCommanderToken(token);
    }
  });

  it('a turn that new files started talks with its room and proposes; hand-offs, workers, memory and approvals are refused', async () => {
    tracker(() => item({ kind: 'routine', routineId: 'r-1', dueAt: 1, files: true }));
    for (const method of ['folder.propose', 'bot.paneSend'] as RpcMethod[]) router.register(method, async (_params, ctx) => { seen.push({ method, ctx }); return { ok: true }; });
    const refusals: BotRefusal[] = [];
    const off = router.onBotRefused((r) => refusals.push(r));
    const token = mintBotToken(VERIFIER);
    const refused = ['handoff.send', 'task.fanout.start', 'bot.workerMessage', 'bot.paneSend', 'memory.update', 'routine.set', 'skill.propose', 'botApproval.request', 'pr.read'];
    try {
      for (const method of ['room.post', 'room.read', 'folder.propose']) expect(await call(method, token), method).toMatchObject({ ok: true });
      for (const method of refused) expect((await call(method, token)).ok, method).toBe(false);
      expect(refusals.map((r) => [r.method, r.reason])).toEqual(refused.map((m) => [m, 'files']));
      // A routine of another kind is not held to it.
      tracker(() => item({ kind: 'routine', routineId: 'r-1', dueAt: 1 }));
      expect(await call('memory.update', token)).toMatchObject({ ok: true });
    } finally {
      off();
      revokeCommanderToken(token);
    }
  });

  describe('a turn that a changed page started', () => {
    it('has a decision for each tool there is', () => {
      expect(Object.keys(PAGE_TURN_TOOLS).sort()).toEqual([...SHARED_SURFACE_TOOLS].sort());
    });
    for (const tool of SHARED_SURFACE_TOOLS) {
      it(`${tool}: ${PAGE_TURN_TOOLS[tool] ? 'allowed' : 'refused'}`, async () => {
        tracker(() => item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true }));
        const refusals: BotRefusal[] = [];
        const off = router.onBotRefused((r) => refusals.push(r));
        const token = mintBotToken(VERIFIER);
        try {
          for (const method of BOT_TOOL_RPC[tool]) {
            router.register(method, async (_params, ctx) => { seen.push({ method, ctx }); return { ok: true }; });
            const res = await call(method, token);
            expect(res.ok, method).toBe(PAGE_TURN_TOOLS[tool] !== false);
            if (!res.ok) expect(res.error).toContain('a changed page started this turn');
          }
          if (!PAGE_TURN_TOOLS[tool]) expect(refusals.every((r) => r.reason === 'page')).toBe(true);
        } finally {
          off();
          revokeCommanderToken(token);
        }
      });
    }

    it('one that reads a chat, a skill or the bots closes the links for the rest of the run, and no other tool does', async () => {
      tracker(() => item({ kind: 'routine', routineId: 'r-1', dueAt: 1, page: true }));
      const token = mintBotToken(VERIFIER);
      const closes: string[] = [];
      try {
        for (const tool of SHARED_SURFACE_TOOLS.filter((x) => PAGE_TURN_TOOLS[x])) {
          startConversation(VERIFIER.botId, { tainted: true, signedIn: false }, { id: `run-${tool}` });
          for (const method of BOT_TOOL_RPC[tool]) {
            router.register(method, async () => ({ ok: true }));
            await call(method, token);
          }
          if (!pageMayOpen(VERIFIER.botId, 'https://found.example/')) closes.push(tool);
        }
      } finally {
        revokeCommanderToken(token);
      }
      expect(closes.sort()).toEqual(['bot_list', 'fact_poll', 'room_read', 'room_search', 'routine_list', 'skill_read']);
    });

    it('nor may a wake that comes from such a run; one of another routine may', async () => {
      router.register('task.fanout.start' as RpcMethod, async () => ({ ok: true }));
      // One that is clean by itself, so that only the run it comes from holds it.
      const later = item({ kind: 'manual', text: 'x' } as never);
      const runningWake = () => ({ item: later, startedAt: 1 });
      const taint = new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake });
      const token = mintBotToken(VERIFIER);
      try {
        for (const [dueAt, ok] of [[7, false], [undefined, true]] as const) {
          setWakeTaint(taint, runningWake, undefined, () => ({ routineId: 'r-1', wakeId: 'w-run', ...(dueAt === undefined ? {} : { dueAt }) }));
          expect((await call('task.fanout.start' as RpcMethod, token)).ok, String(dueAt)).toBe(ok);
        }
        setWakeTaint(taint, runningWake, undefined, () => { throw new Error('not known'); });
        expect((await call('task.fanout.start' as RpcMethod, token)).ok).toBe(false);
      } finally {
        revokeCommanderToken(token);
      }
    });
  });

  it('the same bot in an owner turn is not gated by it', async () => {
    tracker(() => item({ kind: 'human', text: 'hi', source: 'desktop' }));
    const token = mintBotToken(VERIFIER);
    try {
      expect(await call('memory.update', token)).toMatchObject({ ok: true });
    } finally {
      revokeCommanderToken(token);
    }
  });
});
