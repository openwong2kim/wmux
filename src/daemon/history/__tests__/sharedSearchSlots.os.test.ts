// @wmux-lane integration
// It starts the web server on a real loopback port and fetches from it.
// The web route GET /api/search and the MCP history search count against one
// set of daemon-wide slots.
import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { WebTerminalServer } from '../../web/WebTerminalServer';
import { SearchAdmission, SearchSlots } from '../../web/hostSearch';
import { createHistoryRefCodec, createHistorySearch } from '../historySearch';
import type { ChatBridge, ChatResolution } from '../../chat/chatBridge';
import type { DaemonSessionManager } from '../../DaemonSessionManager';

const pane = {
  meta: {
    id: 's1', incarnationId: 's1-inc', env: {}, cwd: '/tmp', spawnCwd: '/tmp', state: 'detached', cols: 80, rows: 24,
    lastActivity: '2026-09-01T00:00:00.000Z', createdAt: '2026-08-01T00:00:00.000Z',
  },
  ringBuffer: { readAll: () => Buffer.from(''), totalBytesWritten: 0 },
  bridge: new EventEmitter(),
};

describe('daemon-wide search slots', () => {
  let server: WebTerminalServer | null = null;
  afterEach(async () => { if (server?.isRunning) await server.stop(); });

  it('two web searches leave no slot for the MCP search, and two taken slots refuse the web route', async () => {
    const slots = new SearchSlots();
    let release!: () => void;
    let gate: Promise<void> | null = new Promise<void>((resolve) => { release = resolve; });
    let resolves = 0;
    const chat = {
      resolve: async (): Promise<ChatResolution> => {
        resolves += 1;
        if (gate) await gate;
        return { source: 'none', status: { reason: 'none' } } as unknown as ChatResolution;
      },
      managedSnapshot: () => null,
    } as unknown as ChatBridge;
    const sessionManager = Object.assign(new EventEmitter(), {
      getSession: (id: string) => (id === 's1' ? pane : undefined),
      listManagedSessions: () => [pane],
      listLiveSessions: () => [{ ...pane.meta }],
    }) as unknown as DaemonSessionManager;
    server = new WebTerminalServer({
      sessionManager, chat: () => chat, searchSlots: slots, log: () => undefined, assetsDir: os.tmpdir(),
    });
    const info = await server.start({ port: 0, host: '127.0.0.1', allowInput: false, allowUpload: false, allowTranscript: true });
    const url = `http://127.0.0.1:${server.status().port}/api/search?q=needle&scope=turns`;
    const headers = { Authorization: `Bearer ${info.token as string}` };
    const history = createHistorySearch({
      sessions: () => [pane as never],
      turns: async () => ({ kind: 'skip', reason: 'none' }),
      slots,
      admission: new SearchAdmission(() => Date.now()),
      refs: createHistoryRefCodec(Buffer.alloc(32, 1)),
      now: () => Date.now(),
    });

    // One running web search plus one slot taken elsewhere: the MCP search is refused.
    const running = fetch(url, { headers });
    const deadline = Date.now() + 2000;
    while (resolves < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(slots.inFlight).toBe(1);
    expect(slots.take()).toBe(true);
    expect(await history({ workspaceId: 'ws', live: ['s1'], closed: [], query: 'needle' })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    // ...and the web route is refused too.
    expect((await fetch(url, { headers })).status).toBe(429);
    gate = null;
    release();
    expect((await running).status).toBe(200);
    slots.release();
    expect(slots.inFlight).toBe(0);
    expect((await history({ workspaceId: 'ws', live: ['s1'], closed: [], query: 'needle' })).ok).toBe(true);
  });
});
