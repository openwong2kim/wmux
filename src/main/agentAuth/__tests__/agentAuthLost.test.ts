import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../notification/dispatchNotification', () => ({ dispatchNotification: vi.fn() }));
// The status funnel, reduced to what it records and sends.
const statuses = vi.hoisted(() => ({ last: new Map<string, string>(), sent: [] as unknown[] }));
vi.mock('../../ipc/handlers/metadata.handler', () => ({
  getLastBroadcastAgentStatus: (ptyId: string) => statuses.last.get(ptyId),
  broadcastMetadataUpdate: (_win: unknown, payload: { ptyId: string; agentStatus: string }) => {
    statuses.last.set(payload.ptyId, payload.agentStatus);
    statuses.sent.push(payload);
  },
}));

import { EventEmitter } from 'node:events';
import { AuthLostBoard, answerLoginState, loginProbeEnv, noteWslHomeAuth, registerAgentAuthHandlers } from '../agentAuthLost';
import { ipcMain } from 'electron';
import { dispatchNotification } from '../../notification/dispatchNotification';
import { IPC } from '../../../shared/constants';
import type { DaemonClient } from '../../DaemonClient';
import { authLostKey, parseAgentAuthLost, type AgentAuthLost, type SignedOutAccount } from '../../../shared/agentAuthLost';

/** What every client answers here unless a test says otherwise: nobody signed out from before. */
const listSignedOutAccounts = async (): Promise<SignedOutAccount[]> => [];

const lost = (over: Partial<AgentAuthLost> = {}): AgentAuthLost => ({ agent: 'claude', configDir: null, origin: 'turn', at: 1, ...over });

describe('AuthLostBoard', () => {
  it('opens one entry per agent and account however many panes report it', () => {
    const board = new AuthLostBoard();
    expect(board.report('pty-1', lost())).toBe(true);
    expect(board.report('pty-2', lost({ origin: 'start' }))).toBe(false);
    expect(board.report('pty-3', lost({ configDir: '/acc/work' }))).toBe(true);
    expect(board.report('pty-4', lost({ agent: 'codex' }))).toBe(true);
    expect(board.list().find((e) => e.key === authLostKey('claude', null))?.ptyIds).toEqual(['pty-1', 'pty-2']);
  });

  it('drops an entry when its account works again, even one no pane holds any more', () => {
    const board = new AuthLostBoard();
    // A scheduled run's refusal (no pane) and a pane that has since closed.
    board.report('', lost({ origin: 'schedule', configDir: '/acc/work' }));
    board.report('pty-1', lost());
    expect(board.forgetPane('pty-1')).toBe(true);
    expect(board.list().map((e) => e.ptyIds)).toEqual([[], []]);
    expect(board.accountWorks('codex', null)).toBe(false);
    expect(board.accountWorks('claude', null)).toBe(true);
    expect(board.accountWorks('claude', '/acc/work')).toBe(true);
    expect(board.list()).toEqual([]);
    // Signed out again later: a new entry, so a new notice.
    expect(board.report('pty-2', lost())).toBe(true);
  });
});

describe('answerLoginState', () => {
  it('clears the entry once the agent says signed in, and never probes a key the daemon did not report', async () => {
    const board = new AuthLostBoard();
    board.report('', lost({ origin: 'schedule', configDir: '/acc/work' }));
    const key = authLostKey('claude', '/acc/work');
    const probe = vi.fn(async () => false as boolean | null);
    expect(await answerLoginState(board, key, probe)).toEqual({ known: true, signedIn: false, cleared: false });
    expect(board.list()).toHaveLength(1);
    probe.mockResolvedValueOnce(true);
    expect(await answerLoginState(board, key, probe)).toEqual({ known: true, signedIn: true, cleared: true });
    expect(board.list()).toEqual([]);
    expect(await answerLoginState(board, 'claude:/etc', probe)).toEqual({ known: false });
    expect(await answerLoginState(board, 42, probe)).toEqual({ known: false });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('answerLoginState for a WSL account home', () => {
  it('does not ask the Windows status, so the wait ends on the pane\'s own report or times out', async () => {
    const board = new AuthLostBoard();
    const lost: AgentAuthLost = { agent: 'claude', configDir: 'wsl:Ubuntu:C:\\acc\\work', origin: 'turn', at: 1 };
    board.report('pty-1', lost);
    const key = authLostKey('claude', lost.configDir);
    const probe = vi.fn(async () => true);
    expect(await answerLoginState(board, key, probe)).toEqual({ known: true, signedIn: null, cleared: false });
    expect(probe).not.toHaveBeenCalled();
    board.accountWorks('claude', lost.configDir);
    expect(await answerLoginState(board, key, probe)).toEqual({ known: true, signedIn: null, cleared: false });
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('answerLoginState generations', () => {
  it('keeps a loss reported while the status check ran, even when that check said signed in', async () => {
    const board = new AuthLostBoard();
    board.report('pty-1', lost());
    const key = authLostKey('claude', null);
    const answer = await answerLoginState(board, key, async () => {
      board.report('pty-2', lost());
      return true;
    });
    // Not a yes any more: whoever waits on it asks again.
    expect(answer).toEqual({ known: true, signedIn: null, cleared: false });
    expect(board.list()).toHaveLength(1);
  });
});

describe('loginProbeEnv', () => {
  it("names the entry's account on a copy, and takes an inherited one out for the default account", () => {
    const base = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited' };
    expect(loginProbeEnv({ agent: 'claude', configDir: '/acc/work' }, base)).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/acc/work' });
    expect(loginProbeEnv({ agent: 'claude', configDir: null }, base)).toEqual({ PATH: '/bin' });
    expect(loginProbeEnv({ agent: 'codex', configDir: '/acc/cx' }, base)).toEqual({ ...base, CODEX_HOME: '/acc/cx' });
    expect(base).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited' });
  });
});

describe('parseAgentAuthLost', () => {
  it('keeps a well-formed report and refuses anything else', () => {
    expect(parseAgentAuthLost({ agent: 'codex', configDir: '/acc/x', origin: 'start', providerCode: 'unauthorized', at: 5 }))
      .toEqual({ agent: 'codex', configDir: '/acc/x', origin: 'start', providerCode: 'unauthorized', at: 5 });
    expect(parseAgentAuthLost({ agent: 'grok', configDir: null, origin: 'turn', at: 1 })).toBeNull();
    expect(parseAgentAuthLost({ agent: 'claude', configDir: '', origin: 'turn', at: 1 })).toBeNull();
    expect(parseAgentAuthLost({ agent: 'claude', configDir: null, origin: 'other', at: 1 })).toBeNull();
    expect(parseAgentAuthLost({ agent: 'claude', configDir: null, origin: 'turn', providerCode: 'a b', at: 1 })).not.toHaveProperty('providerCode');
  });
});

describe('registerAgentAuthHandlers across a daemon reconnect', () => {
  it('keeps a loss seen before the reconnect and hands it to the renderer again', () => {
    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as import('electron').BrowserWindow;
    const first = Object.assign(new EventEmitter(), { listSignedOutAccounts });
    const cleanup = registerAgentAuthHandlers(first as unknown as DaemonClient, () => win);
    first.emit('agent:authLost', { sessionId: 'pty-1', lost: lost() });
    cleanup();
    send.mockClear();
    // registerAllHandlers runs again with the reconnected client.
    const second = Object.assign(new EventEmitter(), { listSignedOutAccounts });
    const cleanupAgain = registerAgentAuthHandlers(second as unknown as DaemonClient, () => win);
    expect(send).toHaveBeenCalledWith('agentAuth:lostChanged', [expect.objectContaining({ key: authLostKey('claude', null), ptyIds: ['pty-1'] })]);
    // The account works again on the new connection: the same entry goes.
    second.emit('agent:authLost', { sessionId: '', works: { agent: 'claude', configDir: null } });
    expect(send).toHaveBeenLastCalledWith('agentAuth:lostChanged', []);
    cleanupAgain();
  });
});

describe('the panes still signed out when the app starts', () => {
  const work: SignedOutAccount = { agent: 'claude', configDir: '/acc/work', sessionIds: ['pty-1', 'pty-2'] };
  const other: SignedOutAccount = { agent: 'codex', configDir: null, sessionIds: ['pty-3'] };
  /** The app on a fresh board, its question to the daemon out until `answer`. */
  const start = () => {
    vi.mocked(dispatchNotification).mockClear();
    vi.mocked(ipcMain.handle).mockClear();
    statuses.last.clear();
    statuses.sent.length = 0;
    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as import('electron').BrowserWindow;
    let answer: (accounts: SignedOutAccount[]) => void = () => undefined;
    const listSignedOutAccounts = vi.fn(() => new Promise<SignedOutAccount[]>((resolve) => { answer = resolve; }));
    // What the daemon says of each pane; anything not named here is idle.
    const states: Record<string, string> = {};
    const getAgentState = vi.fn(async (id: string) => ({ agentStatus: states[id] ?? 'idle', agentName: 'Claude Code' }));
    const client = Object.assign(new EventEmitter(), { listSignedOutAccounts, getAgentState });
    const board = new AuthLostBoard();
    const cleanup = registerAgentAuthHandlers(client as unknown as DaemonClient, () => win, { board });
    const mount = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.AGENT_AUTH_LOST_LIST)?.[1];
    send.mockClear();
    return {
      client, board, send, cleanup, listSignedOutAccounts, getAgentState, states,
      /** The window asks for the list, as it does when it mounts. */
      mount: () => mount?.({} as Electron.IpcMainInvokeEvent),
      answer: async (accounts: SignedOutAccount[]) => { answer(accounts); for (let i = 0; i < 10; i++) await Promise.resolve(); },
    };
  };

  it('come back to the board and the window, with no second notification', async () => {
    const { board, send, answer, cleanup, listSignedOutAccounts } = start();
    await answer([work, other]);
    expect(listSignedOutAccounts).toHaveBeenCalledTimes(1);
    expect(board.list().map((e) => [e.key, e.ptyIds])).toEqual([['claude:/acc/work', ['pty-1', 'pty-2']], ['codex:', ['pty-3']]]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(IPC.AGENT_AUTH_LOST_CHANGED, board.list());
    expect(dispatchNotification).not.toHaveBeenCalled();
    // [Sign in again] can be asked about a restored account.
    expect(board.account('claude:/acc/work')).toBeDefined();
    cleanup();
  });

  it('an account that works again while the question is out stays cleared', async () => {
    const { client, board, answer, cleanup } = start();
    client.emit('agent:authLost', { sessionId: '', works: { agent: 'claude', configDir: '/acc/work' } });
    await answer([work, other]);
    expect(board.list().map((e) => e.key)).toEqual(['codex:']);
    cleanup();
  });

  it('a pane that closes or is lost meanwhile counts too', async () => {
    const { client, board, answer, cleanup } = start();
    client.emit('session:destroyed', { sessionId: 'pty-3' });
    client.emit('session:died', { sessionId: 'pty-1' });
    client.emit('agent:authLost', { sessionId: 'pty-9', lost: lost({ configDir: '/acc/work' }) });
    await answer([work, other]);
    expect(board.list().map((e) => [e.key, e.ptyIds])).toEqual([['claude:/acc/work', ['pty-9', 'pty-2']]]);
    expect(dispatchNotification).toHaveBeenCalledTimes(1); // the live loss, not the restored one
    cleanup();
  });

  const mark = (ptyId: string) => ({ ptyId, agentStatus: 'error', agentName: 'Claude Code' });

  it('get their failed turn\'s error mark back, again when the window mounts, and nothing but an error', async () => {
    const { states, answer, mount, cleanup } = start();
    Object.assign(states, { 'pty-1': 'error', 'pty-2': 'complete' }); // pty-3 only started signed out
    await answer([work, other]);
    expect(statuses.sent).toEqual([mark('pty-1')]);
    mount();
    expect(statuses.sent).toEqual([mark('pty-1'), mark('pty-1')]);
    expect(dispatchNotification).not.toHaveBeenCalled();
    cleanup();
  });

  it('a live status is never overwritten by the restored mark', async () => {
    const { states, answer, mount, cleanup } = start();
    Object.assign(states, { 'pty-1': 'error', 'pty-2': 'error' });
    statuses.last.set('pty-1', 'running'); // before the answer
    await answer([work]);
    expect(statuses.sent).toEqual([mark('pty-2')]);
    statuses.last.set('pty-2', 'running'); // before the window mounts
    mount();
    expect(statuses.sent).toEqual([mark('pty-2')]);
    cleanup();
  });

  it('an account that works again or a pane that closes takes the mark with it', async () => {
    const { client, states, getAgentState, answer, mount, cleanup } = start();
    Object.assign(states, { 'pty-1': 'error', 'pty-2': 'error', 'pty-3': 'error' });
    // Codex works again while its pane's state is being read.
    getAgentState.mockImplementation(async (id) => {
      if (id === 'pty-3') client.emit('agent:authLost', { sessionId: '', works: { agent: 'codex', configDir: null } });
      return { agentStatus: 'error', agentName: 'Claude Code' };
    });
    await answer([work, other]);
    expect(statuses.sent).toEqual([mark('pty-1'), mark('pty-2')]);
    client.emit('session:died', { sessionId: 'pty-1' });
    mount();
    expect(statuses.sent).toEqual([mark('pty-1'), mark('pty-2'), mark('pty-2')]);
    cleanup();
  });

  it('a daemon with nothing to tell changes nothing', async () => {
    const { board, send, answer, cleanup } = start();
    await answer([]);
    expect(board.list()).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    cleanup();
  });
});

describe('[Sign in again] seen signed in', () => {
  const setup = (board: AuthLostBoard) => {
    const handle = vi.mocked(ipcMain.handle);
    handle.mockClear();
    const noteAgentSignedIn = vi.fn(async () => true);
    const client = Object.assign(new EventEmitter(), { listSignedOutAccounts, noteAgentSignedIn });
    const cleanup = registerAgentAuthHandlers(client as unknown as DaemonClient, () => null, { board, loginState: async () => true });
    const handler = handle.mock.calls.find(([channel]) => channel === IPC.AGENT_AUTH_LOGIN_STATE)?.[1];
    return { client, noteAgentSignedIn, cleanup, ask: (key: string) => handler?.({} as Electron.IpcMainInvokeEvent, key) };
  };

  it('tells the daemon which account works', async () => {
    const board = new AuthLostBoard();
    board.report('pty-1', lost({ configDir: '/acc/work' }));
    const { ask, noteAgentSignedIn, cleanup } = setup(board);
    expect(await ask(authLostKey('claude', '/acc/work'))).toEqual({ known: true, signedIn: true });
    expect(noteAgentSignedIn.mock.calls).toEqual([[{ agent: 'claude', configDir: '/acc/work' }]]);
    expect(await ask('claude:/etc')).toEqual({ known: false });
    expect(noteAgentSignedIn).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it('is no yes until the daemon took it', async () => {
    const board = new AuthLostBoard();
    board.report('pty-1', lost());
    const { ask, noteAgentSignedIn, cleanup } = setup(board);
    noteAgentSignedIn.mockResolvedValueOnce(false);
    expect(await ask(authLostKey('claude', null))).toEqual({ known: true, signedIn: null });
    expect(await ask(authLostKey('claude', null))).toEqual({ known: true, signedIn: true });
    expect(noteAgentSignedIn).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it('also when a healthy pane took the entry away first', async () => {
    const board = new AuthLostBoard();
    board.report('pty-1', lost());
    const { client, ask, noteAgentSignedIn, cleanup } = setup(board);
    client.emit('agent:authLost', { sessionId: '', works: { agent: 'claude', configDir: null } });
    expect(board.list()).toEqual([]);
    expect(await ask(authLostKey('claude', null))).toEqual({ known: true, signedIn: true });
    expect(noteAgentSignedIn).toHaveBeenCalledWith({ agent: 'claude', configDir: null });
    cleanup();
  });
});

describe('the continue setting', () => {
  it('goes to the daemon by its own call, never as a usage-limit edit', async () => {
    const handle = vi.mocked(ipcMain.handle);
    handle.mockClear();
    const setContinueAfterSignIn = vi.fn(async () => true);
    const updateUsageLimit = vi.fn(async () => true);
    const client = Object.assign(new EventEmitter(), { listSignedOutAccounts, setContinueAfterSignIn, updateUsageLimit });
    const cleanup = registerAgentAuthHandlers(client as unknown as DaemonClient, () => null, { board: new AuthLostBoard() });
    const set = handle.mock.calls.find(([channel]) => channel === IPC.AGENT_AUTH_SET_CONTINUE)?.[1];
    const event = {} as Electron.IpcMainInvokeEvent;
    const setting = { on: true, handedOn: { 'pty-1': 'tab-2' } };
    expect(await set?.(event, setting)).toEqual({ ok: true });
    for (const bad of [undefined, { on: 'yes', handedOn: {} }, { on: true }, { on: true, handedOn: { a: 1 } }]) expect(await set?.(event, bad)).toEqual({ ok: false });
    expect(setContinueAfterSignIn.mock.calls).toEqual([[setting]]);
    expect(updateUsageLimit).not.toHaveBeenCalled();
    cleanup();
  });
});

describe('noteWslHomeAuth (a WSL home\'s sign-in evidence)', () => {
  const folder = 'C:\\Users\\me\\.wmux\\accounts\\claude-b';
  const target = { distribution: 'Ubuntu', user: 'me' };
  const accounts = () => [{ id: 'B', vendor: 'claude', configDir: folder.toUpperCase() }, { id: 'C', vendor: 'claude', configDir: 'C:\\other' }];
  it('records the account its sign-in key names, in that distro as that user', () => {
    const noteAuth = vi.fn();
    noteWslHomeAuth(target, { agent: 'claude', configDir: `wsl:Ubuntu:${folder}` }, false, { accounts, state: { noteAuth } });
    expect(noteAuth).toHaveBeenCalledWith('B', target, false);
    noteWslHomeAuth(target, { agent: 'claude', configDir: `wsl:Ubuntu:${folder}` }, true, { accounts, state: { noteAuth } });
    expect(noteAuth).toHaveBeenLastCalledWith('B', target, true);
    expect(noteAuth).toHaveBeenCalledTimes(2);
  });

  it('(c) records nothing without the daemon\'s target, for another distro, a Windows folder or codex', () => {
    const noteAuth = vi.fn();
    const run = (wsl: unknown, configDir: string | null, agent = 'claude') => noteWslHomeAuth(wsl, { agent, configDir }, false, { accounts, state: { noteAuth } });
    run(undefined, `wsl:Ubuntu:${folder}`);
    run(target, `wsl:Debian:${folder}`);
    run(target, folder);
    run(target, `wsl:Ubuntu:${folder}`, 'codex');
    expect(noteAuth).not.toHaveBeenCalled();
  });
});

