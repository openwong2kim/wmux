/**
 * channelLocal.handler — renderer-only channel-mutation IPC (D5).
 *
 * The in-app channels UI (create + composer post) has no senderPtyId, so the
 * pipe-facing a2a.channel handler would fail it closed. This handler is
 * reachable ONLY from the renderer (an ipcMain.handle channel, unreachable from
 * the pipe), so it trusts the renderer-supplied verifiedWorkspaceId and
 * forwards to the daemon.
 *
 * The security property under test: this renderer-trusted path is a POSITIVE
 * allow-list of the five channel-mutating methods — it can NEVER be used to
 * invoke an arbitrary RPC (that would turn it into a general renderer→daemon
 * bypass of the enforcer), and it strips any caller-supplied senderPtyId so the
 * daemon never sees a forged anchor on this path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { teardownMock } = vi.hoisted(() => ({
  teardownMock: vi.fn<(workspaceId?: string, opts?: unknown) => Promise<unknown>>(async () => ({
    workspaceId: 'ws-target',
    workCleared: false,
    workArchived: false,
    strandedWork: null,
    autonomyDeleted: false,
    decisionCleared: false,
  })),
}));

vi.mock('../../../deck/deckWorkspaceTeardown', () => ({
  teardownWorkspaceDeckState: (workspaceId: string, opts?: unknown) => teardownMock(workspaceId, opts),
  surfaceStrandedWork: vi.fn(),
}));

const recordTaskStateMock = vi.fn(async () => undefined);
vi.mock('../../../workLink/a2aProducer', () => ({
  recordTaskState: (...args: unknown[]) => recordTaskStateMock(...(args as [])),
}));

vi.mock('electron', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, __handlers: handlers };
});

import * as electron from 'electron';
import { registerChannelLocalHandlers } from '../channelLocal.handler';
import { setWorkspaceRepoStore, type WorkspaceRepoStore } from '../../../factory/workspaceRepos';
import { IPC } from '../../../../shared/constants';
import type { DaemonClient } from '../../../DaemonClient';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initTaskSupervisorGrant, TASK_SUPERVISOR_FILE } from '../../../a2a/taskSupervisorGrant';

const handlers = (electron as unknown as { __handlers: Map<string, (...a: unknown[]) => unknown> }).__handlers;

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

const fakeEvent = {} as Electron.IpcMainInvokeEvent;

let rpc: ReturnType<typeof vi.fn>;
let cleanup: (() => void) | null = null;

/** A minimal DaemonClient stub exposing the single `rpc` method this handler
 *  uses. `connected` toggles the disconnected-path test. */
function installHandler(connected = true): void {
  rpc = vi.fn(async (method: string, params: Record<string, unknown>) => ({ ok: true, echo: { method, params } }));
  const dc = connected ? ({ rpc } as unknown as DaemonClient) : null;
  cleanup = registerChannelLocalHandlers(() => dc);
}

beforeEach(() => {
  handlers.clear();
  teardownMock.mockClear();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('channelLocal.handler — CHANNEL_MUTATE_LOCAL', () => {
  it('forwards a mutating method to the daemon with the renderer workspace stamped', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    const result = await handler(fakeEvent, 'a2a.channel.post', {
      channelId: 'ch-1',
      text: 'hi',
      sender: { workspaceId: 'ws-ceo', memberId: 'local-ui', memberName: 'local-ui' },
      verifiedWorkspaceId: '  ws-ceo  ',
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    const [method, params] = rpc.mock.calls[0];
    expect(method).toBe('a2a.channel.post');
    // Trimmed + stamped.
    expect((params as Record<string, unknown>).verifiedWorkspaceId).toBe('ws-ceo');
    expect(result).toMatchObject({ ok: true });
  });

  it('accepts all mutating methods (create/post/join/leave/archive/invite/kick/ack)', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    for (const method of [
      'a2a.channel.create',
      'a2a.channel.post',
      'a2a.channel.join',
      'a2a.channel.leave',
      'a2a.channel.archive',
      'a2a.channel.invite',
      // kick is HUMANS-ONLY: it is allow-listed HERE (renderer IPC, pipe-unreachable)
      // and deliberately absent from the a2a.channel.* pipe router, so only a human
      // in the first-party GUI can eject another member.
      'a2a.channel.kick',
      'a2a.channel.ack',
      // shared nudge ledger (2a-2): renderer-only for the same reason as kick —
      // a forgeable pipe caller could suppress another member's re-nudges.
      'a2a.channel.nudgeRecorded',
      // operator-join (§2.1/§2.2): operatorJoin (self-join a private room) +
      // operatorList (discovery) ride THIS renderer-only allow-list and are
      // deliberately absent from the pipe router — same humans-only stance as kick.
      'a2a.channel.operatorJoin',
      'a2a.channel.operatorList',
      'a2a.channel.trash',
      'a2a.channel.restore',
      'a2a.channel.destroy',
      // task.mission.close is not a channel method, but it is a humans-only
      // renderer action with no PTY behind it: on the pipe router it is
      // registered `mutating`, so a renderer call fails closed 100% of the time.
      'task.mission.close',
    ]) {
      rpc.mockClear();
      const r = await handler(fakeEvent, method, { verifiedWorkspaceId: 'ws-ceo' });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(r).toMatchObject({ ok: true });
    }
  });

  it('REJECTS a non-channel RPC (cannot become a general daemon bypass)', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    for (const method of ['pty.create', 'a2a.task.send', 'session.save', 'daemon.inbox.poll']) {
      const r = await handler(fakeEvent, method, { verifiedWorkspaceId: 'ws-ceo' });
      expect(r).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('REJECTS channel READ methods (only mutating methods ride this path)', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    for (const method of ['a2a.channel.list', 'a2a.channel.get', 'a2a.channel.getMessages', 'a2a.channel.getMembers']) {
      const r = await handler(fakeEvent, method, { verifiedWorkspaceId: 'ws-ceo' });
      expect(r).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('REJECTS a missing / empty / non-string verifiedWorkspaceId without calling the daemon', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    for (const params of [
      { channelId: 'ch-1' }, // missing
      { verifiedWorkspaceId: '' }, // empty
      { verifiedWorkspaceId: '   ' }, // whitespace-only
      { verifiedWorkspaceId: 42 }, // non-string
    ]) {
      const r = await handler(fakeEvent, 'a2a.channel.post', params);
      expect(r).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('STRIPS any caller-supplied senderPtyId before forwarding (no forged anchor)', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    await handler(fakeEvent, 'a2a.channel.post', {
      channelId: 'ch-1',
      text: 'hi',
      verifiedWorkspaceId: 'ws-ceo',
      senderPtyId: 'pty-forged',
    });
    const [, params] = rpc.mock.calls[0];
    expect(params as Record<string, unknown>).not.toHaveProperty('senderPtyId');
  });

  it('rejects a non-object params payload', async () => {
    installHandler();
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    // No verifiedWorkspaceId can be read from a non-object, so it fails closed.
    const r = await handler(fakeEvent, 'a2a.channel.post', 'not-an-object');
    expect(r).toMatchObject({ ok: false, error: { code: 'NOT_AUTHORIZED' } });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('throws when the daemon is not connected', async () => {
    installHandler(false);
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    await expect(
      handler(fakeEvent, 'a2a.channel.post', { verifiedWorkspaceId: 'ws-ceo' }),
    ).rejects.toThrow(/[Dd]aemon/);
  });

  describe('whole-workspace purgeMembership teardown trigger', () => {
    it('records each A2A task the daemon force-failed on its work link, like any other transition', async () => {
      installHandler();
      const failed = { id: 'task-9', status: { state: 'failed', evidence: { summary: 'Receiver workspace was removed.', items: [] } } };
      rpc.mockResolvedValueOnce({ ok: true, result: { removed: 1, failedA2aTasks: [failed] } });
      recordTaskStateMock.mockClear();
      const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
      await handler(fakeEvent, 'a2a.channel.purgeMembership', { verifiedWorkspaceId: 'ws-ceo', workspaceId: 'ws-remove-me' });
      expect(recordTaskStateMock).toHaveBeenCalledWith('task-9', 'failed', undefined, failed);
    });

    it('triggers teardown exactly once on whole-workspace purge (both memberId and principalId absent)', async () => {
      installHandler();
      const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
      const res = await handler(fakeEvent, 'a2a.channel.purgeMembership', {
        verifiedWorkspaceId: 'ws-ceo',
        workspaceId: 'ws-remove-me',
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(teardownMock).toHaveBeenCalledTimes(1);
      expect(teardownMock).toHaveBeenCalledWith('ws-remove-me', expect.objectContaining({
        onStrandedWork: expect.any(Function),
      }));
      expect(res).toMatchObject({ ok: true });
    });

    it('forgets the removed workspace\'s remembered bot repository, and only on a whole-workspace purge', async () => {
      const clear = vi.fn();
      setWorkspaceRepoStore({ clear } as unknown as WorkspaceRepoStore);
      try {
        installHandler();
        const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
        await handler(fakeEvent, 'a2a.channel.purgeMembership', { verifiedWorkspaceId: 'ws-ceo', workspaceId: 'ws-remove-me', memberId: 'm-1' });
        expect(clear).not.toHaveBeenCalled();
        await handler(fakeEvent, 'a2a.channel.purgeMembership', { verifiedWorkspaceId: 'ws-ceo', workspaceId: 'ws-remove-me' });
        expect(clear).toHaveBeenCalledWith('ws-remove-me');
      } finally {
        setWorkspaceRepoStore(null);
      }
    });

    it('does not trigger teardown on per-member purge with memberId', async () => {
      installHandler();
      const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
      const res = await handler(fakeEvent, 'a2a.channel.purgeMembership', {
        verifiedWorkspaceId: 'ws-ceo',
        workspaceId: 'ws-remove-me',
        memberId: 'mem-1',
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(teardownMock).not.toHaveBeenCalled();
      expect(res).toMatchObject({ ok: true });
    });

    it('does not trigger teardown on per-member purge with principalId', async () => {
      installHandler();
      const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
      const res = await handler(fakeEvent, 'a2a.channel.purgeMembership', {
        verifiedWorkspaceId: 'ws-ceo',
        workspaceId: 'ws-remove-me',
        principalId: 'prin-1',
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(teardownMock).not.toHaveBeenCalled();
      expect(res).toMatchObject({ ok: true });
    });

    it('returns daemon result even when teardown throws (teardown failure does not change RPC result)', async () => {
      installHandler();
      teardownMock.mockRejectedValueOnce(new Error('Teardown store exploded!'));
      const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
      const res = await handler(fakeEvent, 'a2a.channel.purgeMembership', {
        verifiedWorkspaceId: 'ws-ceo',
        workspaceId: 'ws-remove-me',
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(teardownMock).toHaveBeenCalledTimes(1);
      expect(res).toMatchObject({ ok: true });
    });
  });
});

describe('channelLocal.handler — removing a workspace ends its task supervisor grant', () => {
  const sealing = {
    state: () => 'ok' as const,
    encrypt: (plain: string) => Buffer.from(`S:${plain}`),
    decrypt: (cipher: Buffer) => cipher.toString().slice(2),
  };
  let dir: string;

  async function grantFor(workspaceId: string) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-supervisor-ch-'));
    const store = initTaskSupervisorGrant({
      dir,
      crypto: sealing,
      send: async () => undefined,
      notify: () => undefined,
      wait: () => new Promise<void>(() => undefined),
    });
    expect((await store.set(workspaceId)).ok).toBe(true);
    return store;
  }

  const storedGrant = () => JSON.parse(fs.readFileSync(path.join(dir, TASK_SUPERVISOR_FILE), 'utf8')).grant;

  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('ends the grant in memory and on disk with no daemon', async () => {
    const store = await grantFor('ws-remove-me');
    installHandler(false);
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    await expect(handler(fakeEvent, 'a2a.channel.purgeMembership', { verifiedWorkspaceId: 'ws-ceo', workspaceId: 'ws-remove-me' })).rejects.toThrow();
    expect(store.get()).toBeNull();
    expect(storedGrant()).toBeNull();
  });

  it('ends the grant in memory and on disk when the purge call fails', async () => {
    const store = await grantFor('ws-remove-me');
    installHandler();
    rpc.mockRejectedValueOnce(new Error('purge failed'));
    const handler = getHandler(IPC.CHANNEL_MUTATE_LOCAL);
    await expect(handler(fakeEvent, 'a2a.channel.purgeMembership', { verifiedWorkspaceId: 'ws-ceo', workspaceId: 'ws-remove-me' })).rejects.toThrow();
    expect(store.get()).toBeNull();
    expect(storedGrant()).toBeNull();
  });
});
