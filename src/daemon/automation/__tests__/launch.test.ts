import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildExecArgs, PWSH_EXIT_TAIL } from '../../execWrapper';
import {
  accountHoldsVaultSignIn,
  buildAutomationCommand,
  buildAutomationEnv,
  permissionFlags,
  resolveAccountEnv,
  scrubAgentEnv,
} from '../launch';

describe('scheduled-run command line through the three wrapper shells', () => {
  const scoped = buildAutomationCommand('claude --model opus', 'claude', 'scoped', ['Read', 'Edit', 'mcp__wmux__pane_list']);

  it('bash -lc', () => {
    expect(buildExecArgs('/bin/bash', scoped)).toEqual([
      '-lc',
      'claude --model opus --permission-mode default --allowedTools Read Edit mcp__wmux__pane_list',
    ]);
  });

  it('pwsh -Command (space-separated tools: a,b would be an array literal)', () => {
    expect(buildExecArgs('C:\\Program Files\\PowerShell\\7\\pwsh.exe', scoped)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-Command',
      `claude --model opus --permission-mode default --allowedTools Read Edit mcp__wmux__pane_list${PWSH_EXIT_TAIL}`,
    ]);
  });

  it('approval mode pins claude to its default permission mode in every wrapper', () => {
    const approval = buildAutomationCommand('claude --model opus', 'claude', 'approval', undefined);
    expect(buildExecArgs('/bin/zsh', approval)).toEqual(['-lc', 'claude --model opus --permission-mode default']);
    expect(buildExecArgs('pwsh', approval)?.[3]).toBe(`claude --model opus --permission-mode default${PWSH_EXIT_TAIL}`);
    expect(buildExecArgs('cmd.exe', approval)).toEqual(['/d', '/s', '/c', 'claude --model opus --permission-mode default']);
  });

  it('cmd /c', () => {
    expect(buildExecArgs('C:\\Windows\\System32\\cmd.exe', scoped)).toEqual([
      '/d',
      '/s',
      '/c',
      'claude --model opus --permission-mode default --allowedTools Read Edit mcp__wmux__pane_list',
    ]);
  });

  it('fixed flag map for every agent × mode', () => {
    expect(buildAutomationCommand('claude', 'claude', 'approval', undefined)).toBe('claude --permission-mode default');
    expect(buildAutomationCommand('claude', 'claude', 'bypass', ['Read'])).toBe('claude --dangerously-skip-permissions --disallowedTools mcp__wmux');
    expect(buildAutomationCommand('codex', 'codex', 'approval', undefined)).toBe('codex');
    expect(buildAutomationCommand('codex -c model_reasoning_effort=high', 'codex', 'scoped', ['Read']))
      .toBe('codex -c model_reasoning_effort=high --sandbox workspace-write --ask-for-approval never ' +
        '-c mcp_servers.wmux.command=wmux-disabled -c mcp_servers.wmux.enabled=false');
    expect(buildAutomationCommand('codex', 'codex', 'bypass', undefined)).toBe('codex --dangerously-bypass-approvals-and-sandbox ' +
      '-c mcp_servers.wmux.command=wmux-disabled -c mcp_servers.wmux.enabled=false');
  });

  it('unattended modes carry no wmux MCP server; approval and claude scoped keep it; codex refuses auto', () => {
    const auto = buildAutomationCommand('claude --model haiku', 'claude', 'auto', ['Read']);
    expect(auto).toBe('claude --model haiku --permission-mode auto --disallowedTools mcp__wmux');
    expect(buildExecArgs('/bin/bash', auto)).toEqual(['-lc', auto]);
    expect(buildExecArgs('pwsh', auto)?.[3]).toBe(`${auto}${PWSH_EXIT_TAIL}`);
    expect(buildExecArgs('cmd.exe', auto)).toEqual(['/d', '/s', '/c', auto]);
    for (const [agent, mode] of [['claude', 'auto'], ['claude', 'bypass'], ['codex', 'scoped'], ['codex', 'bypass']] as const) {
      const line = buildAutomationCommand(agent, agent, mode, ['Read']);
      expect(line, `${agent} ${mode}`).toMatch(agent === 'claude'
        ? / --disallowedTools mcp__wmux$/
        : / -c mcp_servers\.wmux\.command=wmux-disabled -c mcp_servers\.wmux\.enabled=false$/);
      // Nothing a wrapper shell would expand or split.
      expect(line).not.toMatch(/["'*,$`]/);
    }
    for (const [agent, mode] of [['claude', 'approval'], ['claude', 'scoped'], ['codex', 'approval']] as const) {
      expect(buildAutomationCommand(agent, agent, mode, ['Read'])).not.toContain('wmux');
    }
    expect(() => permissionFlags('codex', 'auto', undefined)).toThrow();
  });


  it('refuses any tool name that could reach a shell parser', () => {
    for (const bad of ['Read;rm -rf ~', 'Bash(rm:*)', '$(whoami)', '`id`', 'Read,Edit', 'A&calc', 'A|B', "Read'", 'Read"', '', '1Read', 'Read Edit']) {
      expect(() => permissionFlags('claude', 'scoped', [bad]), bad).toThrow();
    }
    expect(() => permissionFlags('claude', 'scoped', [])).toThrow();
  });

  it('every accepted command is plain words only', () => {
    for (const cmd of [scoped, buildAutomationCommand('codex', 'codex', 'scoped', undefined)]) {
      expect(cmd).toMatch(/^[A-Za-z0-9 ._=-]+$/);
    }
  });
});

describe('scheduled-run env', () => {
  it('scrubs agent-nesting markers and keeps the rest', () => {
    const out = scrubAgentEnv({
      PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', claude_config_dir: '/x',
      ANTHROPIC_MODEL: 'm', AI_AGENT: 'claude', HOME: '/h',
    });
    expect(out).toEqual({ PATH: '/bin', HOME: '/h' });
  });

  it('stamps member id and CLAUDE_CODE_SANDBOXED; the account dir survives the scrub', () => {
    const env = buildAutomationEnv('auto-1', { PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited', WMUX_WORKSPACE_ID: 'ws' }, {
      CLAUDE_CONFIG_DIR: '/acct',
    });
    expect(env.CLAUDE_CONFIG_DIR).toBe('/acct');
    expect(env.CLAUDE_CODE_SANDBOXED).toBe('1');
    expect(env.WMUX_MEMBER_ID).toBe('auto-1');
    expect(env.WMUX_WORKSPACE_ID).toBeUndefined();
  });

  it('resolves accounts.json read-only and refuses a missing/mismatched account', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acct-'));
    const configDir = path.join(dir, 'claude-work');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
      version: 1,
      accounts: [
        { id: 'a1', vendor: 'claude', configDir },
        { id: 'gone', vendor: 'claude', configDir: path.join(dir, 'nope') },
      ],
      bindings: {},
    }));
    expect(resolveAccountEnv(dir, 'claude', 'a1')).toEqual({ ok: true, env: { CLAUDE_CONFIG_DIR: configDir } });
    expect(resolveAccountEnv(dir, 'codex', 'a1')).toEqual({ ok: false });
    expect(resolveAccountEnv(dir, 'claude', 'gone')).toEqual({ ok: false });
    expect(resolveAccountEnv(dir, 'claude', 'missing')).toEqual({ ok: false });
    expect(resolveAccountEnv(dir, 'claude', undefined)).toEqual({ ok: true, env: {} });
  });
});

describe('accountHoldsVaultSignIn (#3266): a long-lived token in the account vault, by entry name only', () => {
  const vault = (body: unknown): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-vault-'));
    fs.mkdirSync(path.join(dir, 'accounts'));
    fs.writeFileSync(path.join(dir, 'accounts', 'vault.json'), typeof body === 'string' ? body : JSON.stringify(body));
    return dir;
  };
  const entry = (over: Record<string, unknown> = {}) => ({
    accountId: 'a1', name: 'CLAUDE_CODE_OAUTH_TOKEN', cipher: 'not-a-real-cipher', inject: true, length: 40, createdAt: 1, updatedAt: 1, ...over,
  });

  it('an injected Claude sign-in entry of that account', () => {
    const dir = vault({ version: 1, entries: [entry()] });
    expect(accountHoldsVaultSignIn(dir, 'claude', 'a1')).toBe(true);
    expect(accountHoldsVaultSignIn(dir, 'claude', 'a2')).toBe(false);
    expect(accountHoldsVaultSignIn(dir, 'codex', 'a1')).toBe(false);
    expect(accountHoldsVaultSignIn(dir, 'claude', undefined)).toBe(false);
  });

  it('not one the owner keeps out of panes, nor a non-sign-in or Codex name', () => {
    expect(accountHoldsVaultSignIn(vault({ version: 1, entries: [entry({ inject: false })] }), 'claude', 'a1')).toBe(false);
    expect(accountHoldsVaultSignIn(vault({ version: 1, entries: [entry({ name: 'GITHUB_TOKEN' })] }), 'claude', 'a1')).toBe(false);
    expect(accountHoldsVaultSignIn(vault({ version: 1, entries: [entry({ name: 'OPENAI_API_KEY' })] }), 'claude', 'a1')).toBe(false);
  });

  it('a missing, unreadable or other-version file decides nothing', () => {
    expect(accountHoldsVaultSignIn(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-vault-')), 'claude', 'a1')).toBe(false);
    expect(accountHoldsVaultSignIn(vault('{not json'), 'claude', 'a1')).toBe(false);
    expect(accountHoldsVaultSignIn(vault({ version: 2, entries: [entry()] }), 'claude', 'a1')).toBe(false);
  });
});
