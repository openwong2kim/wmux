import { describe, expect, it } from 'vitest';
import {
  botReachLineCopy,
  connectorReach,
  connectorReachAdvice,
  connectorReachConfirm,
  connectorReachTier,
  type ReachConnector,
} from '../botReach';
import { CONNECTOR_PRESETS, FILESYSTEM_WRITE_TOOLS, GITHUB_WRITE_TOOLS } from '../botConnectorPresets';
import { CONNECTOR_SERVICES, serviceConnectorDraft } from '../connectorServices';

const preset = (id: 'github' | 'filesystem'): ReachConnector => structuredClone(CONNECTOR_PRESETS.find((p) => p.id === id)!.draft);
const service = (id: string, allowed: string[]): ReachConnector => ({
  ...serviceConnectorDraft(CONNECTOR_SERVICES.find((s) => s.id === id)!),
  tools: { mode: 'listed', allowed },
});
const custom = (over: Partial<ReachConnector> = {}): ReachConnector => ({
  transport: 'stdio',
  stdio: { command: '/usr/local/bin/tool', args: [], env: {} },
  secrets: [],
  tools: { mode: 'listed', allowed: ['read'] },
  scope: { kind: 'bots', botIds: ['bot-00000001'] },
  ...over,
});

describe('connectorReachTier', () => {
  it('reaches nothing while no tool is picked', () => {
    expect(connectorReachTier(service('gmail', []))).toBe('none');
    expect(connectorReachTier(custom({ tools: { mode: 'listed', allowed: [] } }))).toBe('none');
  });

  it('keeps a shipped read-only preset at medium while its write tools stay blocked', () => {
    expect(connectorReachTier(preset('github'))).toBe('medium');
    expect(connectorReachTier(preset('filesystem'))).toBe('medium');
  });

  it('counts a preset with a write tool unblocked as high', () => {
    const gh = preset('github');
    gh.tools = { mode: 'all', blocked: GITHUB_WRITE_TOOLS.filter((t) => t !== 'push_files') };
    expect(connectorReachTier(gh)).toBe('high');
    const fs = preset('filesystem');
    fs.tools = { mode: 'all', blocked: FILESYSTEM_WRITE_TOOLS.slice(1) };
    expect(connectorReachTier(fs)).toBe('high');
  });

  it('does not trust the preset label once its server changed', () => {
    const gh = preset('github');
    gh.remote = { url: 'https://api.githubcopilot.com/mcp/', headers: {} };
    expect(connectorReachTier(gh)).toBe('high');
    const fs = preset('filesystem');
    fs.stdio = { command: '/usr/local/bin/npx', args: ['-y', 'other-server'], env: {} };
    expect(connectorReachTier(fs)).toBe('high');
  });

  it('does not take a filesystem preset whose command only mentions the package', () => {
    const blocked = { mode: 'all' as const, blocked: [...FILESYSTEM_WRITE_TOOLS] };
    const fs = preset('filesystem');
    fs.tools = blocked;
    fs.stdio = { command: '/bin/sh', args: ['-c', 'anything', fs.stdio!.args[1]], env: {} };
    expect(connectorReachTier(fs)).toBe('high');
    const other = preset('filesystem');
    other.tools = blocked;
    other.stdio = { command: '/usr/local/bin/npx', args: ['-y', 'other-pkg', other.stdio!.args[1]], env: {} };
    expect(connectorReachTier(other)).toBe('high');
    const resolved = preset('filesystem');
    resolved.stdio = { ...resolved.stdio!, command: '/opt/homebrew/bin/npx', args: [...resolved.stdio!.args, '/Users/me/notes'] };
    expect(connectorReachTier(resolved)).toBe('medium');
  });

  it('counts a shipped preset with a write tool picked as high', () => {
    const fs = preset('filesystem');
    fs.tools = { mode: 'listed', allowed: ['read_file', 'write_file'] };
    expect(connectorReachTier(fs)).toBe('high');
    expect(connectorReachAdvice(fs)).toEqual({ open: true, fixes: ['restore-blocked-writes', 'only-this-bot'] });
    fs.tools = { mode: 'listed', allowed: ['read_file'] };
    expect(connectorReachTier(fs)).toBe('medium');
  });

  it('counts open-ended tools on a custom connection as high, whatever the blocked list says', () => {
    expect(connectorReachTier(custom({ tools: { mode: 'all', blocked: ['write', 'delete'] } }))).toBe('high');
  });

  it('counts a local program holding a key as high, a remote one with picked tools as medium', () => {
    const secret = { secret: 'TOOL_KEY', as: 'env' } as const;
    expect(connectorReachTier(custom({ secrets: [secret] }))).toBe('high');
    expect(connectorReachTier(custom({
      transport: 'http',
      stdio: undefined,
      remote: { url: 'https://mcp.example.com/mcp', headers: {} },
      secrets: [{ secret: 'TOOL_KEY', as: 'header', header: 'Authorization', scheme: 'bearer' }],
    }))).toBe('medium');
  });

  it('counts signed-in messaging services as high and other sign-ins as medium', () => {
    expect(connectorReachTier(service('gmail', ['search_threads']))).toBe('high');
    expect(connectorReachTier(service('slack', ['read']))).toBe('high');
    expect(connectorReachTier(service('google-chat', ['read']))).toBe('high');
    expect(connectorReachTier(service('notion', ['search']))).toBe('medium');
  });
});

describe('connectorReach', () => {
  it('lists where it runs, whose account, which tools, then who else gets it', () => {
    expect(connectorReach(preset('github'))).toEqual([
      { kind: 'network', host: 'api.githubcopilot.com' },
      { kind: 'key', count: 1 },
      { kind: 'tools', tools: 'open', count: 0 },
      { kind: 'every-bot' },
    ]);
    expect(connectorReach(custom())).toEqual([
      { kind: 'program' },
      { kind: 'tools', tools: 'listed', count: 1 },
    ]);
  });

  it('names a signed-in service and shows no key line for it', () => {
    expect(connectorReach(service('gmail', ['a', 'b']))).toEqual([
      { kind: 'network', host: 'gmailmcp.googleapis.com' },
      { kind: 'signed-in', serviceId: 'gmail', service: 'Gmail' },
      { kind: 'tools', tools: 'listed', count: 2 },
    ]);
  });

  it('treats a catalogue URL that carries its own key as a keyed connection, not a sign-in', () => {
    const keyed = { ...service('notion', ['search']), secrets: [{ secret: 'NOTION_KEY', as: 'header', header: 'Authorization', scheme: 'bearer' }] } as ReachConnector;
    expect(connectorReach(keyed).map((l) => l.kind)).toEqual(['network', 'key', 'tools']);
  });

  it('gives the confirm one row per line, never more than four, with the tier as its tone', () => {
    const confirm = connectorReachConfirm(preset('github'));
    expect(confirm.rows).toEqual(connectorReach(preset('github')));
    expect(confirm.tone).toBe('medium');
    const widest = custom({ secrets: [{ secret: 'TOOL_KEY', as: 'env' }], tools: { mode: 'all', blocked: [] }, scope: { kind: 'all' } });
    expect(connectorReachConfirm(widest).rows.length).toBeLessThanOrEqual(4);
  });
});

describe('connectorReachAdvice', () => {
  it('gives no advice below high', () => {
    expect(connectorReachAdvice(preset('github'))).toEqual({ open: false, fixes: [] });
    expect(connectorReachAdvice(service('gmail', []))).toEqual({ open: false, fixes: [] });
  });

  it('orders the fixes and offers each only where it narrows something', () => {
    const gh = preset('github');
    gh.tools = { mode: 'all', blocked: [] };
    expect(connectorReachAdvice(gh)).toEqual({ open: true, fixes: ['pick-tools', 'restore-blocked-writes', 'only-this-bot'] });
    expect(connectorReachAdvice(custom({ tools: { mode: 'all', blocked: [] } }))).toEqual({ open: true, fixes: ['pick-tools'] });
    expect(connectorReachAdvice(service('gmail', ['read']))).toEqual({ open: true, fixes: [] });
  });
});

describe('botReachLineCopy', () => {
  it('maps each line to its copy id and values', () => {
    expect(botReachLineCopy({ kind: 'network', host: 'h' })).toEqual({ id: 'reachNetwork', values: { host: 'h' } });
    expect(botReachLineCopy({ kind: 'tools', tools: 'listed', count: 3 })).toEqual({ id: 'reachToolsListed', values: { count: 3 } });
    expect(botReachLineCopy({ kind: 'tools', tools: 'none', count: 0 }).id).toBe('reachToolsNone');
    expect(botReachLineCopy({ kind: 'signed-in', serviceId: 'gmail', service: 'Gmail' })).toEqual({ id: 'reachSignedIn', values: { service: 'Gmail' } });
  });
});
