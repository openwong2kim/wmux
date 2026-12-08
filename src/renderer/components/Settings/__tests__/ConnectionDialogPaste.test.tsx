// @vitest-environment jsdom
// The connection dialog's paste box: a pasted config fills the form for
// review, the pasted text is cleared once read, and no value shows in words.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ConnectionDialog } from '../ConnectionDialog';
import type { BotConnectorPort } from '../../Room/botConnectors';
import type { ConnectorListResult, ConnectorView } from '../../../../shared/botConnector';
import type { FactoryBotRow } from '../../Room/factoryPorts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key);
const DUMMY = 'dummy-paste-value-4b7e19';

function fakePort(names: string[] = []): BotConnectorPort & { save: ReturnType<typeof vi.fn> } {
  const views = names.map((name, i) => ({ id: `con-0000000${i}`, name } as unknown as ConnectorView));
  return {
    available: true,
    list: vi.fn(async () => ({ ok: true as const, connectors: views })),
    save: vi.fn(async () => ({ ok: true as const, connector: views[0] })),
    remove: vi.fn(async () => ({ ok: true as const, deletedKeys: [], keptKeys: [] })),
    setOffForBot: vi.fn(async () => ({ ok: true as const, connector: views[0] })),
    setEnabled: vi.fn(async () => ({ ok: true as const, connector: views[0] })),
  };
}

const bot = (id: string) => ({ bot: { id, name: id, role: 'lead', workspaceId: 'ws-1', version: 1, engine: { kind: 'claude-sdk' }, triggers: [], budget: {}, enabled: true, createdAt: 1, updatedAt: 1 }, status: null }) as unknown as FactoryBotRow;

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => { act(() => root?.unmount()); root = null; host?.remove(); });

async function mount(node: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root?.render(node); });
}
const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function type(el: HTMLElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function paste(text: string) {
  const box = q('[data-testid="connection-paste"]') as HTMLTextAreaElement;
  await act(async () => { type(box, text); });
  await act(async () => { q('[data-testid="connection-paste-fill"]')?.click(); });
  await tick();
}

describe('ConnectionDialog: paste a config', () => {
  it('fills command, arguments and a masked key row, then clears the pasted text', async () => {
    const port = fakePort();
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={port} />);
    await paste(JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY } } } }));
    expect((q('[data-testid="connection-paste"]') as HTMLTextAreaElement).value).toBe('');
    expect((q('[data-testid="connection-name"]') as HTMLInputElement).value).toBe('github');
    expect((q('[data-testid="connection-command"]') as HTMLInputElement).value).toBe('npx');
    expect((q('[data-testid="connection-args"]') as HTMLTextAreaElement).value).toBe('-y\n@modelcontextprotocol/server-github');
    const key = q('[data-testid="connection-key-value-0"]') as HTMLInputElement;
    expect(key.type).toBe('password');
    expect(key.value).toBe(DUMMY);
    expect(q('[data-testid="connection-paste-off"]')).not.toBeNull();
    expect(q('[data-testid="connection-paste-runs"]')).not.toBeNull();
    // No pasted value anywhere in the dialog's text.
    expect(q('[data-testid="connection-dialog"]')?.textContent).not.toContain(DUMMY);
  });

  it('saves the draft off, with no tools and no bots, and the key value once', async () => {
    const port = fakePort();
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={port} />);
    await paste(`claude mcp add --transport http sentry https://mcp.sentry.dev/mcp -H "Authorization: Bearer ${DUMMY}"`);
    await act(async () => { q('[data-testid="connection-save"]')?.click(); });
    await tick();
    const req = port.save.mock.calls[0][0];
    expect(req.connector).toMatchObject({ name: 'sentry', transport: 'http', enabled: false, tools: { mode: 'listed', allowed: [] }, scope: { kind: 'bots', botIds: [] } });
    expect(req.connector.secrets).toEqual([{ secret: 'SENTRY_MCP_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }]);
    expect(JSON.stringify(req.connector)).not.toContain(DUMMY);
    expect(req.keyValues).toEqual({ SENTRY_MCP_TOKEN: DUMMY });
  });

  it('keeps the scope on the bot whose page opened it, and takes a free name', async () => {
    const port = fakePort(['linear']);
    await mount(<ConnectionDialog t={t} bots={[bot('bot-0000000a')]} presetBotId="bot-0000000a" onClose={() => undefined} port={port} />);
    await paste('https://mcp.linear.app/mcp');
    expect((q('[data-testid="connection-name"]') as HTMLInputElement).value).toBe('linear-2');
    await act(async () => { q('[data-testid="connection-save"]')?.click(); });
    await tick();
    expect(port.save.mock.calls[0][0].connector.scope).toEqual({ kind: 'bots', botIds: ['bot-0000000a'] });
  });

  it('several servers: a pick fills one and the list is dropped', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste('https://mcp.linear.app/mcp\nnpx -y @scope/server-postgres');
    const pick = q('[data-testid="connection-paste-pick"]') as HTMLSelectElement;
    expect(pick).not.toBeNull();
    expect(host.textContent).toContain('connectors.paste.found(2)');
    await act(async () => {
      pick.value = '1';
      pick.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect((q('[data-testid="connection-name"]') as HTMLInputElement).value).toBe('postgres');
    expect(q('[data-testid="connection-paste-pick"]')).toBeNull();
  });

  it('a refusal names the field, not the value, and clears the pasted text', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste(`{"command": "npx", "env": {"MODE": "\${MODE}", "X": "${DUMMY}"}}`);
    const err = q('[data-testid="connection-paste-error"]');
    expect(err?.textContent).toBe('connectors.paste.refusal.envValue(MODE)');
    expect((q('[data-testid="connection-paste"]') as HTMLTextAreaElement).value).toBe('');
    expect(q('[data-testid="connection-dialog"]')?.textContent).not.toContain(DUMMY);
  });

  it('lists a skipped entry by name with its reason', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste(JSON.stringify({ mcpServers: { ok: { url: 'https://x.dev/mcp' }, odd: { url: 'https://x.dev/mcp', cwd: DUMMY } } }));
    const skipped = q('[data-testid="connection-paste-skipped"]');
    expect(skipped?.textContent).toBe('connectors.paste.skipped(odd,connectors.paste.refusal.unsupportedKey(cwd))');
    expect(skipped?.textContent).not.toContain(DUMMY);
  });

  it('a preset picked after a paste takes the paste notes away', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste('https://mcp.linear.app/mcp');
    expect(q('[data-testid="connection-paste-off"]')).not.toBeNull();
    await act(async () => { q('[data-connection-preset="github"]')?.click(); });
    expect(q('[data-testid="connection-paste-off"]')).toBeNull();
  });

  it('a preset takes away a refusal, a skipped list and an open picker', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste(JSON.stringify({ mcpServers: { a1: { url: 'https://x.dev/mcp' }, b1: { url: 'https://y.dev/mcp' }, odd: { url: 'https://x.dev/mcp', cwd: '/tmp' } } }));
    expect(q('[data-testid="connection-paste-pick"]')).not.toBeNull();
    expect(q('[data-testid="connection-paste-skipped"]')).not.toBeNull();
    await act(async () => { q('[data-connection-preset="github"]')?.click(); });
    expect(q('[data-testid="connection-paste-pick"]')).toBeNull();
    expect(q('[data-testid="connection-paste-skipped"]')).toBeNull();
    await paste('npx server $HOME');
    expect(q('[data-testid="connection-paste-error"]')).not.toBeNull();
    await act(async () => { q('[data-connection-preset="github"]')?.click(); });
    expect(q('[data-testid="connection-paste-error"]')).toBeNull();
  });

  it('a preset picked while a fill waits on the library is kept', async () => {
    const port = fakePort();
    let release: () => void = () => undefined;
    port.list = vi.fn(() => new Promise<ConnectorListResult>((resolve) => { release = () => resolve({ ok: true, connectors: [] }); }));
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={port} />);
    const box = q('[data-testid="connection-paste"]') as HTMLTextAreaElement;
    await act(async () => { type(box, 'https://mcp.linear.app/mcp'); });
    await act(async () => { q('[data-testid="connection-paste-fill"]')?.click(); });
    await act(async () => { q('[data-connection-preset="github"]')?.click(); });
    await act(async () => { release(); });
    await tick();
    expect((q('[data-testid="connection-name"]') as HTMLInputElement).value).toBe('github');
    expect(q('[data-testid="connection-paste-off"]')).toBeNull();
  });

  it('refuses values the form would change on save', async () => {
    await mount(<ConnectionDialog t={t} bots={[]} onClose={() => undefined} port={fakePort()} />);
    await paste('{"command":"npx","args":["", " x "]}');
    expect(q('[data-testid="connection-paste-error"]')?.textContent).toBe('connectors.paste.refusal.invalid(args)');
    expect((q('[data-testid="connection-command"]') as HTMLInputElement).value).toBe('');
    await paste('{"command":"npx","args":["x"],"env":{"MODE":" x "}}');
    expect(q('[data-testid="connection-paste-error"]')?.textContent).toBe('connectors.paste.refusal.invalid(env)');
  });

  it('has no paste box when editing a connection', async () => {
    const editing = { id: 'con-00000001', name: 'gh', transport: 'http', remote: { url: 'https://x.dev/mcp', headers: {} }, secrets: [], tools: { mode: 'all', blocked: [] }, scope: { kind: 'all' }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1, missingKeys: [] } as ConnectorView;
    await mount(<ConnectionDialog t={t} bots={[]} editing={editing} onClose={() => undefined} port={fakePort()} />);
    expect(q('[data-testid="connection-paste"]')).toBeNull();
  });
});
