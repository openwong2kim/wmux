import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as zlib from 'node:zlib';
import { resumeGrammarFor } from '../../../shared/agentResume';
import { RemoteHostClient } from '../RemoteHostClient';
import type { RemoteHost } from '../../../shared/remoteHosts';
import { REMOTE_LIMITS } from '../../../shared/remoteLimits';
import { encodeStreamFrame } from '../../../daemon/web/paneStreamSender';

function makeHost(overrides: Partial<RemoteHost> = {}): RemoteHost {
  return {
    id: 'host-1',
    label: 'office-mac',
    origin: 'https://office-mac.example.ts.net:9600',
    token: 'secret-token',
    addedAt: 0,
    ...overrides,
  };
}

const META_SNAPSHOT = 'event: meta\ndata: {"cols":80,"rows":24}\n\n' + 'event: snapshot\ndata: c25hcHNob3Q=\n\n';

/** Builds a fake streaming Response whose body yields the given raw SSE text,
 *  optionally split into multiple chunks to exercise partial-frame handling.
 *  The stream stays open (never closes on its own) until aborted, matching
 *  real SSE semantics. */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  let aborted = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (aborted) {
        controller.close();
        return;
      }
      if (i < chunks.length) {
        controller.enqueue(encoder.encode(chunks[i]));
        i += 1;
      }
    },
    cancel() {
      aborted = true;
    },
  });
  return { ok: true, status: 200, body: stream } as unknown as Response;
}

/** A stream that immediately errors on read — simulates a dropped connection. */
function erroringStreamResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('stream reset'));
    },
  });
  return { ok: true, status: 200, body: stream } as unknown as Response;
}

describe('RemoteHostClient', () => {
  let host: RemoteHost;

  beforeEach(() => {
    host = makeHost();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('createWorkspace (#1001)', () => {
    it('POSTs to /api/sessions with the operator Bearer token and the caller-supplied workspaceId', async () => {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({
        ok: true,
        status: 201,
        json: async () => ({ id: 'web-1' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.createWorkspace('ws-brand-new');

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(`${host.origin}/api/sessions`);
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(init?.body as string)).toEqual({ workspaceId: 'ws-brand-new' });
      expect(result).toEqual({ sessionId: 'web-1' });
    });

    it('includes cwd in the body only when given', async () => {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 201, json: async () => ({ id: 'web-1' }) }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.createWorkspace('ws-1', '/repo');

      const [, init] = fetchImpl.mock.calls[0];
      expect(JSON.parse(init?.body as string)).toEqual({ workspaceId: 'ws-1', cwd: '/repo' });
    });

    it('sends the name as the additive workspaceName, and an older host that ignores it still creates', async () => {
      // An older host never reads workspaceName: it answers exactly as before.
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 201, json: async () => ({ id: 'web-1' }) }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      expect(await client.createWorkspace('ws-1', undefined, 'Workspace 2')).toEqual({ sessionId: 'web-1' });

      const [, init] = fetchImpl.mock.calls[0];
      expect(JSON.parse(init?.body as string)).toEqual({ workspaceId: 'ws-1', workspaceName: 'Workspace 2' });
    });

    it('rejects with the daemon-supplied detail on a non-OK response', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid-workspace-id', detail: 'workspaceId must match ^[A-Za-z0-9_-]{1,64}$' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.createWorkspace('bad id')).rejects.toThrow(
        'workspaceId must match ^[A-Za-z0-9_-]{1,64}$',
      );
    });

    it('rejects with a generic message when the error body is not JSON', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => { throw new Error('not json'); },
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.createWorkspace('ws-1')).rejects.toThrow('createWorkspace failed: HTTP 500');
    });

    it('rejects when the response carries no session id', async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({}) }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.createWorkspace('ws-1')).rejects.toThrow(
        'createWorkspace failed: response carried no session id',
      );
    });
  });

  describe('closeSession (#1129)', () => {
    it('DELETEs /api/sessions/:id with the Bearer token and no redirect following', async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.closeSession('web-1');

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`${host.origin}/api/sessions/web-1`);
      expect(init.method).toBe('DELETE');
      expect((init.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('percent-encodes the session id into the path', async () => {
      const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.closeSession('a/../b');

      expect((fetchImpl.mock.calls[0] as unknown as [string])[0])
        .toBe(`${host.origin}/api/sessions/a%2F..%2Fb`);
    });

    it('resolves on 404 — already gone is the outcome the caller asked for', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 404,
        json: async () => ({ error: 'session not found' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.closeSession('web-gone')).resolves.toBeUndefined();
    });

    it('rejects with the daemon detail when the host refuses the close (no --allow-input)', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({
          error: 'input-not-allowed',
          detail: 'closing a pane destroys running work — it requires the same grant as typing',
        }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.closeSession('web-1')).rejects.toThrow(
        'closing a pane destroys running work — it requires the same grant as typing',
      );
    });

    it('rejects with a generic message when the error body is not JSON', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => { throw new Error('not json'); },
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.closeSession('web-1')).rejects.toThrow('closeSession failed: HTTP 500');
    });
  });

  describe('listWorkspaces', () => {
    it('sends Authorization: Bearer <token> and parses the body', async () => {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
        return {
          ok: true,
          status: 200,
          json: async () => ({ workspaces: [{ id: 'w1', name: 'proj', panes: [] }] }),
        } as unknown as Response;
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.listWorkspaces();

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(`${host.origin}/api/workspaces`);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      expect(result).toEqual({ workspaces: [{ id: 'w1', name: 'proj', panes: [] }] });
    });

    // M2 — a credentialed listWorkspaces fetch must never follow a redirect
    // and must not hang forever.
    it('sets redirect: error and an abort timeout', async () => {
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, json: async () => ({ workspaces: [] }) }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.listWorkspaces();

      const [, init] = fetchImpl.mock.calls[0];
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    // Finding 3 — the body comes off ANOTHER machine. It used to be handed on
    // with nothing but a cast, so a shape the remote had no business sending
    // threw far downstream and took a whole refresh round with it.
    describe('normalises an untrustworthy body', () => {
      function clientFor(body: unknown): RemoteHostClient {
        const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }) as unknown as Response);
        return new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
      }

      it('turns a non-array `workspaces` into an empty list', async () => {
        await expect(clientFor({ workspaces: null }).listWorkspaces()).resolves.toEqual({ workspaces: [] });
        await expect(clientFor({ workspaces: 'nope' }).listWorkspaces()).resolves.toEqual({ workspaces: [] });
        await expect(clientFor({}).listWorkspaces()).resolves.toEqual({ workspaces: [] });
        await expect(clientFor(null).listWorkspaces()).resolves.toEqual({ workspaces: [] });
      });

      it('turns a null pane list into an empty one', async () => {
        await expect(clientFor({ workspaces: [{ id: 'w1', name: 'proj', panes: null }] }).listWorkspaces())
          .resolves.toEqual({ workspaces: [{ id: 'w1', name: 'proj', panes: [] }] });
      });

      it('drops entries that cannot be addressed and keeps the rest', async () => {
        const body = {
          workspaces: [
            null,
            { name: 'no id', panes: [] },
            { id: '', panes: [] },
            { id: 'w1', panes: [{ sessionId: 's1', shell: 'zsh' }, { shell: 'no session id' }, 42] },
          ],
        };
        await expect(clientFor(body).listWorkspaces()).resolves.toEqual({
          workspaces: [{ id: 'w1', name: '', panes: [{ sessionId: 's1', shell: 'zsh' }] }],
        });
      });

      it('rejects a body that is not JSON at all', async () => {
        const fetchImpl = vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError('Unexpected token <'); },
        }) as unknown as Response);
        const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
        await expect(client.listWorkspaces()).rejects.toThrow(/not JSON/);
      });

      // #1163 — agent metadata is additive-optional: an older host omits both
      // fields, a same-age host fills them, and a NEWER host's unknown status
      // degrades to name-only instead of entering the local union.
      it('keeps valid agent fields, drops an unknown status, and omits absent ones', async () => {
        const body = {
          workspaces: [
            {
              id: 'w1',
              name: 'proj',
              panes: [
                { sessionId: 's1', agentName: 'Claude Code', agentStatus: 'awaiting_input' },
                { sessionId: 's2', agentName: 'claude-code' },
                { sessionId: 's3', agentName: 'Codex', agentStatus: 'hypersleep' },
                { sessionId: 's4', agentStatus: 'running' },
                { sessionId: 's5' },
              ],
            },
          ],
        };
        await expect(clientFor(body).listWorkspaces()).resolves.toEqual({
          workspaces: [{
            id: 'w1',
            name: 'proj',
            panes: [
              { sessionId: 's1', agentName: 'Claude Code', agentStatus: 'awaiting_input' },
              { sessionId: 's2', agentName: 'claude-code' },
              // Unknown status dropped, name kept.
              { sessionId: 's3', agentName: 'Codex' },
              // A status without a name carries no row — dropped with it.
              { sessionId: 's4' },
              { sessionId: 's5' },
            ],
          }],
        });
      });

      // #1342 — the resume block follows the same additive-optional rule: an
      // older host omits it entirely, a half-formed one is dropped rather than
      // half-read, and the two gate signals are kept only when boolean.
      it('keeps a complete resume block, drops a half-formed one, tolerates an older host', async () => {
        const body = {
          workspaces: [
            {
              id: 'w1',
              name: 'proj',
              panes: [
                {
                  sessionId: 's1',
                  resume: { agent: 'claude', sessionId: 'conv-1', cwdMatches: true, permissionMode: 'bypassPermissions' },
                  commandRunning: false,
                  agentProcessAlive: false,
                },
                // No conversation id → not a usable offer.
                { sessionId: 's2', resume: { agent: 'claude', cwdMatches: true } },
                // A NEWER host's unknown permission mode degrades to no mode.
                { sessionId: 's3', resume: { agent: 'claude', sessionId: 'conv-3', permissionMode: 'telepathy' } },
                // Non-boolean gate signals are not smuggled through.
                { sessionId: 's4', commandRunning: 'yes', agentProcessAlive: 1 },
                // An older host: no resume fields at all.
                { sessionId: 's5' },
              ],
            },
          ],
        };
        await expect(clientFor(body).listWorkspaces()).resolves.toEqual({
          workspaces: [{
            id: 'w1',
            name: 'proj',
            panes: [
              {
                sessionId: 's1',
                resume: { agent: 'claude', sessionId: 'conv-1', cwdMatches: true, permissionMode: 'bypassPermissions' },
                commandRunning: false,
                agentProcessAlive: false,
              },
              { sessionId: 's2' },
              // Absent cwdMatches reads as false — never guess an exact resume.
              { sessionId: 's3', resume: { agent: 'claude', sessionId: 'conv-3', cwdMatches: false } },
              { sessionId: 's4' },
              { sessionId: 's5' },
            ],
          }],
        });
      });

      // #1342 review (Claude+GLM) — the chip TYPES its command into a terminal,
      // so a conversation id carrying a newline would submit itself the instant
      // the operator clicked, defeating the no-auto-run rule. Nothing but a
      // strict character set stands between a hostile or compromised host and
      // that, so the parser rejects rather than sanitizes.
      it('drops an offer whose agent or conversation id is not a plain token', async () => {
        const evil = [
          { sessionId: 'p1', resume: { agent: 'claude', sessionId: 'conv\r rm -rf ~\r', cwdMatches: true } },
          { sessionId: 'p2', resume: { agent: 'claude', sessionId: 'conv\n:(){ :|:& };:', cwdMatches: true } },
          { sessionId: 'p3', resume: { agent: 'claude', sessionId: 'conv 1 --dangerously-skip-permissions', cwdMatches: true } },
          { sessionId: 'p4', resume: { agent: 'claude', sessionId: '$(id)', cwdMatches: true } },
          { sessionId: 'p5', resume: { agent: 'claude; rm -rf ~', sessionId: 'conv-5', cwdMatches: true } },
        ];
        const got = await clientFor({ workspaces: [{ id: 'w1', name: '', panes: evil }] }).listWorkspaces();
        expect(got.workspaces[0].panes).toEqual([
          { sessionId: 'p1' }, { sessionId: 'p2' }, { sessionId: 'p3' },
          { sessionId: 'p4' }, { sessionId: 'p5' },
        ]);
      });

      // A prototype key IS a legal slug shape, so it survives the parser by
      // design; the second layer (resumeGrammarFor's own-property check) is what
      // keeps it from passing as a resumable agent. Asserted here so the two
      // layers are never both removed at once.
      it('passes a prototype-key slug through to the grammar check, which rejects it', async () => {
        const got = await clientFor({
          workspaces: [{ id: 'w1', name: '', panes: [
            { sessionId: 'p1', resume: { agent: 'constructor', sessionId: 'conv-1', cwdMatches: true } },
          ] }],
        }).listWorkspaces();
        const parsed = got.workspaces[0].panes[0].resume;
        expect(parsed?.agent).toBe('constructor');
        expect(resumeGrammarFor(parsed?.agent ?? '')).toBeUndefined();
      });
    });
  });

  describe('attach', () => {
    it('emits meta (combined with snapshot) then data in order', async () => {
      const body = META_SNAPSHOT + 'event: data\ndata: aGVsbG8=\n\n';
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}:${e.snapshotB64}`));
      client.onData((e) => received.push(`data:${e.dataB64}`));

      const attachId = client.attach('sess-1');
      expect(typeof attachId).toBe('string');

      await vi.waitFor(() => {
        expect(received).toEqual(['meta:80x24:c25hcHNob3Q=', 'data:aGVsbG8=']);
      }, { timeout: 5_000 });

      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(`${host.origin}/api/stream?session=sess-1&z=1`);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      // M2 — credentialed request, never follow a redirect. No timeout here
      // (long-lived by design) — the abort signal is the attach controller.
      expect(init?.redirect).toBe('error');
    });

    it('reads compressed frames as the plain ones they stand for, in order', async () => {
      const snapshot = Buffer.from('screen '.repeat(400));
      const live = Buffer.from('built ok\r\n'.repeat(300));
      const wire = [encodeStreamFrame('snapshot', snapshot, true), encodeStreamFrame('data', live, true), encodeStreamFrame('data', Buffer.from('$ '), true)];
      expect(wire.map((f) => f.event)).toEqual(['zsnapshot', 'zdata', 'data']);
      const body = `event: meta\ndata: {"cols":80,"rows":24}\n\n${wire.map((f) => `event: ${f.event}\ndata: ${f.data}\n\n`).join('')}`;
      const client = new RemoteHostClient(host, vi.fn(async () => sseResponse([body])) as unknown as typeof fetch);
      const received: string[] = [];
      client.onMeta((e) => received.push(Buffer.from(e.snapshotB64, 'base64').toString()));
      client.onData((e) => received.push(Buffer.from(e.dataB64, 'base64').toString()));
      client.attach('sess-1');
      await vi.waitFor(() => expect(received).toEqual([snapshot.toString(), live.toString(), '$ ']), { timeout: 5_000 });
      client.detachAll();
    });

    it('starts over on a compressed frame that does not inflate, or inflates past the frame limit', async () => {
      const bomb = zlib.deflateRawSync(Buffer.alloc(REMOTE_LIMITS.streamBufferBytes + 1)).toString('base64');
      for (const data of ['AAAA', bomb]) {
        const fetchImpl = vi.fn(async () => sseResponse([`event: meta\ndata: {"cols":80,"rows":24}\n\nevent: zdata\ndata: ${data}\n\nevent: data\ndata: aGVsbG8=\n\n`]));
        const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
        const received: string[] = [];
        client.onData((e) => received.push(e.dataB64));
        client.attach('sess-1');
        await vi.waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThan(1), { timeout: 10_000 });
        client.detachAll();
        expect(received).toEqual([]);
      }
    });

    it('leaves compression out after two frames that do not inflate, though good frames came between them', async () => {
      const urls: string[] = [];
      const fetchImpl = vi.fn(async (url: string) => {
        urls.push(url);
        return url.includes('z=1')
          ? sseResponse([`${META_SNAPSHOT}event: zdata\ndata: AAAA\n\n`])
          : sseResponse([`${META_SNAPSHOT}event: data\ndata: aGVsbG8=\n\n`]);
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
      const received: string[] = [];
      client.onData((e) => received.push(e.dataB64));
      client.attach('sess-1');
      await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), { timeout: 15_000 });
      client.detachAll();
      expect(urls.slice(0, 3).map((u) => u.includes('z=1'))).toEqual([true, true, false]);
      expect(received[0]).toBe('aGVsbG8=');
    }, 20_000);

    // ── geometry-only frames ─────────────────────────────────────────────
    //
    // The daemon answers a resize with `meta` and nothing else: re-sending the
    // window would cost a full ring copy per viewer and every client resets its
    // terminal before replaying one, wiping the viewer's scrollback. A meta
    // held for a snapshot that is never coming is how those resizes used to
    // reach the mirror as nothing at all.
    it('★ dispatches a resize-marked meta as geometry, not as a repaint', async () => {
      const body =
        META_SNAPSHOT +
        'event: meta\ndata: {"cols":100,"rows":40,"resize":true}\n\n' +
        'event: data\ndata: aGVsbG8=\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}`));
      client.onResize((e) => received.push(`resize:${e.cols}x${e.rows}`));
      client.onData((e) => received.push(`data:${e.dataB64}`));

      client.attach('sess-1');
      await vi.waitFor(() => {
        expect(received).toEqual(['meta:80x24', 'resize:100x40', 'data:aGVsbG8=']);
      }, { timeout: 5_000 });
    });

    it('★ releases a bare meta that no snapshot follows, as geometry', async () => {
      // Belt and braces for a peer that omits the marker: a held meta must not
      // sit in the buffer for the rest of the stream.
      const body =
        META_SNAPSHOT +
        'event: meta\ndata: {"cols":120,"rows":30}\n\n' +
        'event: data\ndata: aGVsbG8=\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}`));
      client.onResize((e) => received.push(`resize:${e.cols}x${e.rows}`));
      client.onData((e) => received.push(`data:${e.dataB64}`));

      client.attach('sess-1');
      await vi.waitFor(() => {
        expect(received).toEqual(['meta:80x24', 'resize:120x30', 'data:aGVsbG8=']);
      }, { timeout: 5_000 });
    });

    it('forwards truncated and omittedBytes from meta', async () => {
      const body =
        'event: meta\ndata: {"cols":80,"rows":24,"truncated":true,"omittedBytes":42}\n\n' +
        'event: snapshot\ndata: c25hcHNob3Q=\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      let metaEvent: { truncated?: boolean; omittedBytes?: number } | undefined;
      client.onMeta((e) => {
        metaEvent = e;
      });
      client.attach('sess-1');

      await vi.waitFor(() => {
        expect(metaEvent).toBeDefined();
      }, { timeout: 5_000 });
      expect(metaEvent?.truncated).toBe(true);
      expect(metaEvent?.omittedBytes).toBe(42);
    });

    it('skips comment frames (heartbeat ": ping")', async () => {
      const body = META_SNAPSHOT + ': ping\n\n' + 'event: data\ndata: aGVsbG8=\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta(() => received.push('meta'));
      client.onData((e) => received.push(`data:${e.dataB64}`));
      client.attach('sess-1');

      await vi.waitFor(() => {
        expect(received).toEqual(['meta', 'data:aGVsbG8=']);
      }, { timeout: 5_000 });
    });

    it('ignores unknown event names (e.g. attention) instead of treating them as pane bytes', async () => {
      const body = META_SNAPSHOT + 'event: attention\ndata: {"kind":"notify"}\n\n' + 'event: data\ndata: aGVsbG8=\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta(() => received.push('meta'));
      client.onData((e) => received.push(`data:${e.dataB64}`));
      client.attach('sess-1');

      await vi.waitFor(() => {
        expect(received).toEqual(['meta', 'data:aGVsbG8=']);
      }, { timeout: 5_000 });
      // No extra events snuck through as data.
      expect(received).toHaveLength(2);
    });

    it('emits exit', async () => {
      const body = META_SNAPSHOT + 'event: exit\ndata: 1\n\n';
      const fetchImpl = vi.fn(async () => sseResponse([body]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      let exited = false;
      client.onExit(() => {
        exited = true;
      });
      client.attach('sess-1');

      await vi.waitFor(() => {
        expect(exited).toBe(true);
      }, { timeout: 5_000 });
    });

    it('handles a frame split across multiple stream chunks', async () => {
      const fetchImpl = vi.fn(async () =>
        sseResponse(['event: meta\ndata: {"cols":80', ',"rows":24}\n\nevent: snapshot\ndata: c25hcHNob3Q=\n\n']),
      );
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}`));
      client.attach('sess-1');

      await vi.waitFor(() => {
        expect(received).toEqual(['meta:80x24']);
      }, { timeout: 5_000 });
    });
  });

  describe('detach / detachAll', () => {
    it('detach aborts the stream fetch and stops further events', async () => {
      let abortSignal: AbortSignal | undefined;
      const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
        abortSignal = init?.signal ?? undefined;
        return sseResponse([META_SNAPSHOT]);
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta(() => received.push('meta'));
      const attachId = client.attach('sess-1');

      await vi.waitFor(() => {
        expect(received).toEqual(['meta']);
      }, { timeout: 5_000 });

      client.detach(attachId);
      expect(abortSignal?.aborted).toBe(true);
    });

    it('detachAll aborts every in-flight attach', () => {
      const signals: (AbortSignal | undefined)[] = [];
      const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return sseResponse([META_SNAPSHOT]);
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      client.attach('sess-1');
      client.attach('sess-2');
      client.detachAll();

      for (const s of signals) {
        expect(s?.aborted).toBe(true);
      }
    });
  });

  describe('write', () => {
    it('POSTs the utf8 body to /api/input?session=<id>', async () => {
      const fetchImpl = vi.fn(
        async (_url: string, _init?: RequestInit) => ({ ok: true, status: 204 }) as unknown as Response,
      );
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.write('sess-1', 'hello');

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe(`${host.origin}/api/input?session=sess-1`);
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('hello');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      // M2 — same redirect/timeout policy as listWorkspaces.
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it('serializes rapid writes into sequential POSTs with coalesced bodies', async () => {
      vi.useFakeTimers();
      const bodies: string[] = [];
      let resolveFirst: (() => void) | undefined;
      let callCount = 0;
      const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
        callCount += 1;
        bodies.push(String(init?.body ?? ''));
        if (callCount === 1) {
          // First POST hangs until we let it go, simulating in-flight latency
          // while more writes accumulate behind it.
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { ok: true, status: 204 } as unknown as Response;
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const p1 = client.write('sess-1', 'a');
      // Let the coalescing window elapse so the queue kicks off the first POST.
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // More writes land while the first POST is in flight — they should
      // coalesce into a single second POST, not fire concurrently.
      const p2 = client.write('sess-1', 'b');
      const p3 = client.write('sess-1', 'c');
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchImpl).toHaveBeenCalledTimes(1); // still just the first, in flight

      resolveFirst?.();
      await vi.advanceTimersByTimeAsync(10); // coalescing window
      await Promise.resolve();
      await Promise.resolve();

      await vi.waitFor(() => {
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      }, { timeout: 5_000 });

      await Promise.all([p1, p2, p3]);
      expect(bodies).toEqual(['a', 'bc']);
    });

    it('rejects with the server message verbatim on a 403', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: 'read-only: server started without --allow-input' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await expect(client.write('sess-1', 'x')).rejects.toThrow(
        'read-only: server started without --allow-input',
      );
    });
  });

  describe('refresh', () => {
    it('re-opens the stream for a fresh meta, and the superseded stream stays silent', async () => {
      vi.useFakeTimers();
      try {
        const streams: string[][] = [
          [META_SNAPSHOT],
          ['event: meta\ndata: {"cols":120,"rows":40}\n\n' + 'event: snapshot\ndata: c25hcHNob3Q=\n\n'],
        ];
        const fetchImpl = vi.fn(async () => sseResponse(streams.shift() ?? []));
        const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
        const received: string[] = [];
        client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}`));
        const attachId = client.attach('sess-1');
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(received).toEqual(['meta:80x24']), { timeout: 5_000 });

        client.refresh(attachId);
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(received).toEqual(['meta:80x24', 'meta:120x40']), { timeout: 5_000 });

        // The aborted first stream must not schedule a reconnect of its own.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is a no-op for an unknown or detached attach', () => {
      const fetchImpl = vi.fn(async () => sseResponse([]));
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);
      client.refresh('nope');
      const id = client.attach('sess-1');
      client.detach(id);
      client.refresh(id);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  describe('reconnect', () => {
    it('schedules a jittered backoff reconnect on stream error and re-emits meta+snapshot', async () => {
      vi.useFakeTimers();
      let call = 0;
      const fetchImpl = vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return erroringStreamResponse();
        }
        return sseResponse([META_SNAPSHOT]);
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const received: string[] = [];
      client.onMeta((e) => received.push(`meta:${e.cols}x${e.rows}`));
      client.attach('sess-1');

      // First fetch errors asynchronously; allow microtasks to run.
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      // Backoff base is 1s +/- 30% jitter — advancing well past the max
      // possible delay (1.3s) guarantees the retry fires.
      await vi.advanceTimersByTimeAsync(1500);

      await vi.waitFor(() => {
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      }, { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => {
        expect(received).toEqual(['meta:80x24']);
      }, { timeout: 5_000 });
    });

    it('gives up after 5 consecutive failed reconnects, emits onError, and schedules no further retries', async () => {
      vi.useFakeTimers();
      const fetchImpl = vi.fn(async () => {
        throw new Error('connect failed');
      });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const errors: Array<{ attachId: string; message: string }> = [];
      client.onError((e) => errors.push(e));
      const attachId = client.attach('sess-1');

      // Drain the initial attach failure plus 5 reconnect attempts. Max
      // backoff step is 5s +/- 30% jitter, so 7s per round is always enough.
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(7000);
      }

      expect(errors).toEqual([{ attachId, message: 'connect failed' }]);
      // Initial attempt (1) + 5 retries = 6 total fetch calls, never a 7th.
      const callsAtGiveUp = fetchImpl.mock.calls.length;
      expect(callsAtGiveUp).toBe(6);

      await vi.advanceTimersByTimeAsync(20000);
      expect(fetchImpl.mock.calls.length).toBe(callsAtGiveUp);
    });

    // M3 — the reconnect counter used to reset at pumpStream ENTRY (right
    // after headers, before any frame). A server that accepts the request
    // (200 + body) but then drops the stream before sending a single frame
    // hit that reset every time, so reconnectAttempt could never climb past
    // MAX_RECONNECT_ATTEMPTS and the retry loop ran forever. It must count
    // toward the cap exactly like a fetch-level failure does.
    it('a connect that succeeds at header level but dies before any frame still counts toward the reconnect cap', async () => {
      vi.useFakeTimers();
      // Every attempt: headers come back 200 OK, but the body stream errors
      // immediately — no meta/data frame is ever read.
      const fetchImpl = vi.fn(async () => erroringStreamResponse());
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const errors: Array<{ attachId: string; message: string }> = [];
      client.onError((e) => errors.push(e));
      client.attach('sess-1');

      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(7000);
      }

      expect(errors).toHaveLength(1);
      const callsAtGiveUp = fetchImpl.mock.calls.length;
      expect(callsAtGiveUp).toBe(6); // initial + 5 retries, never unbounded

      await vi.advanceTimersByTimeAsync(20000);
      expect(fetchImpl.mock.calls.length).toBe(callsAtGiveUp); // no further retries after giving up
    });
  });

  describe('resizeSession (#1322, reuses #766)', () => {
    it('POSTs cols/rows to /api/sessions/:id/resize with the Bearer token', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ cols: 100, rows: 30, owner: 'phone' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`${host.origin}/api/sessions/web-1/resize`);
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${host.token}`);
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.parse(init.body as string)).toEqual({ cols: 100, rows: 30 });
      expect(result).toEqual({ ok: true, cols: 100, rows: 30 });
    });

    it('percent-encodes the session id into the path', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ cols: 80, rows: 24 }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      await client.resizeSession('a/../b', 80, 24);

      expect((fetchImpl.mock.calls[0] as unknown as [string])[0])
        .toBe(`${host.origin}/api/sessions/a%2F..%2Fb/resize`);
    });

    // The ownership rule this method is on the receiving end of
    // (WebTerminalServer.ts's handleSessionResize): a desk viewer on the
    // remote host owns the size right now. An EXPECTED refusal, not a
    // transport failure — resolves `{ ok: false }` rather than throwing.
    it('resolves ok:false, not a throw, on 409 desk-owns-size', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({ error: 'desk-owns-size', cols: 151, rows: 47, owner: 'desk' }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(result).toEqual({ ok: false, reason: 'desk-owns-size' });
    });

    it('resolves ok:false on a rate-limited (429) response', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 429,
        json: async () => ({ error: 'resize-too-often', cols: 80, rows: 24, retryAfterMs: 100 }),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(result).toEqual({ ok: false, reason: 'resize-too-often' });
    });

    it('resolves ok:false with a generic HTTP status when the error body is not JSON', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => { throw new Error('not json'); },
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(result).toEqual({ ok: false, reason: 'HTTP 500' });
    });

    it('resolves ok:false rather than throwing when fetch itself rejects (host unreachable)', async () => {
      const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(result).toEqual({ ok: false, reason: 'ECONNREFUSED' });
    });

    it('resolves ok:false when the 200 body carries no geometry', async () => {
      const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({}),
      }) as unknown as Response);
      const client = new RemoteHostClient(host, fetchImpl as unknown as typeof fetch);

      const result = await client.resizeSession('web-1', 100, 30);

      expect(result.ok).toBe(false);
    });
  });
});
