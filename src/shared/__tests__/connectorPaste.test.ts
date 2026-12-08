// Cases adapted from stablyai/orca@99b483726 (src/shared/bot-tool-paste.test.ts), MIT,
// Copyright (c) 2026 Lovecast Inc. See THIRD_PARTY_NOTICES.md.
// @wmux-lane unit
// 'win32' here is only a platform name passed to a pure parser; nothing reaches the OS.
import { describe, expect, it } from 'vitest';
import { parseConnectorShape } from '../botConnector';
import { connectorPasteMessage, parseConnectorPaste, type ConnectorPasteResult } from '../connectorPaste';

// Key-shaped dummies, built at run time so no literal looks like a real key.
const GH = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const SK = 's' + 'k-' + 'proj-' + 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2';
const PLAIN = 'dummy-value-7f3a91c2';

const paste = (text: string, platform: NodeJS.Platform = 'darwin', taken?: Set<string>) => parseConnectorPaste(text, platform, taken);

function servers(r: ConnectorPasteResult) {
  if (!r.ok) throw new Error(`refused: ${r.refusal.code}`);
  for (const s of r.servers) {
    // Every draft is one main would accept as it stands.
    const shape = parseConnectorShape(s.draft, 'darwin');
    if (!shape.ok) throw new Error(`draft refused by main: ${shape.field} ${shape.message}`);
  }
  return r.servers;
}

const refusal = (r: ConnectorPasteResult) => (r.ok ? null : r.refusal);

describe('parseConnectorPaste: accepted shapes', () => {
  it('reads an mcpServers block, with SSE carried as SSE', () => {
    const got = servers(paste(JSON.stringify({
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: PLAIN } },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { 'X-Team': 'a' } },
        old: { type: 'sse', url: 'https://example.com/sse' },
      },
    })));
    expect(got.map((s) => s.draft.name)).toEqual(['github', 'linear', 'old']);
    expect(got[0].draft.stdio).toEqual({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: {} });
    expect(got[0].draft.secrets).toEqual([{ secret: 'GITHUB_PERSONAL_ACCESS_TOKEN', as: 'env' }]);
    expect(got[0].keyValues).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: PLAIN });
    expect(got[1].draft.remote).toEqual({ url: 'https://mcp.linear.app/mcp', headers: { 'X-Team': 'a' } });
    expect(got[2].draft.transport).toBe('sse');
  });

  it('makes drafts that are off, with no tools and no bots', () => {
    const [s] = servers(paste('https://mcp.linear.app/mcp'));
    expect(s.draft).toMatchObject({ enabled: false, tools: { mode: 'listed', allowed: [] }, scope: { kind: 'bots', botIds: [] } });
  });

  it('reads a copied entry fragment, a bare entry and a servers block', () => {
    expect(servers(paste('"my.server": { "httpUrl": "https://mcp.example.com/mcp" }'))[0].draft).toMatchObject({ name: 'my-server', remote: { url: 'https://mcp.example.com/mcp' } });
    expect(servers(paste('{ "command": "uvx", "args": ["mcp-server-fetch"] }'))[0].draft).toMatchObject({ name: 'fetch', stdio: { command: 'uvx', args: ['mcp-server-fetch'] } });
    expect(servers(paste('{ "servers": { "a-b": { "url": "https://x.dev/mcp" } } }'))[0].draft.name).toBe('a-b');
  });

  it('reads claude mcp add lines as Claude saves them', () => {
    const got = servers(paste([
      '$ claude mcp add --transport http sentry https://mcp.sentry.dev/mcp -H "Authorization: Bearer ' + PLAIN + '"',
      'claude mcp add -s user -e API_KEY=' + PLAIN + ' B=2 airtable -- npx -y airtable-mcp-server',
      'claude mcp add-json weather \'{"type":"stdio","command":"/bin/weather","args":["--x"]}\'',
      'claude mcp add fs \\',
      '  npx @modelcontextprotocol/server-filesystem /tmp',
      'claude mcp add --transport sse legacy https://x.dev/sse',
    ].join('\n')));
    expect(got.map((s) => s.draft.name)).toEqual(['sentry', 'airtable', 'weather', 'fs', 'legacy']);
    expect(got[0].draft.secrets).toEqual([{ secret: 'SENTRY_MCP_TOKEN', as: 'header', header: 'Authorization', scheme: 'bearer' }]);
    expect(got[0].draft.remote?.headers).toEqual({});
    expect(got[0].keyValues).toEqual({ SENTRY_MCP_TOKEN: PLAIN });
    expect(got[1].draft.stdio).toEqual({ command: 'npx', args: ['-y', 'airtable-mcp-server'], env: { B: '2' } });
    expect(got[1].keyValues).toEqual({ API_KEY: PLAIN });
    expect(got[2].draft.stdio).toEqual({ command: '/bin/weather', args: ['--x'], env: {} });
    expect(got[3].draft.stdio?.args).toEqual(['@modelcontextprotocol/server-filesystem', '/tmp']);
    expect(got[4].draft.transport).toBe('sse');
  });

  it('reads codex mcp add lines', () => {
    const got = servers(paste('codex mcp add docs --env MODE=x -- uvx docs-mcp --port 1\ncodex mcp add ctx --url https://mcp.context7.com/mcp'));
    expect(got[0].draft).toMatchObject({ name: 'docs', stdio: { command: 'uvx', args: ['docs-mcp', '--port', '1'], env: { MODE: 'x' } } });
    expect(got[1].draft).toMatchObject({ name: 'ctx', remote: { url: 'https://mcp.context7.com/mcp' } });
  });

  it('keeps the plain URL and command forms, naming them from host and package', () => {
    const got = servers(paste('https://mcp.linear.app/mcp\nFOO=1 npx -y @scope/server-postgres'));
    expect(got[0].draft.name).toBe('linear');
    expect(got[1].draft).toMatchObject({ name: 'postgres', stdio: { command: 'npx', args: ['-y', '@scope/server-postgres'], env: { FOO: '1' } } });
  });

  it('reads a quoted Windows executable as a command, not JSON', () => {
    const r = paste('"C:\\Program Files\\mcp\\server.exe" --stdio', 'win32');
    expect(r.ok && r.servers[0].draft.stdio).toEqual({ command: 'C:\\Program Files\\mcp\\server.exe', args: ['--stdio'], env: {} });
  });

  it('handles --env=FOO=bar, escaped dollar signs and add-json flags', () => {
    expect(servers(paste('claude mcp add --env=FOO=bar=1 srv -- npx server'))[0].draft.stdio?.env).toEqual({ FOO: 'bar=1' });
    expect(servers(paste('claude mcp add --transport http gh https://x.dev/mcp -H "X-Note: a\\$b"'))[0].draft.remote?.headers).toEqual({ 'X-Note': 'a$b' });
    expect(servers(paste('claude mcp add-json -s user -- weather \'{"type":"stdio","command":"/bin/weather"}\''))[0].draft.name).toBe('weather');
    expect(servers(paste('claude mcp add-json weather \'{"type":"stdio","command":"/bin/weather"}\' --scope=user'))[0].draft.name).toBe('weather');
  });

  it('turns secret headers into keys: Bearer, and a raw API-key header', () => {
    const [s] = servers(paste(JSON.stringify({ notion: { url: 'https://mcp.notion.com/mcp', headers: { 'X-API-Key': PLAIN, Accept: 'text/event-stream' } } })));
    expect(s.draft.secrets).toEqual([{ secret: 'NOTION_X_API_KEY', as: 'header', header: 'X-API-Key', scheme: 'raw' }]);
    expect(s.draft.remote?.headers).toEqual({ Accept: 'text/event-stream' });
    expect(s.keyValues).toEqual({ NOTION_X_API_KEY: PLAIN });
  });

  it('makes a placeholder in a key slot a key with no value', () => {
    const [s] = servers(paste(JSON.stringify({ gh: { command: 'npx', args: ['server-github'], env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } } })));
    expect(s.draft.secrets).toEqual([{ secret: 'GITHUB_TOKEN', as: 'env' }]);
    expect(s.keyValues).toEqual({});
    const [h] = servers(paste('claude mcp add --transport http xy https://x.dev/mcp -H "Authorization: Bearer <YOUR_TOKEN>"'));
    expect(h.draft.secrets[0].secret).toBe('XY_MCP_TOKEN');
    expect(h.keyValues).toEqual({});
  });

  it('takes names free in the library, and minted key names follow', () => {
    const got = servers(paste('claude mcp add --transport http sentry https://x.dev/mcp -H "Authorization: Bearer ' + PLAIN + '"', 'darwin', new Set(['sentry'])));
    expect(got[0].draft.name).toBe('sentry-2');
    expect(got[0].draft.secrets[0].secret).toBe('SENTRY_2_MCP_TOKEN');
    expect(got[0].keyValues).toEqual({ SENTRY_2_MCP_TOKEN: PLAIN });
  });

  it('normalises names to connection names and steps around reserved ones', () => {
    expect(servers(paste('{"mcpServers":{"My_Server.v2":{"url":"https://x.dev/mcp"}}}'))[0].draft.name).toBe('my-server-v2');
    expect(servers(paste('{"mcpServers":{"claude-tools":{"url":"https://x.dev/mcp"}}}'))[0].draft.name).toBe('my-claude-tools');
  });

  it('skips a block entry it cannot read and keeps the rest', () => {
    const r = paste(JSON.stringify({ mcpServers: { ok: { url: 'https://x.dev/mcp' }, odd: { url: 'https://x.dev/mcp', cwd: '/tmp' } } }));
    expect(r.ok && r.servers.map((s) => s.draft.name)).toEqual(['ok']);
    expect(r.ok && r.skipped).toEqual([{ name: 'odd', refusal: { code: 'unsupportedKey', subject: 'cwd' } }]);
  });
});

describe('parseConnectorPaste: refusals', () => {
  const cases: Array<[string, string, string?]> = [
    ['', 'empty'],
    ['{"mcpServers": ', 'badJson'],
    ['{ "a": { "url": "https://x.dev/mcp" }, }', 'badJson'],
    ['[1]', 'badJson'],
    ['{"mcpServers": {}}', 'none'],
    ['npx server | tee log', 'badCommand'],
    ['npx "unclosed', 'badCommand'],
    ['npx server $(whoami)', 'badCommand'],
    ['npx server $HOME', 'variable'],
    ['claude mcp add --transport http gh https://x.dev/mcp -H "Authorization: Bearer $GITHUB_PAT"', 'variable'],
    ['claude mcp add --client-id abc --transport http x https://x.dev/mcp', 'unsupported'],
    ['claude mcp add-json --callback-port=8080 srv \'{"type":"http","url":"https://x.dev/mcp"}\'', 'unsupported'],
    ['codex mcp add gh --url https://x.dev/mcp --bearer-token-env-var T', 'unsupported'],
    ['claude mcp add onlyname', 'badAddCommand'],
    ['claude mcp add srv https://x.dev/mcp -e', 'badAddCommand'],
    ['claude mcp add srv https://x.dev/mcp -H', 'badAddCommand'],
    ["claude mcp add-json srv '[]'", 'badAddCommand'],
    ['claude mcp add-json --unknown \'{"command":"x"}\'', 'badAddCommand'],
    ['codex mcp add gh --env TOKEN=1 --url https://x.dev/mcp', 'badAddCommand'],
    ['codex mcp add gh --url=', 'badAddCommand'],
    ['claude mcp add --scope= sentry https://x.dev/mcp', 'badAddCommand'],
    ['{"url": "https://x.dev/mcp", "cwd": "/tmp"}', 'unsupportedKey', 'cwd'],
    ['{"mcpServers": {"a": {"url": "https://x.dev/mcp", "oauth": {}}}}', 'unsupportedKey', 'oauth'],
    ['{"mcpServers": {"a": {"type": "ws", "url": "wss://x.dev"}}}', 'badEntry', 'a'],
    ['sudo npx server', 'command'],
    ['./bin/server', 'command'],
    ['http://example.com/mcp', 'badUrl'],
    ['https://user:pw@example.com/mcp', 'badUrl'],
    ['{"url": "https://x.dev/mcp?key=${KEY}"}', 'urlValue'],
    ['npx server "<YOUR_TOKEN>"', 'argValue', '2'],
    ['npx server <YOUR_TOKEN>', 'badCommand'],
    ['{"command": "npx", "args": ["server", "--token", "${T}"]}', 'argValue', '3'],
    ['{"command": "npx", "env": {"MODE": "${MODE}"}}', 'envValue', 'MODE'],
    ['{"command": "npx", "env": {"NODE_OPTIONS": "--inspect"}}', 'envRefused', 'NODE_OPTIONS'],
    ['{"command": "npx", "env": {"WMUX_TOKEN": "abcdefgh"}}', 'envRefused', 'WMUX_TOKEN'],
    ['{"url": "https://x.dev/mcp", "headers": {"X-Team": "${TEAM}"}}', 'headerValue', 'X-Team'],
    ['npx server ~/data/*.json', 'badCommand'],
    ['npx server ~/data', 'badCommand'],
    ['npx server data?.json', 'badCommand'],
    ['npx server $1', 'variable'],
    ['npx server $$', 'variable'],
    ['npx server "$@"', 'variable'],
    ['{"command": "npx", "env": {"mode": "test"}}', 'invalid', 'env'],
    ['{"command": "npx", "args": ["a\\u0007b"]}', 'invalid', 'args'],
  ];
  it.each(cases)('%s → %s', (text, code, subject) => {
    const r = refusal(paste(text));
    expect(r?.code).toBe(code);
    if (subject !== undefined) expect(r?.subject).toBe(subject);
    if (r) expect(connectorPasteMessage(r)).toBeTruthy();
  });

  it('keeps quoted globs and tildes as literal arguments', () => {
    expect(servers(paste("npx server '~/data/*.json'"))[0].draft.stdio?.args).toEqual(['server', '~/data/*.json']);
  });

  it('refuses a key in the command path', () => {
    expect(refusal(paste(`/opt/${GH}/server`))).toEqual({ code: 'command' });
  });

  it('skips a refused block entry even when its name is empty, keeping the rest', () => {
    const r = paste('{"mcpServers":{"good":{"url":"https://x.dev/mcp"},"":{"command":"sudo"}}}');
    expect(r.ok && r.servers.map((s) => s.draft.name)).toEqual(['good']);
    expect(r.ok && r.skipped.map((s) => s.refusal.code)).toEqual(['command']);
  });

  it('keeps minted key names distinct after a rename truncates them', () => {
    const long = (c: string) => `AUTH${'A'.repeat(43)}${c}`;
    const got = servers(paste(JSON.stringify({ 'acme-tools': { url: 'https://x.dev/mcp', headers: { [long('B')]: 'one-value-123', [long('C')]: 'two-value-456' } } }), 'darwin', new Set(['acme-tools'])));
    const names = got[0].draft.secrets.map((s) => s.secret);
    expect(new Set(names).size).toBe(2);
    expect(Object.values(got[0].keyValues).sort()).toEqual(['one-value-123', 'two-value-456']);
  });

  it('refuses a key-shaped value outside a key slot, naming the slot', () => {
    expect(refusal(paste(`npx server --token ${GH}`))).toEqual({ code: 'argValue', subject: '3' });
    expect(refusal(paste(JSON.stringify({ command: 'npx', env: { OPENAI: SK } })))).toEqual({ code: 'envValue', subject: 'OPENAI' });
    expect(refusal(paste(`https://x.dev/mcp?k=${GH}`))).toEqual({ code: 'urlValue' });
    expect(refusal(paste(JSON.stringify({ url: 'https://x.dev/mcp', headers: { 'X-Team': GH } })))).toEqual({ code: 'headerValue', subject: 'X-Team' });
  });
});

describe('parseConnectorPaste: no pasted value in any message', () => {
  const values = [GH, SK, PLAIN];
  const pastes = values.flatMap((v) => [
    `npx server --token ${v}`,
    `npx server ${v} | tee`,
    `npx "server ${v}`,
    `npx server $${'X'} ${v}`,
    `claude mcp add --client-id ${v} --transport http x https://x.dev/mcp`,
    `claude mcp add srv https://x.dev/mcp -H "Authorization: Bearer ${v}" extra`,
    `codex mcp add gh --env TOKEN=${v} --url https://x.dev/mcp`,
    `{"command": "npx", "env": {"OPENAI": "${v}"}}`,
    `{"command": "npx", "env": {"NODE_OPTIONS": "${v}"}}`,
    `{"url": "https://x.dev/mcp?k=${v}"}`,
    `{"url": "http://example.com/${v}"}`,
    `{"url": "https://x.dev/mcp", "headers": {"X-Team": "${v}"}}`,
    `{"url": "https://x.dev/mcp", "cwd": "${v}"}`,
    `{"mcpServers": {"a": {"url": "https://x.dev/mcp", "env": "${v}"}}, }`,
    `{"mcpServers": {"ok": {"url": "https://x.dev/mcp"}, "bad": {"command": "npx", "args": ["${v}"], "env": {"X": "${v}"}}}}`,
  ]);
  it.each(pastes)('%s', (text) => {
    const r = paste(text);
    const words = r.ok
      ? r.skipped.map((s) => `${s.name} ${connectorPasteMessage(s.refusal)} ${s.refusal.subject ?? ''}`)
      : [connectorPasteMessage(r.refusal), r.refusal.subject ?? ''];
    for (const v of values) for (const w of words) expect(w).not.toContain(v);
  });
});
