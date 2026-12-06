import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runHistorySearchTool } from '../historySearch';

describe('wmux_search_history tool', () => {
  it('sends the query or the ref and nothing that names a workspace or pane', async () => {
    const sendRpc = vi.fn(async () => ({ ok: true, mode: 'search', results: [] }));
    await runHistorySearchTool({ query: 'jwt', limit: 5, scope: 'turns' }, { sendRpc });
    expect(sendRpc).toHaveBeenLastCalledWith('history.search', { query: 'jwt', limit: 5, scope: 'turns' });
    await runHistorySearchTool({ ref: 'h1.a.b' }, { sendRpc });
    expect(sendRpc).toHaveBeenLastCalledWith('history.search', { ref: 'h1.a.b' });
  });

  it('needs exactly one of query and ref, and reports a refusal as an error', async () => {
    const sendRpc = vi.fn(async () => ({ ok: false, error: { code: 'NOT_A_PANE', message: 'no' } }));
    expect((await runHistorySearchTool({}, { sendRpc })).isError).toBe(true);
    expect((await runHistorySearchTool({ query: 'jwt', ref: 'h1.a.b' }, { sendRpc })).isError).toBe(true);
    expect(sendRpc).not.toHaveBeenCalled();
    expect((await runHistorySearchTool({ query: 'jwt' }, { sendRpc })).isError).toBe(true);
  });

  it('stops before the call when the server cannot tie it to its pane', async () => {
    const sendRpc = vi.fn();
    const r = await runHistorySearchTool({ query: 'jwt' }, { sendRpc, refuseUnattributed: async () => { throw new Error('shared server'); } });
    expect(r.isError).toBe(true);
    expect(sendRpc).not.toHaveBeenCalled();
  });
});

describe('wmux_search_history registration', () => {
  it('resolves identity like the browser tools: an attested WSL claim is installed, no workspace is created', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
    const block = src.slice(src.indexOf('registerHistorySearchTool(server, {'), src.indexOf('registerHistorySearchTool(server, {') + 900);
    expect(block).toMatch(/resolveWorkspaceId: \(\) => requireBrowserWorkspaceId\(\{ claim: false \}\)/);
  });
});
