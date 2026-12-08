// A background worker that attaches with no browserContextId, against the
// playwright-core the MCP bundle ships. Chrome reports a component
// extension's service worker this way; the MCP server holds a connectOverCDP
// connection to Chrome and must outlive such an attach.
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { deliberateSleep } from '../../../test-utils/waitFor';

const BROWSER_PATH = '/devtools/browser/fake';
const WORKER_SESSION = 'worker-session-1';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface FakeBrowser {
  endpoint: string;
  /** Every CDP command received, in order. */
  commands: Array<{ method: string; params?: { sessionId?: string }; sessionId?: string }>;
  /** Sends a CDP event on the root session of the open connection. */
  emit: (method: string, params: object) => void;
}

/** A fake browser that answers what connectOverCDP asks and nothing more. */
async function fakeBrowser(): Promise<FakeBrowser> {
  const commands: FakeBrowser['commands'] = [];
  let socket: WebSocket | null = null;
  const server: Server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, sock, head) => {
    if (req.url !== BROWSER_PATH) { sock.destroy(); return; }
    wss.handleUpgrade(req, sock, head, (ws) => {
      socket = ws;
      ws.on('message', (data) => {
        const c = JSON.parse(data.toString()) as { id: number; method: string; params?: { sessionId?: string }; sessionId?: string };
        commands.push({ method: c.method, params: c.params, sessionId: c.sessionId });
        const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: c.id, result, ...(c.sessionId !== undefined && { sessionId: c.sessionId }) }));
        switch (c.method) {
          case 'Target.detachFromTarget':
            // Chrome resolves the session in the attachment table of the
            // session the command arrives on: the worker hangs off the root.
            if (c.sessionId !== undefined) {
              ws.send(JSON.stringify({ id: c.id, sessionId: c.sessionId, error: { code: -32602, message: 'No session with given id' } }));
              return;
            }
            reply({});
            return;
          case 'Browser.getVersion':
            reply({ protocolVersion: '1.3', product: 'Chrome/140.0.0.0', revision: '@0', userAgent: 'Mozilla/5.0 Chrome/140.0.0.0', jsVersion: '14.0' });
            return;
          case 'Target.getBrowserContexts':
            reply({ browserContextIds: [] });
            return;
          case 'Target.attachToBrowserTarget':
            reply({ sessionId: 'browser-session-1' });
            return;
          default:
            reply({});
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    socket?.terminate();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    endpoint: `ws://127.0.0.1:${(server.address() as AddressInfo).port}${BROWSER_PATH}`,
    commands,
    emit: (method, params) => socket?.send(JSON.stringify({ method, params })),
  };
}

describe('a background worker with no browser context attaches', () => {
  it('is detached, and the connection stays up with no unhandled rejection', async () => {
    const require = createRequire(__filename);
    const { buildPlaywrightChunk } = require('../../../../scripts/lib/playwright-chunk.cjs') as { buildPlaywrightChunk: (dir: string) => Promise<string> };
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-pw-chunk-'));
    cleanups.push(() => fs.rmSync(out, { recursive: true, force: true }));
    const bundled = require(await buildPlaywrightChunk(out)) as typeof import('playwright-core');

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    cleanups.push(() => { process.off('unhandledRejection', onRejection); });

    const fake = await fakeBrowser();
    const browser = await bundled.chromium.connectOverCDP(fake.endpoint, { timeout: 10_000 });
    cleanups.push(() => browser.close().catch(() => undefined));

    fake.emit('Target.attachedToTarget', {
      sessionId: WORKER_SESSION,
      targetInfo: {
        targetId: 'worker-target-1',
        type: 'service_worker',
        title: 'Service Worker',
        url: 'chrome-extension://component/background.js',
        attached: true,
        canAccessOpener: false,
      },
      waitingForDebugger: true,
    });

    await vi.waitFor(() => {
      // Sent on the root session, where the worker is attached.
      expect(fake.commands).toContainEqual({ method: 'Target.detachFromTarget', params: { sessionId: WORKER_SESSION }, sessionId: undefined });
    }, { timeout: 5_000 });
    await deliberateSleep(100, 'a rejection from the attach handler lands on a later tick than the detach');
    expect(rejections).toEqual([]);
    expect(browser.isConnected()).toBe(true);
    const session = await browser.newBrowserCDPSession();
    await expect(session.send('Browser.getVersion')).resolves.toMatchObject({ product: 'Chrome/140.0.0.0' });
  }, 120_000);
});
