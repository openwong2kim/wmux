// Unit tests for remote.handler.ts — the renderer-facing IPC surface for
// registered remote wmux web hosts and the per-pane attach/detach/write/push
// bridge. ipcMain and app are mocked (mirrors web.handler.test.ts /
// deck.handler.vendor.test.ts); RemoteHostsStore and RemoteHostClient are
// stubbed directly rather than mocked modules, since the handler takes them
// as injected deps.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { deliberateSleep } from '../../../../test-utils/waitFor';

/** The first bytes of a PNG of `width` × `height`: its signature and IHDR header. */
const pngOf = vi.hoisted(() => (width: number, height: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
});
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();
const appListeners = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => {
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcListeners.set(channel, fn);
    }),
    removeAllListeners: vi.fn((channel: string) => {
      ipcListeners.delete(channel);
    }),
  };
  const app = {
    on: vi.fn((event: string, fn: (...args: unknown[]) => unknown) => {
      appListeners.set(event, fn);
    }),
    removeListener: vi.fn((event: string) => {
      appListeners.delete(event);
    }),
  };
  // The clipboard's image, for the send-files path, as Electron hands it over.
  const clipboard = {
    has: vi.fn(async (mime: string) => mime === 'image/png'),
    read: vi.fn(async () => [{ types: ['image/png'], getType: async () => new Blob([pngOf(2, 2)]) }]),
  };
  return { ipcMain, app, clipboard };
});

import { clipboard } from 'electron';
import { registerRemoteHandlers, takeDroppedPaths } from '../remote.handler';
import { IPC } from '../../../../shared/constants';
import type { RemoteAttachmentDescriptor, RemoteHost, RemoteHostPublic, RemoteWorkspacesResponse } from '../../../../shared/remoteHosts';
import { REMOTE_POLL_INTERVAL_MS } from '../../../../shared/remoteHosts';
import type { RemoteHostClient, RemoteMetaEvent, RemoteResizeEvent, RemoteDataEvent, RemoteExitEvent, RemoteErrorEvent } from '../../../remote/RemoteHostClient';
import { RemoteUnknownWorkspaceError } from '../../../remote/RemoteHostClient';

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const fn = ipcHandlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

function getListener(channel: string): (...args: unknown[]) => unknown {
  const fn = ipcListeners.get(channel);
  if (!fn) throw new Error(`no listener for ${channel}`);
  return fn;
}

/** A minimal fake WebContents — captures send() calls and destroy listeners. */
function fakeSender(id: number) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const destroyCbs: Array<() => void> = [];
  const goneCbs: Array<() => void> = [];
  type NavCb = (e: unknown, url: string, isInPlace: boolean, isMainFrame: boolean) => void;
  const navCbs: NavCb[] = [];
  return {
    id,
    isDestroyed: vi.fn(() => false),
    send: vi.fn((channel: string, payload: unknown) => { sent.push({ channel, payload }); }),
    once: vi.fn((event: string, cb: () => void) => { if (event === 'destroyed') destroyCbs.push(cb); }),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (event === 'render-process-gone') goneCbs.push(cb as () => void);
      if (event === 'did-start-navigation') navCbs.push(cb as NavCb);
    }),
    removeListener: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (event === 'destroyed') {
        const i = destroyCbs.indexOf(cb as () => void);
        if (i !== -1) destroyCbs.splice(i, 1);
      }
      if (event === 'render-process-gone') {
        const i = goneCbs.indexOf(cb as () => void);
        if (i !== -1) goneCbs.splice(i, 1);
      }
      if (event === 'did-start-navigation') {
        const i = navCbs.indexOf(cb as NavCb);
        if (i !== -1) navCbs.splice(i, 1);
      }
    }),
    sent,
    fireDestroyed: () => destroyCbs.forEach((cb) => cb()),
    fireGone: () => goneCbs.forEach((cb) => cb()),
    fireNavigation: (isInPlace: boolean, isMainFrame: boolean) =>
      navCbs.forEach((cb) => cb({}, 'https://example.com', isInPlace, isMainFrame)),
    listenerCounts: () => ({ destroyed: destroyCbs.length, gone: goneCbs.length, nav: navCbs.length }),
  };
}

/** A fake RemoteHostClient — captures onMeta/onData/onExit callbacks so a
 *  test can push a fake event straight through the shared client wiring. */
function fakeClient(host: RemoteHost) {
  const metaCbs: Array<(e: RemoteMetaEvent) => void> = [];
  const resizeCbs: Array<(e: RemoteResizeEvent) => void> = [];
  const dataCbs: Array<(e: RemoteDataEvent) => void> = [];
  const exitCbs: Array<(e: RemoteExitEvent) => void> = [];
  const errorCbs: Array<(e: RemoteErrorEvent) => void> = [];
  let nextAttachId = 0;
  return {
    host,
    attach: vi.fn((_sessionId: string) => `attach-${host.id}-${nextAttachId++}`),
    detach: vi.fn(),
    refresh: vi.fn(),
    detachAll: vi.fn(),
    write: vi.fn(async () => undefined),
    upload: vi.fn(async () => ({ ok: true, path: '/Users/o/.wmux/uploads/phone/photo-2026-10-24T01-02-03-456Z-0123abcd.png' })),
    listWorkspaces: vi.fn(async (): Promise<RemoteWorkspacesResponse> => ({ workspaces: [] })),
    createWorkspace: vi.fn(async (): Promise<{ sessionId: string }> => ({ sessionId: 'web-1' })),
    closeSession: vi.fn(async (): Promise<void> => undefined),
    resizeSession: vi.fn(async (): Promise<{ ok: true; cols: number; rows: number }> => ({ ok: true, cols: 100, rows: 30 })),
    isAuthRejected: vi.fn(() => false),
    isInsecure: vi.fn(() => false),
    liveAttachmentCount: vi.fn(() => 0),
    onMeta: vi.fn((cb: (e: RemoteMetaEvent) => void) => { metaCbs.push(cb); }),
    onResize: vi.fn((cb: (e: RemoteResizeEvent) => void) => { resizeCbs.push(cb); }),
    onData: vi.fn((cb: (e: RemoteDataEvent) => void) => { dataCbs.push(cb); }),
    onExit: vi.fn((cb: (e: RemoteExitEvent) => void) => { exitCbs.push(cb); }),
    onError: vi.fn((cb: (e: RemoteErrorEvent) => void) => { errorCbs.push(cb); }),
    emitMeta: (e: RemoteMetaEvent) => metaCbs.forEach((cb) => cb(e)),
    emitResize: (e: RemoteResizeEvent) => resizeCbs.forEach((cb) => cb(e)),
    emitData: (e: RemoteDataEvent) => dataCbs.forEach((cb) => cb(e)),
    emitExit: (e: RemoteExitEvent) => exitCbs.forEach((cb) => cb(e)),
    emitError: (e: RemoteErrorEvent) => errorCbs.forEach((cb) => cb(e)),
  } as unknown as RemoteHostClient & {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    detachAll: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    upload: ReturnType<typeof vi.fn>;
    listWorkspaces: ReturnType<typeof vi.fn>;
    createWorkspace: ReturnType<typeof vi.fn>;
    closeSession: ReturnType<typeof vi.fn>;
    resizeSession: ReturnType<typeof vi.fn>;
    emitMeta: (e: RemoteMetaEvent) => void;
    emitResize: (e: RemoteResizeEvent) => void;
    emitData: (e: RemoteDataEvent) => void;
    emitExit: (e: RemoteExitEvent) => void;
    emitError: (e: RemoteErrorEvent) => void;
  };
}

/** A minimal fake RemoteHostsStore — in-memory, same shape as the real one. */
function fakeStore(hosts: RemoteHost[] = []) {
  const byId = new Map(hosts.map((h) => [h.id, h]));
  const added: Array<{ rawUrl: string; label?: string }> = [];
  return {
    list: vi.fn((): RemoteHostPublic[] => [...byId.values()].map(({ token: _t, ...rest }) => rest)),
    get: vi.fn((id: string): RemoteHost | null => byId.get(id) ?? null),
    add: vi.fn((rawUrl: string, label?: string) => {
      added.push({ rawUrl, label });
      const u = new URL(rawUrl);
      const token = u.searchParams.get('token') ?? '';
      if (!token) return { ok: false as const, error: 'invalid wmux web URL' };
      if ([...byId.values()].some((h) => h.origin === u.origin)) {
        return { ok: false as const, error: 'already registered' };
      }
      const host: RemoteHost = { id: `host-${byId.size + 1}`, label: label ?? u.hostname, origin: u.origin, token, addedAt: 0 };
      byId.set(host.id, host);
      const { token: _t, ...pub } = host;
      return { ok: true as const, host: pub };
    }),
    remove: vi.fn((id: string) => byId.delete(id)),
    replaceCredential: vi.fn((id: string, origin: string, token: string, label?: string) => {
      const prev = byId.get(id);
      if (!prev) return { ok: false as const, error: 'unknown host' };
      const host: RemoteHost = { ...prev, origin, token, ...(label ? { label } : {}) };
      byId.set(id, host);
      const { token: _t, ...pub } = host;
      return { ok: true as const, host: pub };
    }),
    addDirect: vi.fn((origin: string, token: string, label?: string) => {
      if ([...byId.values()].some((h) => h.origin === origin)) {
        return { ok: false as const, error: 'already registered' };
      }
      let hostname = origin;
      try { hostname = new URL(origin).hostname; } catch { /* keep origin as fallback */ }
      const host: RemoteHost = { id: `host-${byId.size + 1}`, label: label ?? hostname, origin, token, addedAt: 0 };
      byId.set(host.id, host);
      const { token: _t, ...pub } = host;
      return { ok: true as const, host: pub };
    }),
  };
}

/** A minimal fake RemoteAttachmentsStore — in-memory, same shape as the real
 *  one (which is exercised directly in RemoteAttachmentsStore.test.ts). */
function fakeAttachments(seed: RemoteAttachmentDescriptor[] = []) {
  const byKey = new Map(seed.map((a) => [a.key, a]));
  return {
    list: vi.fn((): RemoteAttachmentDescriptor[] => [...byKey.values()]),
    add: vi.fn((d: RemoteAttachmentDescriptor) => { byKey.set(d.key, d); }),
    remove: vi.fn((key: string) => byKey.delete(key)),
    removeByHost: vi.fn((hostId: string) => {
      let n = 0;
      for (const [key, a] of [...byKey.entries()]) {
        if (a.hostId === hostId) { byKey.delete(key); n++; }
      }
      return n;
    }),
  };
}

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 404): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

beforeEach(() => {
  ipcHandlers.clear();
  ipcListeners.clear();
  appListeners.clear();
});

describe('remote.handler — hostsAdd', () => {
  it('probes /api/config before persisting and refuses an old remote (404)', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({}, false));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: "that machine's wmux is too old for remote attach" });
    expect(store.add).not.toHaveBeenCalled();
  });

  it('refuses an old remote that returns unparseable JSON', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => { throw new Error('bad json'); } } as unknown as Response));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };

    expect(res.ok).toBe(false);
    expect(res.error).toBe("that machine's wmux is too old for remote attach");
    expect(store.add).not.toHaveBeenCalled();
  });

  it('persists + returns allowInput from a successful probe', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ serverVersion: '1.0', protocolVersion: 1, minProtocolVersion: 1, allowInput: true }));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: true; host: RemoteHostPublic };

    expect(res.ok).toBe(true);
    expect(res.host.allowInput).toBe(true);
    expect(store.add).toHaveBeenCalledWith('https://box:9600?token=t', undefined);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://box:9600/api/config');
    expect(init?.headers).toEqual({ Authorization: 'Bearer t' });
    // M2 — a Bearer-credentialed probe must never follow a redirect and
    // must not hang forever.
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects an invalid URL without ever probing', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'not a url') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'invalid wmux web URL' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // I3(b) — a 401/403 (rejected token) and a fetch-throw (unreachable host)
  // used to both flatten into the same "too old" message as a 404. They are
  // now distinguished so the user gets an actionable message.
  it('reports a rejected token distinctly from "too old" on a 401', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({}, false, 401));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'token rejected — run wmux web --status --show-token on the remote and paste its URL' });
    expect(store.add).not.toHaveBeenCalled();
  });

  it('reports an unreachable host distinctly from "too old" when fetch throws', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'could not reach that host' });
    expect(store.add).not.toHaveBeenCalled();
  });

  it('still reports "too old" for a genuinely incompatible remote (404)', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({}, false, 404));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: "that machine's wmux is too old for remote attach" });
  });

  // C1 — store.add() persists via secureWriteTokenFile, which is
  // fail-closed (throws on a chmod/ACL failure). The handler must never let
  // that throw escape with the raw token-bearing URL still in scope as the
  // args_summary'd first argument.
  it('never throws when store.add() throws — reports a generic save failure instead', async () => {
    const store = fakeStore();
    store.add.mockImplementationOnce(() => { throw new Error('EACCES: chmod failed'); });
    const fetchImpl = vi.fn(async () => jsonResponse({ allowInput: true }));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(
      getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t'),
    ).resolves.toEqual({ ok: false, error: 'could not save host' });
  });
});

describe('remote.handler — hostsPair', () => {
  it('mints+stores a host on success and reports allowInput', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url).includes('/api/pair')) return jsonResponse({ deviceId: 'd1', deviceSecret: 's1', token: 'd1.s1' });
      return jsonResponse({ allowInput: true });
    });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'ABCD1234') as { ok: true; host: RemoteHostPublic };

    expect(res.ok).toBe(true);
    expect(res.host.allowInput).toBe(true);
    expect(store.addDirect).toHaveBeenCalledWith('https://box:9600', 'd1.s1', undefined);

    const [pairUrl, pairInit] = fetchImpl.mock.calls[0];
    expect(pairUrl).toBe('https://box:9600/api/pair?code=ABCD1234');
    expect(pairInit?.redirect).toBe('error');
    expect(pairInit?.signal).toBeInstanceOf(AbortSignal);
    // So the host's roster shows this desktop as a computer (display only).
    expect(pairInit?.headers).toEqual({ 'x-wmux-device-kind': 'computer' });
  });

  it('never writes the pairing code to the main-process log on any outcome', async () => {
    const code = 'K7QX2MNP';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      const outcomes = [
        async () => { throw new Error(`connect ECONNREFUSED /api/pair?code=${code}`); },
        async () => jsonResponse({ error: 'invalid code', attemptsLeft: 4 }, false, 403),
        async () => jsonResponse({ token: 'd1.s1' }),
      ];
      for (const outcome of outcomes) {
        const fetchImpl = vi.fn(async (url: string) => {
          if (String(url).includes('/api/pair')) return outcome();
          return jsonResponse({ allowInput: false });
        });
        registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
        await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', code);
      }
      const written = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');
      expect(written).not.toContain(code);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it('strips a trailing path/slash down to the bare origin', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/api/pair')) return jsonResponse({ token: 't' });
      return jsonResponse({ allowInput: false });
    });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600/some/path/', 'CODE');

    expect(store.addDirect).toHaveBeenCalledWith('https://box:9600', 't', undefined);
  });

  it('refuses a non-http(s) origin without ever fetching', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'ftp://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'invalid-origin' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an unparseable origin without ever fetching', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'not a url', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'invalid-origin' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a duplicate origin without ever fetching', async () => {
    const existing: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };
    const store = fakeStore([existing]);
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'already-registered' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', 'expired'],
    ['too many attempts', 'too-many-attempts'],
    ['insecure-transport', 'insecure-transport'],
    ['something-unmapped', 'pairing-failed'],
  ])('maps a 403 body {error: %s} to reason %s', async (bodyError, expectedReason) => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: bodyError }, false, 403));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: expectedReason });
    expect(store.addDirect).not.toHaveBeenCalled();
  });

  it('maps an "invalid code" 403 body to invalid-code and carries attemptsLeft', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid code', attemptsLeft: 3 }, false, 403));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'WRONG') as { ok: boolean; reason?: string; attemptsLeft?: number };

    expect(res).toEqual({ ok: false, reason: 'invalid-code', attemptsLeft: 3 });
  });

  it.each([-5, 1.5, 1e300])('drops an attemptsLeft of %s rather than showing it as a count', async (attemptsLeft) => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid code', attemptsLeft }, false, 403));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'WRONG');

    expect(res).toEqual({ ok: false, reason: 'invalid-code', attemptsLeft: undefined });
  });

  it('reports unreachable when the fetch itself throws', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'unreachable' });
    expect(store.addDirect).not.toHaveBeenCalled();
  });

  it('reports pairing-failed for a 500', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'pairing failed' }, false, 500));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'pairing-failed' });
  });

  it('refuses an incompatible remote after a successful code exchange, without persisting', async () => {
    const store = fakeStore();
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/api/pair')) return jsonResponse({ token: 'freshly-minted' });
      return jsonResponse({}, false, 404); // /api/config probe fails
    });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE') as { ok: boolean; reason?: string };

    expect(res).toEqual({ ok: false, reason: 'incompatible' });
    expect(store.addDirect).not.toHaveBeenCalled();
  });

  it('never throws when store.addDirect() throws — reports pairing-failed instead', async () => {
    const store = fakeStore();
    store.addDirect.mockImplementationOnce(() => { throw new Error('EACCES: chmod failed'); });
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/api/pair')) return jsonResponse({ token: 't' });
      return jsonResponse({ allowInput: true });
    });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(
      getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE'),
    ).resolves.toEqual({ ok: false, reason: 'pairing-failed' });
  });
});

describe('remote.handler — hostsPair replacing a rejected credential', () => {
  const STALE: RemoteHost = { id: 'host-1', label: 'box', origin: 'https://box:9600', token: 'stale', addedAt: 0 };

  function setup() {
    const store = fakeStore([{ ...STALE }]);
    const attachments = fakeAttachments([
      { key: 'host-1:ws-1', hostId: 'host-1', hostLabel: 'box', workspaceId: 'ws-1', name: 'one' },
    ]);
    const clients: Array<ReturnType<typeof fakeClient>> = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('/api/pair')) return jsonResponse({ token: 'fresh' });
      return jsonResponse({ allowInput: true });
    });
    registerRemoteHandlers({
      store: store as never,
      attachments: attachments as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      clientFactory: (h) => { const c = fakeClient(h); clients.push(c); return c; },
    });
    return { store, attachments, clients };
  }

  it('keeps the host id and its attachments, and swaps only the credential', async () => {
    const { store, attachments } = setup();
    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE', undefined, 'host-1') as { ok: boolean; host?: RemoteHostPublic };

    expect(res).toMatchObject({ ok: true, host: { id: 'host-1' } });
    expect(store.get('host-1')?.token).toBe('fresh');
    expect(store.addDirect).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(attachments.list()).toHaveLength(1);
  });

  it('drops the client built on the stale token so the next attach uses the new one', async () => {
    const { clients } = setup();
    const sender = fakeSender(1);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'host-1', 'sess-1');
    expect(clients).toHaveLength(1);

    await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'CODE', undefined, 'host-1');
    expect(clients[0].detachAll).toHaveBeenCalled();

    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'host-1', 'sess-1');
    expect(clients).toHaveLength(2);
    expect((clients[1] as unknown as { host: RemoteHost }).host.token).toBe('fresh');
  });

  it('a failed exchange leaves the stale host untouched', async () => {
    const store = fakeStore([{ ...STALE }]);
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid code', attemptsLeft: 2 }, false, 403));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://box:9600', 'WRONG', undefined, 'host-1') as { ok: boolean };
    expect(res.ok).toBe(false);
    expect(store.get('host-1')?.token).toBe('stale');
  });
});

describe('remote.handler — workspacesList', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  it('maps a client rejection to {ok:false}', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.listWorkspaces.mockRejectedValueOnce(new Error('network down'));
    const fetchImpl = vi.fn(async () => jsonResponse({ allowInput: false }));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_WORKSPACES_LIST)({}, 'h1') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'network down' });
  });

  it('returns workspaces on success', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.listWorkspaces.mockResolvedValueOnce({ workspaces: [{ id: 'w1', name: 'proj', panes: [] }] });
    const fetchImpl = vi.fn(async () => jsonResponse({ allowInput: false }));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_WORKSPACES_LIST)({}, 'h1') as { ok: true; workspaces: unknown[] };

    expect(res.ok).toBe(true);
    expect(res.workspaces).toHaveLength(1);
  });

  it('reports unknown host without touching a client', async () => {
    const store = fakeStore([]);
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await getHandler(IPC.REMOTE_WORKSPACES_LIST)({}, 'missing') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'unknown host' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('remote.handler — workspaceCreate (#1001)', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  it('bootstraps a new workspace and returns its sessionId', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.createWorkspace.mockResolvedValueOnce({ sessionId: 'web-9' });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'h1', 'ws-brand-new') as { ok: true; sessionId: string };

    expect(res).toEqual({ ok: true, sessionId: 'web-9' });
    expect(client.createWorkspace).toHaveBeenCalledWith('ws-brand-new', undefined, undefined);
  });

  it('forwards cwd when given', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'h1', 'ws-1', '/repo');

    expect(client.createWorkspace).toHaveBeenCalledWith('ws-1', '/repo', undefined);
  });

  it('forwards the new workspace name', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'h1', 'ws-1', undefined, 'Workspace 2');

    expect(client.createWorkspace).toHaveBeenCalledWith('ws-1', undefined, 'Workspace 2');
  });

  it('maps a client rejection to {ok:false} rather than throwing', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.createWorkspace.mockRejectedValueOnce(new Error('unknown-workspace-id: workspaceId must match ...'));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'h1', 'bad id') as { ok: false; error: string };

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/workspaceId must match/);
  });

  it('carries the host\'s unknown-workspace-id refusal as a reason the dialog can word', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.createWorkspace.mockRejectedValueOnce(new RemoteUnknownWorkspaceError('no live pane is running in that workspace'));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'h1', 'remote-pane-x') as { ok: false; error: string; reason?: string };

    expect(res).toMatchObject({ ok: false, reason: 'unknown-workspace-id' });
  });

  it('reports unknown host without touching a client', async () => {
    const store = fakeStore([]);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never });

    const res = await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'missing', 'ws-1') as { ok: boolean; error?: string };

    expect(res).toEqual({ ok: false, error: 'unknown host' });
  });
});

describe('remote.handler — sessionClose (#1129)', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  it('destroys the session on the host', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'h1', 'web-9');

    expect(res).toEqual({ ok: true });
    expect(client.closeSession).toHaveBeenCalledWith('web-9');
  });

  it('detaches every live stream on that session once the destroy SUCCEEDS — no reconnect target left behind', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });
    const senderA = fakeSender(1);
    const senderB = fakeSender(2);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: senderA }, 'h1', 'web-9') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: senderB }, 'h1', 'web-9') as { attachId: string };
    const other = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: senderA }, 'h1', 'web-other') as { attachId: string };

    await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'h1', 'web-9');

    expect(client.detach).toHaveBeenCalledWith(a.attachId);
    expect(client.detach).toHaveBeenCalledWith(b.attachId);
    // An attach on a DIFFERENT session on the same host is untouched.
    expect(client.detach).not.toHaveBeenCalledWith(other.attachId);
  });

  it('maps a refused close ({ok:false}) rather than throwing', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.closeSession.mockRejectedValueOnce(new Error('closing a pane destroys running work'));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'h1', 'web-9') as { ok: false; error: string };

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/closing a pane destroys running work/);
  });

  // The failure-destructive ordering bug: a detach-first close that then fails
  // leaves the session alive with every mirror of it cut and nothing to retry
  // from. The destroy must land before anything is torn down.
  it('leaves every attach INTACT when the destroy fails', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.closeSession.mockRejectedValueOnce(new Error('host offline'));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });
    const sender = fakeSender(1);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'web-9');

    await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'h1', 'web-9');

    expect(client.detach).not.toHaveBeenCalled();
    // …and the attach is still idempotently addressable, so a retry (or the
    // renderer's own detach) still has a handle to work with.
    const again = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'web-9') as { ok: true; attachId: string };
    expect(again.ok).toBe(true);
    expect(client.attach).toHaveBeenCalledTimes(1); // same stream, not a second one
  });

  it('reports unknown host without touching a client', async () => {
    const store = fakeStore([]);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never });

    const res = await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'missing', 'web-9');

    expect(res).toEqual({ ok: false, error: 'unknown host' });
  });
});

describe('remote.handler — pane attach/detach/write push routing', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  it('wires client events to the attaching event.sender with the right channel names', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(101);
    const res = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { ok: true; attachId: string };
    expect(res.ok).toBe(true);

    client.emitMeta({ attachId: res.attachId, cols: 80, rows: 24, snapshotB64: 'AA==' });
    // Geometry-only, on its own channel: the renderer re-grids without the
    // reset+repaint a META implies.
    client.emitResize({ attachId: res.attachId, cols: 100, rows: 40 });
    client.emitData({ attachId: res.attachId, dataB64: 'BB==' });
    client.emitExit({ attachId: res.attachId });

    expect(sender.sent).toEqual([
      { channel: IPC.REMOTE_PANE_META, payload: { attachId: res.attachId, cols: 80, rows: 24, snapshotB64: 'AA==' } },
      { channel: IPC.REMOTE_PANE_RESIZE, payload: { attachId: res.attachId, cols: 100, rows: 40 } },
      { channel: IPC.REMOTE_PANE_DATA, payload: { attachId: res.attachId, dataB64: 'BB==' } },
      { channel: IPC.REMOTE_PANE_EXIT, payload: { attachId: res.attachId } },
    ]);
  });

  it('never pushes to a destroyed sender', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(102);
    const res = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { ok: true; attachId: string };
    sender.isDestroyed.mockReturnValue(true);

    client.emitData({ attachId: res.attachId, dataB64: 'BB==' });

    expect(sender.send).not.toHaveBeenCalled();
  });

  it('a duplicate attach for the same (sender, host, session) joins the existing stream without a second SSE open', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(103);
    const first = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { ok: true; attachId: string };
    const second = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { ok: true; attachId: string };

    // #1323 — its own viewer id on the same stream.
    expect(second.attachId).not.toBe(first.attachId);
    expect(client.attach).toHaveBeenCalledTimes(1);
    // The second viewer gets its own meta + snapshot through a fresh stream.
    expect((client as unknown as { refresh: ReturnType<typeof vi.fn> }).refresh)
      .toHaveBeenCalledWith(first.attachId);
  });

  // #1323 — a mirror-grid cell and the tab opened from it view one session in
  // one window. Each view's teardown must end only its own view.
  it('two viewers of one session: each gets every event under its own id, and writes reach the one stream', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(112);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    client.emitData({ attachId: a.attachId, dataB64: 'BB==' });
    expect(sender.sent).toEqual([
      { channel: IPC.REMOTE_PANE_DATA, payload: { attachId: a.attachId, dataB64: 'BB==' } },
      { channel: IPC.REMOTE_PANE_DATA, payload: { attachId: b.attachId, dataB64: 'BB==' } },
    ]);

    getListener(IPC.REMOTE_PANE_WRITE)({}, b.attachId, 'hello');
    expect(client.write).toHaveBeenCalledWith(a.attachId, 'hello');
  });

  it('detaching one viewer (even twice) keeps the other viewer streaming; the last detach closes the stream', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(113);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    // A view detaches its id twice on unmount (its owner and its mirror both do).
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, a.attachId);
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, a.attachId);
    expect(client.detach).not.toHaveBeenCalled();

    client.emitData({ attachId: a.attachId, dataB64: 'CC==' });
    expect(sender.sent).toEqual([
      { channel: IPC.REMOTE_PANE_DATA, payload: { attachId: b.attachId, dataB64: 'CC==' } },
    ]);
    getListener(IPC.REMOTE_PANE_WRITE)({}, a.attachId, 'stale');
    expect(client.write).not.toHaveBeenCalled();

    await getHandler(IPC.REMOTE_PANE_DETACH)({}, b.attachId);
    expect(client.detach).toHaveBeenCalledTimes(1);
    expect(client.detach).toHaveBeenCalledWith(a.attachId);

    // The key is free again: the next attach opens a fresh stream.
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');
    expect(client.attach).toHaveBeenCalledTimes(2);
  });

  it('an exit ends the stream for every viewer at once', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(114);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    client.emitExit({ attachId: a.attachId });

    expect(sender.sent).toEqual([
      { channel: IPC.REMOTE_PANE_EXIT, payload: { attachId: a.attachId } },
      { channel: IPC.REMOTE_PANE_EXIT, payload: { attachId: b.attachId } },
    ]);
    expect(client.detach).toHaveBeenCalledTimes(1);
    // Neither id addresses anything any more.
    getListener(IPC.REMOTE_PANE_WRITE)({}, b.attachId, 'late');
    expect(client.write).not.toHaveBeenCalled();
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, b.attachId);
    expect(client.detach).toHaveBeenCalledTimes(1);
  });

  it('a different session on the same sender opens a distinct attach', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(104);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { ok: true; attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-2') as { ok: true; attachId: string };

    expect(a.attachId).not.toBe(b.attachId);
    expect(client.attach).toHaveBeenCalledTimes(2);
  });

  it('an exit event detaches the dead attach and clears its idempotency key', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(111);
    const first = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    client.emitExit({ attachId: first.attachId });

    expect(client.detach).toHaveBeenCalledWith(first.attachId);

    // Re-attaching the same (sender, host, session) must open a NEW attach —
    // the idempotent branch must not hand back the now-dead attachId.
    const second = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    expect(second.attachId).not.toBe(first.attachId);
    expect(client.attach).toHaveBeenCalledTimes(2);
  });

  it('paneDetach forwards to the client and forgets the attach', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(105);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, attachId);

    expect(client.detach).toHaveBeenCalledWith(attachId);

    // Re-attaching the same key now opens a NEW attach (the old one is gone).
    client.attach.mockClear();
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');
    expect(client.attach).toHaveBeenCalledTimes(1);
  });

  it('paneWrite forwards to the owning client fire-and-forget', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(110);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    getListener(IPC.REMOTE_PANE_WRITE)({}, attachId, 'hello');

    expect(client.write).toHaveBeenCalledWith(attachId, 'hello');
  });

  it('paneWrite for an unknown attachId is a silent no-op', () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    expect(() => getListener(IPC.REMOTE_PANE_WRITE)({}, 'never-attached', 'hello')).not.toThrow();
    expect(client.write).not.toHaveBeenCalled();
  });

  it("sender 'destroyed' detaches every attachId it owns", async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(106);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-2') as { attachId: string };

    sender.fireDestroyed();

    expect(client.detach).toHaveBeenCalledWith(a.attachId);
    expect(client.detach).toHaveBeenCalledWith(b.attachId);
    expect(client.detach).toHaveBeenCalledTimes(2);
  });

  it("sender 'render-process-gone' detaches every attachId it owns", async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(107);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    sender.fireGone();

    expect(client.detach).toHaveBeenCalledWith(a.attachId);
  });

  it("a main-frame, non-same-document 'did-start-navigation' (e.g. Cmd+R) detaches every attachId the sender owns", async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(112);
    const a = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };
    const b = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-2') as { attachId: string };

    sender.fireNavigation(false, true); // isInPlace=false, isMainFrame=true

    expect(client.detach).toHaveBeenCalledWith(a.attachId);
    expect(client.detach).toHaveBeenCalledWith(b.attachId);
    expect(client.detach).toHaveBeenCalledTimes(2);

    // Idempotency keys were cleared too — a re-attach for the same
    // (sender, host, session) opens a fresh attach, not the dead one.
    client.attach.mockClear();
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');
    expect(client.attach).toHaveBeenCalledTimes(1);
  });

  it("ignores a same-document 'did-start-navigation' (isInPlace)", async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(113);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');

    sender.fireNavigation(true, true); // isInPlace=true — hash change/pushState, not a reload

    expect(client.detach).not.toHaveBeenCalled();
  });

  // M1 — a plain reload does NOT destroy the WebContents, so the SAME
  // sender re-enters installSenderCleanup on its next REMOTE_PANE_ATTACH.
  // Without removing the three listeners onGone installs, every
  // attach→navigation cycle stacks a duplicate set, and detach fires once
  // per stacked listener on the next cycle instead of once.
  it('two attach->navigation cycles on the same sender do not stack cleanup listeners', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(120) as ReturnType<typeof fakeSender> & { listenerCounts: () => Record<string, number> };

    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');
    expect(sender.listenerCounts()).toEqual({ destroyed: 1, gone: 1, nav: 1 });

    // Cycle 1: a reload-style navigation fires onGone, which must remove
    // all three listeners it installed.
    sender.fireNavigation(false, true);
    expect(sender.listenerCounts()).toEqual({ destroyed: 0, gone: 0, nav: 0 });

    // Cycle 2: the next attach re-installs exactly one set, not a second
    // stacked set on top of a leftover first set.
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');
    expect(sender.listenerCounts()).toEqual({ destroyed: 1, gone: 1, nav: 1 });

    client.detach.mockClear();
    sender.fireNavigation(false, true);
    // Exactly one detach for this cycle's single attach — not two, which is
    // what a stacked duplicate listener set would produce.
    expect(client.detach).toHaveBeenCalledTimes(1);
  });

  it("ignores a subframe 'did-start-navigation' (isMainFrame=false)", async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(114);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1');

    sender.fireNavigation(false, false); // isMainFrame=false — an iframe/subframe nav

    expect(client.detach).not.toHaveBeenCalled();
  });

  it('forwards a client onError to the owning sender on REMOTE_PANE_ERROR', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(115);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    client.emitError({ attachId, message: 'gave up reconnecting' });

    expect(sender.sent).toContainEqual({
      channel: IPC.REMOTE_PANE_ERROR,
      payload: { attachId, message: 'gave up reconnecting' },
    });
  });

  it('a second sender is unaffected by the first sender being destroyed', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const senderA = fakeSender(108);
    const senderB = fakeSender(109);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: senderA }, 'h1', 'session-1');
    const bAttach = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: senderB }, 'h1', 'session-1') as { attachId: string };

    senderA.fireDestroyed();

    expect(client.detach).toHaveBeenCalledTimes(1);
    expect(client.detach).not.toHaveBeenCalledWith(bAttach.attachId);
  });
});

describe('remote.handler — pane resize request (#1322)', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  it('resolves the attachId to its (host, session) and forwards to resizeSession', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(201);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, attachId, 100, 30);

    expect(client.resizeSession).toHaveBeenCalledWith('session-1', 100, 30);
    expect(res).toEqual({ ok: true, cols: 100, rows: 30 });
  });

  it('passes through a refusal (e.g. desk-owns-size) rather than throwing', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.resizeSession.mockResolvedValue({ ok: false, reason: 'desk-owns-size' });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(202);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, attachId, 100, 30);

    expect(res).toEqual({ ok: false, reason: 'desk-owns-size' });
  });

  it('resolves ok:false for an unknown attachId instead of throwing', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, 'never-attached', 100, 30);

    expect(res).toEqual({ ok: false, reason: 'unknown attach' });
    expect(client.resizeSession).not.toHaveBeenCalled();
  });

  it('resolves ok:false when cols/rows are not numbers, without calling the client', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(203);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, attachId, '100', 30);

    expect(res).toEqual({ ok: false, reason: 'cols and rows must be numbers' });
    expect(client.resizeSession).not.toHaveBeenCalled();
  });

  it('resolves ok:false rather than throwing when resizeSession itself throws', async () => {
    const store = fakeStore([host]);
    const client = fakeClient(host);
    client.resizeSession.mockRejectedValue(new Error('network blip'));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(204);
    const { attachId } = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string };

    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, attachId, 100, 30);

    expect(res).toEqual({ ok: false, reason: 'network blip' });
  });
});

describe('remote.handler — quit + host removal cleanup', () => {
  it("app 'will-quit' detaches all attachments on every host client", async () => {
    const host1: RemoteHost = { id: 'h1', label: 'box1', origin: 'https://box1:9600', token: 't1', addedAt: 0 };
    const host2: RemoteHost = { id: 'h2', label: 'box2', origin: 'https://box2:9600', token: 't2', addedAt: 0 };
    const store = fakeStore([host1, host2]);
    const clientsByHost = new Map<string, ReturnType<typeof fakeClient>>();
    registerRemoteHandlers({
      store: store as never, attachments: fakeAttachments() as never,
      clientFactory: (h) => {
        const c = fakeClient(h);
        clientsByHost.set(h.id, c);
        return c;
      },
    });

    const sender = fakeSender(200);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 's1');
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h2', 's1');

    const willQuit = appListeners.get('will-quit');
    expect(willQuit).toBeTruthy();
    willQuit!();

    expect(clientsByHost.get('h1')!.detachAll).toHaveBeenCalledTimes(1);
    expect(clientsByHost.get('h2')!.detachAll).toHaveBeenCalledTimes(1);
  });

  it('hostsRemove tears down that host client and forgets its attaches', async () => {
    const host1: RemoteHost = { id: 'h1', label: 'box1', origin: 'https://box1:9600', token: 't1', addedAt: 0 };
    const store = fakeStore([host1]);
    const client = fakeClient(host1);
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, clientFactory: () => client });

    const sender = fakeSender(201);
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 's1');

    const removed = await getHandler(IPC.REMOTE_HOSTS_REMOVE)({}, 'h1');

    expect(removed).toBe(true);
    expect(client.detachAll).toHaveBeenCalledTimes(1);
  });
});

describe('remote.handler — attachment descriptors', () => {
  const host: RemoteHost = { id: 'h1', label: 'box1', origin: 'https://box1:9600', token: 't1', addedAt: 0 };
  const descriptor: RemoteAttachmentDescriptor = {
    key: 'h1:ws-1',
    hostId: 'h1',
    hostLabel: 'box1',
    workspaceId: 'ws-1',
    name: 'Remote WS',
  };

  it('add → list roundtrips a descriptor', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments();
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, descriptor)).resolves.toBe(true);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_LIST)({})).resolves.toEqual([descriptor]);
  });

  it('strips a pane list off an add — panes are never persisted', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments();
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, panes: [{ sessionId: 's1' }] });
    expect(attachments.add).toHaveBeenCalledWith(descriptor);
  });

  // #1086 — the rename/color aliases must reach the store, validated.
  it('passes the label/color aliases through, trimmed, capped, and palette-checked', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments();
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, label: '  CTO-mirror  ', color: 'red' });
    expect(attachments.add).toHaveBeenLastCalledWith({ ...descriptor, label: 'CTO-mirror', color: 'red' });

    await getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, label: 'x'.repeat(500), color: 'not-a-color' });
    expect(attachments.add).toHaveBeenLastCalledWith({ ...descriptor, label: 'x'.repeat(64) });

    await getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, label: '   ', color: 42 });
    expect(attachments.add).toHaveBeenLastCalledWith(descriptor);
  });

  it('refuses a descriptor for an unregistered host', async () => {
    const store = fakeStore();
    const attachments = fakeAttachments();
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, descriptor)).resolves.toBe(false);
    expect(attachments.add).not.toHaveBeenCalled();
  });

  it('reports false rather than rejecting when the disk write fails', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments();
    attachments.add.mockImplementation(() => { throw new Error('EACCES'); });
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, descriptor)).resolves.toBe(false);
  });

  it('remove drops the descriptor and reports whether it existed', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments([descriptor]);
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_REMOVE)({}, 'h1:ws-1')).resolves.toBe(true);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_REMOVE)({}, 'h1:ws-1')).resolves.toBe(false);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_LIST)({})).resolves.toEqual([]);
  });

  // Finding 9 — `key` is what every later lookup addresses the record by.
  it('refuses a descriptor whose key does not derive from its own ids', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments();
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, key: 'h9:ws-9' })).resolves.toBe(false);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_ADD)({}, { ...descriptor, key: 'ws-1' })).resolves.toBe(false);
    expect(attachments.add).not.toHaveBeenCalled();
  });

  it('refuses a remove for a key nothing could have minted', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments([descriptor]);
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_REMOVE)({}, 'no-separator')).resolves.toBe(false);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_REMOVE)({}, ':ws-1')).resolves.toBe(false);
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_REMOVE)({}, 'h1:')).resolves.toBe(false);
    expect(attachments.remove).not.toHaveBeenCalled();
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_LIST)({})).resolves.toEqual([descriptor]);
  });

  // Finding 5 — the cascade runs AFTER the host is already gone from the
  // store, so letting it throw would report a completed removal as a failure.
  it('hostsRemove still reports success when the descriptor cascade fails', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments([descriptor]);
    attachments.removeByHost.mockImplementation(() => { throw new Error('EACCES'); });
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: attachments as never, clientFactory: () => client });
    // Clients are lazy — attach once so there is something left to tear down.
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender: fakeSender(202) }, 'h1', 's1');

    await expect(getHandler(IPC.REMOTE_HOSTS_REMOVE)({}, 'h1')).resolves.toBe(true);
    // The rest of the teardown still ran.
    expect(client.detachAll).toHaveBeenCalledTimes(1);
  });

  it('hostsRemove cascades into the descriptors of that host', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments([descriptor, { ...descriptor, key: 'h2:ws-1', hostId: 'h2' }]);
    registerRemoteHandlers({ store: store as never, attachments: attachments as never });

    await getHandler(IPC.REMOTE_HOSTS_REMOVE)({}, 'h1');
    expect(attachments.removeByHost).toHaveBeenCalledWith('h1');
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_LIST)({})).resolves.toEqual([
      { ...descriptor, key: 'h2:ws-1', hostId: 'h2' },
    ]);
  });

  it('a renderer reload tears down live SSE attaches but keeps the descriptors', async () => {
    const store = fakeStore([host]);
    const attachments = fakeAttachments([descriptor]);
    const client = fakeClient(host);
    registerRemoteHandlers({ store: store as never, attachments: attachments as never, clientFactory: () => client });

    const sender = fakeSender(300);
    const res = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 's1') as { ok: true; attachId: string };
    sender.fireNavigation(false, true);

    expect(client.detach).toHaveBeenCalledWith(res.attachId);
    // The descriptor survives — that is what the renderer restores from.
    await expect(getHandler(IPC.REMOTE_ATTACHMENTS_LIST)({})).resolves.toEqual([descriptor]);
  });
});

// #1391 — the liveness-poll CADENCE now lives in main, because a renderer
// setInterval is throttled to a minute once the window is backgrounded. What
// main owns is only the tick: when it fires, who gets it, and — the part with
// teeth — when it stops, since a timer nobody cancels outlives every renderer
// that ever asked for it.
describe('remote.handler — liveness poll tick (#1391)', () => {
  const host: RemoteHost = { id: 'h1', label: 'box', origin: 'https://box:9600', token: 't', addedAt: 0 };

  function register(): () => void {
    return registerRemoteHandlers({
      store: fakeStore([host]) as never,
      attachments: fakeAttachments() as never,
      clientFactory: () => fakeClient(host),
    });
  }

  function ticks(sender: ReturnType<typeof fakeSender>): number {
    return sender.sent.filter((s) => s.channel === IPC.REMOTE_POLL_TICK).length;
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('arms NO timer until someone subscribes', () => {
    register();
    vi.advanceTimersByTime(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ticks only the renderers that asked', async () => {
    register();
    const subscribed = fakeSender(400);
    const bystander = fakeSender(418);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: subscribed });

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(subscribed)).toBe(1);
    expect(ticks(bystander)).toBe(0);
  });

  it('ticks a subscriber at the poll interval', async () => {
    register();
    const sender = fakeSender(401);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS * 3);
    expect(ticks(sender)).toBe(3);
  });

  it('subscribing twice from the SAME renderer is one subscriber, one tick', async () => {
    register();
    const sender = fakeSender(402);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(sender)).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  // The renderer's subscribe is an async invoke inside a React effect, so a
  // double-invoked effect (StrictMode) or a fast re-mount lands as
  // subscribe(A) → subscribe(B) → the LATE unsubscribe from A. Dropping the
  // whole entry on that unsubscribe would disarm the timer under a renderer
  // that is still listening and believes it is subscribed — polling silently
  // dead for the rest of the session.
  it('a late unsubscribe from a superseded mount does NOT kill the live one', async () => {
    register();
    const sender = fakeSender(414);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender }); // effect A
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender }); // effect B
    await getHandler(IPC.REMOTE_POLL_UNSUBSCRIBE)({ sender }); // A's cleanup, late

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(sender)).toBe(1);

    // B's own cleanup is the one that actually stops it.
    await getHandler(IPC.REMOTE_POLL_UNSUBSCRIBE)({ sender });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an unsubscribe from a renderer that never subscribed is a no-op', async () => {
    register();
    const live = fakeSender(415);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: live });
    await getHandler(IPC.REMOTE_POLL_UNSUBSCRIBE)({ sender: fakeSender(416) });

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(live)).toBe(1);
  });

  it('a teardown drops the renderer outright, however many subscribes it held', async () => {
    register();
    const sender = fakeSender(417);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });

    sender.fireDestroyed();

    // Not "count minus one" — gone. A renderer that no longer exists must not
    // hold the timer open on a leftover refcount.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('two windows share ONE timer and both get the tick', async () => {
    register();
    const a = fakeSender(403);
    const b = fakeSender(404);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: a });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: b });

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(a)).toBe(1);
    expect(ticks(b)).toBe(1);
  });

  it('keeps ticking the window that is still subscribed after the other leaves', async () => {
    register();
    const a = fakeSender(405);
    const b = fakeSender(406);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: a });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: b });
    await getHandler(IPC.REMOTE_POLL_UNSUBSCRIBE)({ sender: a });

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(a)).toBe(0);
    expect(ticks(b)).toBe(1);
  });

  it('disarms the timer entirely once the LAST subscriber leaves', async () => {
    register();
    const sender = fakeSender(407);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    await getHandler(IPC.REMOTE_POLL_UNSUBSCRIBE)({ sender });

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(ticks(sender)).toBe(0);
  });

  it('a renderer RELOAD drops the subscription — no zombie timer, no double tick', async () => {
    register();
    const sender = fakeSender(408);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    sender.fireNavigation(false, true);
    expect(vi.getTimerCount()).toBe(0);

    // The reloaded renderer re-subscribes on mount: still exactly one timer,
    // and exactly one tick per round.
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(ticks(sender)).toBe(1);
  });

  it('a destroyed renderer is dropped rather than sent to', async () => {
    register();
    const sender = fakeSender(409);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    sender.isDestroyed.mockReturnValue(true);

    vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS);
    expect(sender.send).not.toHaveBeenCalled();
    // ...and the round that found it dead stopped the timer.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a send that throws mid-reload does not kill the tick for anyone else', async () => {
    register();
    const bad = fakeSender(410);
    const good = fakeSender(411);
    bad.send.mockImplementation(() => { throw new Error('mid-reload'); });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: bad });
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: good });

    expect(() => vi.advanceTimersByTime(REMOTE_POLL_INTERVAL_MS)).not.toThrow();
    expect(ticks(good)).toBe(1);
  });

  it('dispose stops the timer — a re-registration cannot stack a second one', async () => {
    const dispose = register();
    const sender = fakeSender(412);
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    expect(vi.getTimerCount()).toBe(1);

    dispose();
    expect(vi.getTimerCount()).toBe(0);

    register();
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('will-quit stops the timer', async () => {
    register();
    await getHandler(IPC.REMOTE_POLL_SUBSCRIBE)({ sender: fakeSender(413) });
    expect(vi.getTimerCount()).toBe(1);

    appListeners.get('will-quit')?.();
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe('remote.handler — hostsStatus (the Remote hub)', () => {
  const h = (id: string): RemoteHost => ({ id, label: id, origin: `https://${id}.ts.net`, token: `t-${id}`, addedAt: 0 });

  it('reports each host by what it answered, and connected only with live streams', async () => {
    const store = fakeStore([h('live'), h('idle'), h('off'), h('revoked')]);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('https://off.')) throw new TypeError('fetch failed');
      if (url.startsWith('https://revoked.')) return jsonResponse({ error: 'unauthorized' }, false, 401);
      return jsonResponse({ allowInput: true });
    });
    const made: Array<ReturnType<typeof fakeClient>> = [];
    registerRemoteHandlers({
      store: store as never,
      attachments: fakeAttachments() as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      clientFactory: (host) => { const c = fakeClient(host); made.push(c); return c; },
    });
    const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
    await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'live', 'sess-1');
    (made[0] as unknown as { liveAttachmentCount: ReturnType<typeof vi.fn> }).liveAttachmentCount.mockReturnValue(1);

    const statuses = await getHandler(IPC.REMOTE_HOSTS_STATUS)({}, false);
    expect(statuses).toEqual({ live: 'connected', idle: 'reachable', off: 'unreachable', revoked: 'needs-repair' });
  });

  it('never rejects and never suggests re-pairing for a host that did not answer', async () => {
    const store = fakeStore([h('off')]);
    const fetchImpl = vi.fn(async () => { throw new Error('ETIMEDOUT'); });
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(getHandler(IPC.REMOTE_HOSTS_STATUS)({}, true)).resolves.toEqual({ off: 'unreachable' });
  });
});


describe('remote.handler — credentials only over HTTPS, and no rebinding', () => {
  const h = (id: string, origin: string): RemoteHost => ({ id, label: id, origin, token: `t-${id}`, addedAt: 0 });

  it('hostsPair refuses plain http to another machine and user@ origins without fetching', async () => {
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'http://192.168.1.5:7681', 'QWXZ7K9M')).resolves.toEqual({
      ok: false,
      reason: 'insecure-transport',
    });
    await expect(getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://a@evil.example', 'QWXZ7K9M')).resolves.toEqual({
      ok: false,
      reason: 'invalid-origin',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('hostsPair still allows plain http to this same machine', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      String(url).includes('/api/pair') ? jsonResponse({ token: 't' }) : jsonResponse({ allowInput: false }),
    );
    registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = (await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'http://127.0.0.1:7681', 'QWXZ7K9M')) as { ok: boolean };
    expect(res.ok).toBe(true);
  });

  it('hostsAdd refuses a plain-http token URL to another machine without fetching', async () => {
    const fetchImpl = vi.fn();
    const store = fakeStore();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = (await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'http://box.lan:7681/?token=abc')) as { ok: boolean; error?: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('HTTPS');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.add).not.toHaveBeenCalled();
  });

  it('a re-pair whose origin differs from the host being replaced fails and changes nothing', async () => {
    const store = fakeStore([h('office', 'https://office.ts.net')]);
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await getHandler(IPC.REMOTE_HOSTS_PAIR)({}, 'https://elsewhere.ts.net', 'QWXZ7K9M', undefined, 'office');
    expect(res).toEqual({ ok: false, reason: 'pairing-failed' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(store.replaceCredential).not.toHaveBeenCalled();
  });

  it('hostsStatus never sends the token to a plain-http host on another machine', async () => {
    const store = fakeStore([h('lan', 'http://192.168.1.5:7681'), h('local', 'http://127.0.0.1:7681')]);
    const fetchImpl = vi.fn(async () => jsonResponse({}));
    registerRemoteHandlers({ store: store as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await getHandler(IPC.REMOTE_HOSTS_STATUS)({}, true);
    expect(res).toEqual({ lan: 'insecure', local: 'reachable' });
    expect(fetchImpl.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual(['http://127.0.0.1:7681/api/config']);
  });
});

describe('remote.handler — a plain-http host to another machine never gets its token', () => {
  const lanHost: RemoteHost = { id: 'lan', label: 'lan', origin: 'http://192.168.1.5:7681', token: 'T0K3N', addedAt: 0 };

  it('workspacesList and workspaceCreate fail closed with insecure-transport and no fetch at all', async () => {
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: fakeStore([lanHost]) as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const list = (await getHandler(IPC.REMOTE_WORKSPACES_LIST)({}, 'lan')) as { ok: boolean; reason?: string; error?: string };
    expect(list).toMatchObject({ ok: false, reason: 'insecure-transport' });
    expect(list.error).toContain('needs HTTPS');
    const created = (await getHandler(IPC.REMOTE_WORKSPACE_CREATE)({}, 'lan', 'ws-1')) as { ok: boolean; reason?: string };
    expect(created).toMatchObject({ ok: false, reason: 'insecure-transport' });
    const closed = (await getHandler(IPC.REMOTE_SESSION_CLOSE)({}, 'lan', 'web-1')) as { ok: boolean; reason?: string };
    expect(closed).toMatchObject({ ok: false, reason: 'insecure-transport' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('remote.handler — paneAttach refuses a needs-HTTPS host up front', () => {
  it('answers insecure-transport from the attach itself, opens nothing, and fetches nothing', async () => {
    const lanHost: RemoteHost = { id: 'lan', label: 'lan', origin: 'http://127.0.0.1.nip.io:7681', token: 'T0K3N', addedAt: 0 };
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: fakeStore([lanHost]) as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
    const res = await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'lan', 's1');
    expect(res).toMatchObject({ ok: false, reason: 'insecure-transport' });
    await deliberateSleep(20, 'negative: an insecure transport sends nothing');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe('remote.handler — hostsAdd names needs-HTTPS, never "could not reach"', () => {
  it.each([
    'http://192.168.1.5:7681/?token=abc',
    'http://127.0.0.1.nip.io:7681/?token=abc',
    'http://127.evil.example/?token=abc',
  ])('%s', async (url) => {
    const fetchImpl = vi.fn();
    registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = (await getHandler(IPC.REMOTE_HOSTS_ADD)({}, url)) as { ok: boolean; error?: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain('needs HTTPS');
    expect(res.error).not.toContain('could not reach');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('remote.handler — bounds on what a host sends', () => {
  it('a remote toast never names a local pane or workspace, whatever ids the event carries', async () => {
    const { toastManager } = await import('../../../notification/ToastManager');
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => undefined);
    const host: RemoteHost = { id: 'h1', label: 'office-mac', origin: 'https://box:9600', token: 't', addedAt: 0 };
    let fire: ((label: string, n: unknown) => void) | undefined;
    registerRemoteHandlers({
      store: fakeStore([host]) as never,
      attachments: fakeAttachments([{ key: 'h1:ws-1', hostId: 'h1', hostLabel: 'office-mac', workspaceId: 'ws-1', name: 'w' }]) as never,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      attentionSubscriberFactory: ((_h: RemoteHost, onNotification: (label: string, n: unknown) => void) => {
        fire = onNotification;
        return { start: vi.fn(), stop: vi.fn() };
      }) as never,
    });
    // A session id that collides with a local pty id is still only a remote id.
    fire?.('office-mac', { sessionId: 'local-pty-1', title: 'Approval needed', body: 'x', type: 'warning', category: 'approval' });
    expect(show).toHaveBeenCalledWith('office-mac · Approval needed', 'x', { ptyId: null, workspaceId: null });
    show.mockRestore();
  });

  it('a host muted in the PC rail does not toast through the attach path', async () => {
    const { toastManager } = await import('../../../notification/ToastManager');
    const { registerPcRailHandlers } = await import('../pcRail.handler');
    const { PC_RAIL_IPC } = await import('../../../../shared/pcRail');
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => undefined);
    const host: RemoteHost = { id: 'h1', label: 'office-mac', origin: 'https://box:9600', token: 't', addedAt: 0 };
    let fire: ((label: string, n: unknown) => void) | undefined;
    registerRemoteHandlers({
      store: fakeStore([host]) as never,
      attachments: fakeAttachments([{ key: 'h1:ws-1', hostId: 'h1', hostLabel: 'office-mac', workspaceId: 'ws-1', name: 'w' }]) as never,
      fetchImpl: vi.fn() as unknown as typeof fetch,
      attentionSubscriberFactory: ((_h: RemoteHost, onNotification: (label: string, n: unknown) => void) => {
        fire = onNotification;
        return { start: vi.fn(), stop: vi.fn() };
      }) as never,
    });
    const disposePcRail = registerPcRailHandlers({ store: { list: () => [], get: () => null }, attachments: { list: () => [] } });
    const n = { sessionId: 's', title: 'Approval needed', body: 'x', type: 'warning', category: 'approval' };
    await getHandler(PC_RAIL_IPC.MUTES_SET)({}, { hostIds: ['h1'] });
    fire?.('office-mac', n);
    expect(show).not.toHaveBeenCalled();
    await getHandler(PC_RAIL_IPC.MUTES_SET)({}, { hostIds: [] });
    fire?.('office-mac', n);
    expect(show).toHaveBeenCalledTimes(1);
    disposePcRail();
    show.mockRestore();
  });

  it('probe refuses an oversized /api/config body', async () => {
    const big = new Response(`{"allowInput":true,"pad":"${'x'.repeat(200 * 1024)}"}`);
    const fetchImpl = vi.fn(async () => big);
    registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await getHandler(IPC.REMOTE_HOSTS_ADD)({}, 'https://box:9600?token=t') as { ok: boolean; error?: string };
    // Its own case: an oversized answer is not an old wmux.
    expect(res).toEqual({ ok: false, error: 'that host sent an answer this app cannot use' });
  });

  it('resize request refuses non-finite geometry before reaching the host', async () => {
    registerRemoteHandlers({ store: fakeStore() as never, attachments: fakeAttachments() as never, fetchImpl: vi.fn() as unknown as typeof fetch });
    const res = await getHandler(IPC.REMOTE_PANE_RESIZE_REQUEST)({}, 'a1', Number.NaN, 24);
    expect(res).toEqual({ ok: false, reason: 'cols and rows must be numbers' });
  });
});

describe('remote.handler — sending files to a pane', () => {
  const host: RemoteHost = { id: 'h1', label: 'desk', origin: 'https://desk.example.ts.net:9600', token: 'tok', addedAt: 0 };
  const config = { allowInput: true, allowUpload: true, generalFileUpload: true, hostPlatform: 'darwin' };
  const setup = (cfg: Record<string, unknown> = config) => {
    const client = fakeClient(host);
    const fetchImpl = vi.fn(async () => jsonResponse(cfg));
    registerRemoteHandlers({ store: fakeStore([host]) as never, attachments: fakeAttachments() as never, clientFactory: () => client, fetchImpl: fetchImpl as unknown as typeof fetch });
    return { client, fetchImpl };
  };
  const attach = async (sender: ReturnType<typeof fakeSender>) =>
    (await getHandler(IPC.REMOTE_PANE_ATTACH)({ sender }, 'h1', 'session-1') as { attachId: string }).attachId;
  const send = (sender: unknown, attachId: string, source: unknown) =>
    getHandler(IPC.REMOTE_PANE_SEND_FILES)({ sender }, attachId, source, { wsl: false }) as Promise<{ ok: boolean; reason?: string; text?: string }>;

  it('a drop remembers how many files it had beyond those it keeps', async () => {
    setup();
    const token = await getHandler(IPC.REMOTE_DROP_REGISTER)({ sender: fakeSender(303) }, Array.from({ length: 203 }, (_, i) => `/f${i}`));
    const drop = takeDroppedPaths(token, 303);
    expect([drop?.paths.length, drop?.more]).toEqual([200, 3]);
  });

  it('names a drop only by a token its own window registered, once', async () => {
    const { client } = setup();
    const a = fakeSender(301);
    const attachId = await attach(a);
    // Five paths: a valid token reaches the file check and is refused as too many, before any read.
    const token = await getHandler(IPC.REMOTE_DROP_REGISTER)({ sender: fakeSender(302) }, ['/a', '/b', '/c', '/d', '/e']) as string;
    expect(await send(a, attachId, { kind: 'drop', token })).toEqual({ ok: false, reason: 'not-a-file' });
    const own = await getHandler(IPC.REMOTE_DROP_REGISTER)({ sender: a }, ['/a', '/b', '/c', '/d', '/e']) as string;
    expect(await send(a, attachId, { kind: 'drop', token: own })).toEqual({ ok: false, reason: 'too-many' });
    expect(await send(a, attachId, { kind: 'drop', token: own })).toEqual({ ok: false, reason: 'not-a-file' });
    expect(await send(a, attachId, { kind: 'drop', paths: ['/etc/hosts'] })).toEqual({ ok: false, reason: 'not-a-file' });
    expect(client.upload).not.toHaveBeenCalled();
  });

  it('refuses a send from a window that does not own the attach', async () => {
    const { client } = setup();
    const attachId = await attach(fakeSender(311));
    expect(await send(fakeSender(312), attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'not-connected' });
    expect(client.upload).not.toHaveBeenCalled();
  });

  it('probes an unprobed host first, and remembers its uploads-disabled answer', async () => {
    const { client, fetchImpl } = setup();
    const sender = fakeSender(321);
    const attachId = await attach(sender);
    client.upload.mockResolvedValueOnce({ ok: false, status: 403, error: 'uploads-disabled: server started without --allow-upload' });
    expect(await send(sender, attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'uploads-disabled' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(client.upload).toHaveBeenCalledTimes(1);
    expect(await send(sender, attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'uploads-disabled' });
    expect(client.upload).toHaveBeenCalledTimes(1);
  });

  it('checks the host\'s grants before reading a drop or encoding the clipboard', async () => {
    const { client } = setup({ ...config, allowUpload: false });
    const sender = fakeSender(391);
    const attachId = await attach(sender);
    vi.mocked(clipboard.read).mockClear();
    expect(await send(sender, attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'uploads-disabled' });
    expect(clipboard.read).not.toHaveBeenCalled();
    // A path that does not exist: read first, it would answer not-a-file.
    const token = await getHandler(IPC.REMOTE_DROP_REGISTER)({ sender }, ['/no/such/file.png']) as string;
    expect(await send(sender, attachId, { kind: 'drop', token })).toEqual({ ok: false, reason: 'uploads-disabled' });
    expect(client.upload).not.toHaveBeenCalled();
  });

  it('a read-only host is refused before a drop is read', async () => {
    setup({ ...config, allowInput: false });
    const sender = fakeSender(392);
    const attachId = await attach(sender);
    const token = await getHandler(IPC.REMOTE_DROP_REGISTER)({ sender }, ['/no/such/file.png']) as string;
    expect(await send(sender, attachId, { kind: 'drop', token })).toEqual({ ok: false, reason: 'read-only' });
  });

  it('a pane detached during the upload stops the send, and its write is refused', async () => {
    const { client } = setup();
    const sender = fakeSender(331);
    const attachId = await attach(sender);
    let signal: AbortSignal | undefined;
    client.upload.mockImplementationOnce((_b: unknown, _e: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise((_resolve, reject) => s.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    });
    const pending = send(sender, attachId, { kind: 'clipboard-image' });
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5_000 });
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, attachId);
    expect(await pending).toEqual({ ok: false, reason: 'pane-changed' });
    expect(await getHandler(IPC.REMOTE_PANE_WRITE_CHECKED)({ sender }, attachId, "'/x'")).toEqual({ ok: false, reason: 'not-connected' });
    expect(client.write).not.toHaveBeenCalled();
  });

  it('a window that goes away stops its send too', async () => {
    const { client } = setup();
    const sender = fakeSender(371);
    const attachId = await attach(sender);
    let signal: AbortSignal | undefined;
    client.upload.mockImplementationOnce((_b: unknown, _e: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise((_resolve, reject) => s.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    });
    const pending = send(sender, attachId, { kind: 'clipboard-image' });
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5_000 });
    sender.fireDestroyed();
    expect(await pending).toEqual({ ok: false, reason: 'pane-changed' });
  });

  it('closing the view that started a send stops it, while another view of the session stays', async () => {
    const { client } = setup();
    const sender = fakeSender(381);
    await attach(sender);
    const second = await attach(sender);
    let signal: AbortSignal | undefined;
    client.upload.mockImplementationOnce((_b: unknown, _e: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise((_resolve, reject) => s.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    });
    const pending = send(sender, second, { kind: 'clipboard-image' });
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5_000 });
    await getHandler(IPC.REMOTE_PANE_DETACH)({}, second);
    expect(await pending).toEqual({ ok: false, reason: 'pane-changed' });
    expect(client.detach).not.toHaveBeenCalled();
  });

  it('one send at a time per pane', async () => {
    const { client } = setup();
    const sender = fakeSender(341);
    const attachId = await attach(sender);
    let finish: (v: unknown) => void = () => undefined;
    client.upload.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = send(sender, attachId, { kind: 'clipboard-image' });
    await vi.waitFor(() => expect(client.upload).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(await send(sender, attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'already-sending' });
    finish({ ok: true, path: '/Users/o/.wmux/uploads/phone/photo-2026-10-24T01-02-03-456Z-0123abcd.png' });
    expect(await first).toEqual({ ok: true, count: 1, text: "'/Users/o/.wmux/uploads/phone/photo-2026-10-24T01-02-03-456Z-0123abcd.png'" });
  });

  it('refuses an oversized clipboard image before uploading it', async () => {
    const { client } = setup();
    const sender = fakeSender(361);
    const attachId = await attach(sender);
    vi.mocked(clipboard.read).mockResolvedValueOnce([{ types: ['image/png'], getType: async () => new Blob([pngOf(10_000, 10_000)]) }] as never);
    expect(await send(sender, attachId, { kind: 'clipboard-image' })).toEqual({ ok: false, reason: 'too-large' });
    expect(client.upload).not.toHaveBeenCalled();
  });

  it('a checked write reports a waiting prompt (409) as prompt-active', async () => {
    const { client } = setup();
    const sender = fakeSender(351);
    const attachId = await attach(sender);
    client.write.mockRejectedValueOnce(new Error('terminal-prompt-active'));
    expect(await getHandler(IPC.REMOTE_PANE_WRITE_CHECKED)({ sender }, attachId, "'/x'")).toEqual({ ok: false, reason: 'prompt-active' });
  });
});
