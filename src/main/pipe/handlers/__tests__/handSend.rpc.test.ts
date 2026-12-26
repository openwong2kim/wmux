// bot.paneSend wiring: which wakes may drive, what the owner's window grant
// reads from main (not from the request), who reaches the RPC, and that the
// grant IPC answers the main window only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as connectorStore from '../../../factory/connectorStore';
import { __resetAppPanesForTesting, appsNotOf, noteAppPane } from '../../../connectors/appPanes';

const h = vi.hoisted(() => ({
  wake: null as null | { reason: { kind: string; routineId?: string } },
  wakeTainted: false,
  signedIn: false,
  heldForWake: false,
  ownerWords: false,
  routineAuthor: undefined as undefined | 'owner',
  handlers: new Map<string, (e: unknown, req: unknown) => Promise<unknown>>(),
  mainSender: true,
  factoryOn: true,
  keys: [] as string[] | null,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (c: string, fn: (e: unknown, req: unknown) => Promise<unknown>) => h.handlers.set(c, fn),
    removeHandler: (c: string) => h.handlers.delete(c),
  },
}));
vi.mock('../../../ipc/mainWindowSender', () => ({ isMainWindowSender: () => h.mainSender }));
vi.mock('../../../factory/wakeQueue', () => ({ currentWakeItem: () => h.wake }));
vi.mock('../../../factory/wakeTaint', () => ({ runningWakeTainted: () => h.wakeTainted, conversationHoldsBoth: () => null }));
vi.mock('../../../factory/conversationMarks', () => ({
  conversationSignedIn: () => h.signedIn || h.heldForWake,
  conversationMarks: () => ({ tainted: h.signedIn, signedIn: h.signedIn }),
  signedInHeldForWake: () => h.heldForWake,
  conversationTainted: () => false,
  setHandReadHooks: () => undefined,
  noteMarkRefusal: () => undefined,
}));
vi.mock('../../../factory/routines', () => ({ getRoutineStore: () => ({ get: () => ({ author: h.routineAuthor }) }) }));
vi.mock('../routine.rpc', () => ({ turnOnOwnerWords: () => h.ownerWords }));
vi.mock('../../../factory/factorySettings', () => ({ getFactorySettings: () => ({ enabled: h.factoryOn }), onFactorySettingsChanged: () => () => undefined }));
vi.mock('../../../factory/botStore', () => ({ getBotStore: () => ({ get: (id: string) => (id === 'bot-0a1b2c3d' ? { id, name: 'B', enabled: true } : null) }) }));

vi.mock('../../../factory/keyPanes', () => ({ askingKeysOf: async () => h.keys }));

import { BOT_HAND_IPC, PANE_SEND_RPC } from '../../../../shared/botHand';
import { __resetHandForTesting, getHandGrants, getHandReads } from '../../../factory/handGrants';
import { __resetHandSendForTesting, deliverHandSend, type HandSendPorts } from '../../../factory/handSend';
import { checkFromWindow, grantFromWindow, handChangeReporter, handLine, handWakeVerdict, paneBypassVerdict, registerHandIpc, registerHandSendRpc } from '../handSend.rpc';

const BOT = 'bot-0a1b2c3d';

beforeEach(() => {
  __resetHandForTesting();
  Object.assign(h, { wake: { reason: { kind: 'human' } }, wakeTainted: false, signedIn: false, heldForWake: false, ownerWords: true, routineAuthor: undefined, mainSender: true, factoryOn: true, keys: [] });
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

describe('handWakeVerdict after a handed read of a signed-in task\'s pane', () => {
  it('leaves Drive to the read rule when only handed reads marked the conversation', () => {
    getHandReads().startFresh(BOT);
    getHandReads().note(BOT, 'pty-api', { handed: true, taintedNow: false });
    h.signedIn = true;
    expect(handWakeVerdict(BOT)).toEqual({ ok: true });
    // Something else marked it too, or the running wake may carry a signed-in
    // task's data: refused.
    h.heldForWake = true;
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'tainted' });
    h.heldForWake = false;
    getHandReads().noteOtherTaint(BOT);
    expect(handWakeVerdict(BOT)).toMatchObject({ ok: false, code: 'tainted' });
  });
});

describe('a hand send after a handed read of a signed-in task\'s pane', () => {
  afterEach(() => __resetHandSendForTesting());
  function sendRig() {
    getHandGrants().grant(
      { botId: BOT, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level: 'drive' }, { ptyId: 'pty-web', level: 'drive' }], until: Date.now() + 30 * 60_000 },
      (id) => ({ live: true, incarnationId: `inc-${id}`, tag: id === 'pty-api' ? 'api' : 'web' }),
    );
    getHandReads().startFresh(BOT);
    // The bot read #api, the worker of a task that used a signed-in connection.
    getHandReads().note(BOT, 'pty-api', { handed: true, taintedNow: false });
    h.signedIn = true;
    const ports: HandSendPorts = {
      grants: getHandGrants(),
      reads: getHandReads(),
      botName: () => 'Release helper',
      refusal: () => null,
      wake: handWakeVerdict,
      wakeId: () => 'w-1',
      conversationTainted: () => true,
      holdsBoth: () => false,
      approvalPress: () => false,
      bypass: async () => false,
      // As after a restart of wmux, which no longer knows of its app.
      apps: () => [],
      askingKeys: async () => [],
      mayUseKeys: () => false,
      paneWorkspace: async () => 'ws-dev',
      submit: vi.fn(async () => ({ ok: true }) as never),
    };
    return ports;
  }

  it('goes to the pane that was read', async () => {
    expect(await deliverHandSend(sendRig(), BOT, { pane: '#api', text: 'run the tests' })).toEqual({ ok: true });
  });

  it('is refused for another pane', async () => {
    expect(await deliverHandSend(sendRig(), BOT, { pane: '#web', text: 'run the tests' })).toMatchObject({ ok: false, code: 'read_other_pane' });
  });
});

describe('grantFromWindow', () => {
  const deps = (owner: string | null, agent: { agentName?: string; incarnationId?: string } | null) => ({
    resolvePtyWorkspace: async () => owner,
    // The daemon lists the pane (launched without bypass) and gives no presence answer.
    getDaemonClient: () => ({
      isConnected: true,
      getAgentState: async () => agent,
      rpc: async (m: string) => { if (m === 'daemon.listSessions') return [{ id: 'pty-api' }]; throw new Error('no presence'); },
    }) as never,
  });
  const req = { botId: BOT, workspaceId: 'ws-dev', panes: [{ ptyId: 'pty-api', level: 'drive', tag: '#api' }], until: Date.now() + 30 * 60_000 };

  it('records the agent session main reads now and the tag', async () => {
    const res = await grantFromWindow(req, deps('ws-dev', { agentName: 'claude', incarnationId: 'inc-7' }));
    expect(res).toMatchObject({ ok: true, grant: { panes: [{ ptyId: 'pty-api', level: 'drive', tag: 'api', incarnationId: 'inc-7' }] } });
  });

  it('refuses while bots are off, and for a bot that does not exist', async () => {
    const agent = { agentName: 'claude', incarnationId: 'inc-7' };
    h.factoryOn = false;
    expect(await grantFromWindow(req, deps('ws-dev', agent))).toMatchObject({ ok: false, code: 'not_authorized' });
    h.factoryOn = true;
    expect(await grantFromWindow({ ...req, botId: 'bot-ffffffff' }, deps('ws-dev', agent))).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a Stop while the panes are looked up refuses the grant', async () => {
    const slow = {
      ...deps('ws-dev', { agentName: 'claude', incarnationId: 'inc-7' }),
      resolvePtyWorkspace: async () => { getHandGrants().endBot(BOT, 'bot_off'); return 'ws-dev'; },
    };
    expect(await grantFromWindow(req, slow)).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(getHandGrants().list()).toEqual([]);
  });

  it('refuses a pane that is not in the named workspace', async () => {
    expect(await grantFromWindow(req, deps('ws-other', { agentName: 'claude', incarnationId: 'inc-7' }))).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a pane with no agent is handed to read only; Drive on it is refused', async () => {
    const shell = deps('ws-dev', { agentName: undefined, incarnationId: 'inc-sh' });
    const watch = await grantFromWindow({ ...req, panes: [{ ptyId: 'pty-api', level: 'watch' }] }, shell);
    expect(watch.ok && watch.grant.panes[0].incarnationId).toBe(undefined);
    __resetHandForTesting();
    expect(await grantFromWindow(req, shell)).toMatchObject({ ok: false, code: 'drive_refused' });
  });

  it('Drive is refused for a confirmed bypass or a pointer-only agent, and where the launch could not be checked (Watch stays open)', async () => {
    const withDaemon = (rows: unknown, presence: unknown) => ({
      resolvePtyWorkspace: async () => 'ws-dev',
      getDaemonClient: () => ({
        isConnected: true,
        getAgentState: async () => ({ agentName: 'claude', incarnationId: 'inc-7' }),
        rpc: async (m: string) => (m === 'daemon.listSessions' ? rows : presence),
      }) as never,
    });
    const full = { tier: 'process', slug: 'claude', input: 'full', bracketedPaste: true };
    expect(await grantFromWindow(req, withDaemon([{ id: 'pty-api', liveClaudeBypass: true }], full))).toMatchObject({ ok: false, code: 'drive_refused' });
    expect(await grantFromWindow(req, withDaemon([{ id: 'pty-api' }], { ...full, input: 'pointer' }))).toMatchObject({ ok: false, code: 'drive_refused' });
    // Its agent can use an app the bot does not have: to read only.
    noteAppPane('pty-api', [{ id: 'con-0000000a', name: 'mail' }]);
    expect(await checkFromWindow({ workspaceId: 'ws-dev', ptyIds: ['pty-api'], botId: BOT }, withDaemon([{ id: 'pty-api' }], full))).toMatchObject({ panes: [{ canDrive: false, noDrive: 'app', apps: ['mail'] }] });
    expect(await grantFromWindow(req, withDaemon([{ id: 'pty-api' }], full))).toMatchObject({ ok: false, code: 'drive_refused' });
    expect((await grantFromWindow({ ...req, panes: req.panes.map((p) => ({ ...p, level: 'watch' })) }, withDaemon([{ id: 'pty-api' }], full))).ok).toBe(true);
    // A bot that has it itself loses nothing by it, until it is taken from it.
    const mine = vi.spyOn(connectorStore, 'getConnectorStore').mockReturnValue({ forBot: (b: string) => (b === BOT ? [{ id: 'con-0000000a' }] : []) } as never);
    __resetHandForTesting();
    expect((await grantFromWindow(req, withDaemon([{ id: 'pty-api' }], full))).ok).toBe(true);
    expect([appsNotOf('pty-api', BOT), appsNotOf('pty-api', 'bot-0000000b')]).toEqual([[], ['mail']]);
    mine.mockRestore();
    __resetAppPanesForTesting();
    __resetHandForTesting();
    // It holds a key that asks the owner first, or that cannot be read: to read only.
    for (const [keys, noDrive] of [[['NPM_TOKEN'], 'key'], [null, 'unchecked']] as const) {
      h.keys = keys && [...keys];
      expect(await checkFromWindow({ workspaceId: 'ws-dev', ptyIds: ['pty-api'], botId: BOT }, withDaemon([{ id: 'pty-api' }], full))).toEqual({ ok: true, panes: [{ ptyId: 'pty-api', live: true, canDrive: false, noDrive, ...(keys ? { keys } : {}) }] });
      expect(await grantFromWindow(req, withDaemon([{ id: 'pty-api' }], full))).toMatchObject({ ok: false, code: 'drive_refused' });
    }
    expect((await grantFromWindow({ ...req, panes: req.panes.map((p) => ({ ...p, level: 'watch' })) }, withDaemon([{ id: 'pty-api' }], full))).ok).toBe(true);
    h.keys = [];
    __resetHandForTesting();
    // A passing "none" (a busy composer) is not pointer-only.
    expect((await grantFromWindow(req, withDaemon([{ id: 'pty-api' }], { tier: 'none', reason: 'composer-busy' }))).ok).toBe(true);
    __resetHandForTesting();
    const checked = await checkFromWindow({ workspaceId: 'ws-dev', ptyIds: ['pty-api'] }, withDaemon(new Error('x'), full));
    expect(checked).toEqual({ ok: true, panes: [{ ptyId: 'pty-api', live: true, canDrive: false, noDrive: 'unchecked' }] });
    // The grant applies the same rule: unreachable daemon, or no row for the pane.
    expect(await grantFromWindow(req, withDaemon(new Error('x'), full))).toMatchObject({ ok: false, code: 'drive_refused' });
    expect(await grantFromWindow(req, withDaemon([], full))).toMatchObject({ ok: false, code: 'drive_refused' });
    expect((await grantFromWindow({ ...req, panes: req.panes.map((p) => ({ ...p, level: 'watch' })) }, withDaemon(new Error('x'), full))).ok).toBe(true);
    __resetHandForTesting();
    const shell = await checkFromWindow({ workspaceId: 'ws-dev', ptyIds: ['pty-api'] }, deps('ws-dev', { agentName: undefined, incarnationId: 'i' }));
    expect(shell).toEqual({ ok: true, panes: [{ ptyId: 'pty-api', live: true, canDrive: false, noDrive: 'no_agent' }] });
    const other = await checkFromWindow({ workspaceId: 'ws-dev', ptyIds: ['pty-api'] }, deps('ws-x', { agentName: 'claude', incarnationId: 'i' }));
    expect(other.ok && other.panes[0].live).toBe(false);
  });

  it('refuses when a pane\'s agent could not be read (not the same as no agent)', async () => {
    expect(await grantFromWindow(req, deps('ws-dev', null))).toMatchObject({ ok: false, code: 'not_found' });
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

describe('paneBypassVerdict', () => {
  const dc = (reply: unknown) => ({ isConnected: true, rpc: async () => { if (reply instanceof Error) throw reply; return reply; } });
  it('answers only from the daemon\'s row for the pane; anything else is unknown', async () => {
    expect(await paneBypassVerdict('pty-a', dc({ sessions: [{ id: 'pty-a', liveClaudeBypass: true }] }))).toBe(true);
    expect(await paneBypassVerdict('pty-a', dc([{ id: 'pty-a' }]))).toBe(false);
    expect(await paneBypassVerdict('pty-a', dc([{ id: 'pty-b', liveClaudeBypass: true }]))).toBe('unknown');
    expect(await paneBypassVerdict('pty-a', dc(new Error('down')))).toBe('unknown');
    expect(await paneBypassVerdict('pty-a', null)).toBe('unknown');
    expect(await paneBypassVerdict('pty-a', { isConnected: false, rpc: async () => [] })).toBe('unknown');
  });
});

describe('handChangeReporter', () => {
  it('pushes every change and posts a 1:1 line only when a hand-off is made or ends, naming the panes', () => {
    const sent: unknown[] = [];
    const posted: string[] = [];
    const drives: boolean[] = [];
    const report = handChangeReporter({ send: (p) => sent.push(p), post: (_b, l, d) => { posted.push(l); drives.push(d); } });
    const until = new Date(2026, 11, 9, 15, 0).getTime();
    const grant = { grantId: 'g-1', botId: BOT, workspaceId: 'ws', createdAt: 0, until, log: [], panes: [{ ptyId: 'p1', level: 'drive' as const, tag: 'api' }, { ptyId: 'p2', level: 'watch' as const }] };
    report(BOT, grant, { kind: 'granted' });
    report(BOT, grant, { kind: 'logged' });
    report(BOT, grant, { kind: 'extended' });
    report(BOT, { ...grant, panes: [grant.panes[1]] }, { kind: 'ended', reason: 'agent_changed', ptyIds: ['p1'] });
    report(BOT, null, { kind: 'ended', reason: 'taken_back', ptyIds: ['p2'] });
    expect(sent).toHaveLength(5);
    expect(sent[0]).toEqual({ type: 'hands-changed', botId: BOT });
    expect(posted).toEqual([
      'You handed it #api (can type), a pane (can read), until 15:00.',
      'You gave it more time with #api, a pane, until 15:00.',
      '#api is yours again: the agent in it changed.',
      'a pane is yours again: you took it back.',
    ]);
    // The last one it could only read.
    expect(drives).toEqual([true, true, true, false]);
    expect(handLine(grant, { kind: 'logged' }, [])).toBeNull();
  });
});
