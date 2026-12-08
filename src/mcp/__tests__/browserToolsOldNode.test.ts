import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/**
 * On a Node older than playwright-core accepts, a browser tool returns the
 * refusal and the same MCP server keeps answering its other tools. The only
 * mock is wmux-client's sendRpc, at the RPC boundary.
 */

const { mockSendRpc } = vi.hoisted(() => ({ mockSendRpc: vi.fn() }));

vi.mock('../wmux-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../wmux-client')>();
  return { ...actual, sendRpc: mockSendRpc };
});

import { createWmuxServer } from '../index';

const realNode = process.versions.node;
afterEach(() => {
  Object.defineProperty(process.versions, 'node', { value: realNode, configurable: true });
});

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: 'text'; text: string }[];
  };
  return { isError: result.isError, text: result.content.map((c) => c.text).join('\n') };
}

describe('browser tools on Node 18', () => {
  it('refuses the browser call and the server still answers another tool', async () => {
    mockSendRpc.mockImplementation(async (method: string) => {
      if (method === 'deck.resolveCommanderWorkspace') return { workspaceId: 'ws-brain' };
      if (method === 'browser.cdp.info') return { workspaceBackend: 'chrome', cdpPort: 9, targets: [] };
      if (method === 'workspace.list') return { workspaces: [{ id: 'ws-brain', name: 'Brain' }] };
      return {};
    });
    const server = createWmuxServer({
      envWorkspaceHint: '', envPtyHint: '', commanderToken: 'commander-token', commanderMode: false,
      coreMode: false, callerPid: process.pid, callerPpid: null,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit(${code})`); }) as never);
    Object.defineProperty(process.versions, 'node', { value: '18.20.4', configurable: true });

    const browser = await callTool(client, 'browser_emulate', { device: 'iPhone 13' });
    expect(browser.isError).toBe(true);
    expect(browser.text).toContain('The browser tools need Node.js 20 or later');

    const other = await callTool(client, 'workspace_list');
    expect(other.isError).toBeFalsy();
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });
});
