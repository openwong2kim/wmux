// bot.paneSend wiring: which wakes may drive, what the owner's window grant
// reads from main (not from the request), who reaches the RPC, and that the
// grant IPC answers the main window only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  wake: null as null | { reason: { kind: string; routineId?: string } },
  wakeTainted: false,
  signedIn: false,
  ownerWords: false,
  routineAuthor: undefined as undefined | 'owner',
  handlers: new Map<string, (e: unknown, req: unknown) => Promise<unknown>>(),
  mainSender: true,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (c: string, fn: (e: unknown, req: unknown) => Promise<unknown>) => h.handlers.set(c, fn),
    removeHandler: (c: string) => h.handlers.delete(c),
  },
}));
vi.mock('../../../ipc/mainWindowSender', () => ({ isMainWindowSender: () => h.mainSender }));
vi.mock('../../../factory/wakeQueue', () => ({ currentWakeItem: () => h.wake }));
vi.mock('../../../factory/wakeTaint', () => ({ runningWakeTainted: () => h.wakeTainted }));
vi.mock('../../../factory/conversationMarks', () => ({ conversationSignedIn: () => h.signedIn, conversationTainted: () => false, setHandReadHooks: () => undefined }));
vi.mock('../../../factory/routines', () => ({ getRoutineStore: () => ({ get: () => ({ author: h.routineAuthor }) }) }));
vi.mock('../routine.rpc', () => ({ turnOnOwnerWords: () => h.ownerWords }));

import { BOT_HAND_IPC, PANE_SEND_RPC } from '../../../../shared/botHand';
import { __resetHandForTesting, getHandGrants } from '../../../factory/handGrants';
import { grantFromWindow, handWakeVerdict, registerHandIpc, registerHandSendRpc } from '../handSend.rpc';

const BOT = 'bot-0a1b2c3d';

beforeEach(() => {
  __resetHandForTesting();
  Object.assign(h, { wake: { reason: { kind: 'human' } }, wakeTainted: false, signedIn: false, ownerWords: true, routineAuthor: undefined, mainSender: true });
  h.handlers.clear();
});
afterEach(() => __resetHandForTesting());

describe('handWakeVerdict', () => {
  it('lets the owner\'s clean words drive', () => {
    expect(handWakeVerdict(BOT)).toEqual({ ok: true });
  });

  it('refuses no wake, a tainted or signed-in wake, a timer or a bot-written routine', () => {
    h.wake = null;
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'not_owner_words' });
    h.wake = { reason: { kind: 'human' } };
    h.wakeTainted = true;
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'tainted' });
    h.wakeTainted = false;
    h.signedIn = true;
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'tainted' });
    h.signedIn = false;
    h.ownerWords = false;
    h.wake = { reason: { kind: 'timer' } };
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'not_owner_words' });
    h.wake = { reason: { kind: 'routine', routineId: 'r-1' } };
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'not_owner_words' });
    h.routineAuthor = 'owner';
    expect(handWakeVerdict(BOT)).toEqual({ ok: true });
  });
});

describe('grantFromWindow', () => {
  const deps = (owner: string | null, agent: { agentName?: string; incarnationId?: string } | null) => ({
    resolvePtyWorkspace: async () => owner,
    getDaemonClient: () => ({ isConnected: true, getAgentState: async () => agent }) as never,
  });
  const req = { botId: BOT, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level: 'drive', tag: '#api' }], until: Date.now() + 30 * 60_000 };

  it('records the agent session main reads now and the tag', async () => {
    const res = await grantFromWindow(req, deps('ws-dev', { agentName: 'claude', incarnationId: 'inc-7' }));
    expect(res).toMatchObject({ ok: true, grant: { panes: [{ ptyId: 'pty-api', level: 'drive', tag: 'api', incarnationId: 'inc-7' }] } });
  });

  it('refuses a pane that is not in the named workspace', async () => {
    expect(await grantFromWindow(req, deps('ws-other', null))).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a pane with no agent is handed as a shell (no drive send can reach it)', async () => {
    const res = await grantFromWindow(req, deps('ws-dev', null));
    expect(res.ok && res.grant.panes[0].incarnationId).toBe(undefined);
  });
});

describe('registerHandSendRpc and the grant IPC', () => {
  it('answers only a bot', async () => {
    const handlers = new Map<string, (raw: unknown, ctx?: unknown) => Promise<unknown>>();
    registerHandSendRpc({ register: (m: string, fn: never) => handlers.set(m, fn) } as never, { ports: () => null });
    expect(await handlers.get(PANE_SEND_RPC)!({ pane: '#api', text: 'hi' }, {})).toMatchObject({ ok: false, code: 'not_authorized' });
  });

  it('refuses every hand IPC from anything but the main window', async () => {
    registerHandIpc({ getMainWindow: () => null, getDaemonClient: () => null, resolvePtyWorkspace: async () => null });
    h.mainSender = false;
    for (const c of Object.values(BOT_HAND_IPC)) {
      expect(await h.handlers.get(c)!({}, { grantId: 'x' })).toMatchObject({ ok: false, code: 'not_authorized' });
    }
    h.mainSender = true;
    expect(await h.handlers.get(BOT_HAND_IPC.list)!({}, undefined)).toEqual({ ok: true, grants: [] });
    expect(getHandGrants().list()).toEqual([]);
  });
});
