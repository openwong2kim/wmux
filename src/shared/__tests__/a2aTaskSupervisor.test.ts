// The task supervisor contract: the row the supervisor sees, and that only a
// person in Settings can set the grant.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSupervisorRow } from '../a2aSupervisorRow';
import { A2A_SUPERVISOR_RPC, parseTaskSupervisorGrant } from '../a2aTaskSupervisor';
import { APP_SETTINGS, humanOnlySettingSection } from '../appSettings';
import { checkAppActionArgs, findAppAction } from '../appActions';
import type { Task } from '../types';

const SRC = path.join(__dirname, '..', '..');

function task(over: Partial<Task['status']> = {}): Task {
  return {
    kind: 'task',
    id: 't-1',
    status: { state: 'canceled', timestamp: '2026-12-12T00:00:00Z', message: { role: 'agent', parts: [{ kind: 'text', text: 'secret reply' }] } as never, ...over },
    history: [{ role: 'user', parts: [{ kind: 'text', text: 'secret prompt' }] } as never],
    artifacts: [{ name: 'out' } as never],
    metadata: {
      title: 'Build it',
      from: { workspaceId: 'ws-a', name: 'A', paneId: 'p-1' },
      to: { workspaceId: 'ws-b', name: 'B' },
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:01:00Z',
    } as Task['metadata'],
  };
}

const names = { workspaceName: (id: string) => `name:${id}`, paneName: () => 'Pane 1' };

describe('supervisor row', () => {
  it('has only the row keys: no message, preview, status message, history or artifacts', () => {
    const row = buildSupervisorRow(
      task({ actedBy: { workspaceId: 'ws-s', reason: 'stale' } }),
      { remote: true, company: true, held: true },
      names,
    );
    expect(Object.keys(row).sort()).toEqual(['actedBy', 'createdAt', 'flags', 'from', 'id', 'state', 'title', 'to', 'updatedAt']);
    expect(Object.keys(row.from).sort()).toEqual(['paneName', 'workspaceId', 'workspaceName']);
    expect(Object.keys(row.to).sort()).toEqual(['workspaceId', 'workspaceName']);
    expect(Object.keys(row.flags).sort()).toEqual(['company', 'held', 'remote']);
    expect(Object.keys(row.actedBy!).sort()).toEqual(['reason', 'workspaceId', 'workspaceName']);
    expect(JSON.stringify(row)).not.toMatch(/secret/);
  });

  it('leaves out actedBy and unset flags', () => {
    const row = buildSupervisorRow(task(), {}, names);
    expect(row.actedBy).toBeUndefined();
    expect(row.flags).toEqual({});
  });
});

describe('grant parse', () => {
  it('takes null or { workspaceId, epoch } only', () => {
    expect(parseTaskSupervisorGrant(null)).toBeNull();
    expect(parseTaskSupervisorGrant({ workspaceId: 'ws-a', epoch: 0 })).toEqual({ workspaceId: 'ws-a', epoch: 0 });
    for (const bad of [undefined, 'ws-a', [], { workspaceId: ' ws-a', epoch: 1 }, { workspaceId: 'ws\u0000', epoch: 1 }, { workspaceId: 'ws-a', epoch: 1.5 }]) {
      expect(parseTaskSupervisorGrant(bad)).toBeUndefined();
    }
  });
});

describe('who can set the task supervisor', () => {
  it('is a human-only setting in Roles & fan-out, absent from APP_SETTINGS, refused by settings.set', () => {
    expect(humanOnlySettingSection('a2a.taskSupervisor')).toBe('Roles & fan-out');
    expect(Object.keys(APP_SETTINGS).some((k) => k.toLowerCase().includes('supervisor'))).toBe(false);
    const res = checkAppActionArgs(findAppAction('settings.set')!, { key: 'a2a.taskSupervisor', value: 'ws-a' });
    expect(res.ok).toBe(false);
    expect((res as { error: string }).error).toContain('Settings › Roles & fan-out');
  });

  it('has no MCP tool, and no pipe, MCP or CLI code that reaches its daemon RPC or IPC', () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'scripts', 'mcp-protocol-baseline.json'), 'utf8')) as {
      profiles: Record<string, { toolNames: string[] }>;
    };
    for (const profile of Object.values(baseline.profiles)) {
      expect(profile.toolNames.filter((n) => /supervisor/i.test(n))).toEqual([]);
    }
    const reachable = ['mcp', 'cli', path.join('main', 'pipe'), path.join('main', 'mcp')];
    // The set path only; reading the grant is not refused here.
    const needles = [A2A_SUPERVISOR_RPC.set, 'A2A_SUPERVISOR_RPC.set', 'A2A_TASK_SUPERVISOR_SET', 'clearIfWorkspace', 'initTaskSupervisorGrant'];
    const hits: string[] = [];
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__') walk(file); continue; }
        if (!/\.(ts|tsx|mjs|js)$/.test(entry.name)) continue;
        const text = fs.readFileSync(file, 'utf8');
        for (const needle of needles) if (text.includes(needle)) hits.push(`${path.relative(SRC, file)}: ${needle}`);
      }
    };
    for (const dir of reachable) walk(path.join(SRC, dir));
    // The router method lists and the agent tool surfaces.
    for (const file of ['rpc.ts', 'commanderSurface.ts', 'coreSurface.ts']) {
      if (fs.readFileSync(path.join(SRC, 'shared', file), 'utf8').includes('a2a.supervisor')) hits.push(`shared/${file}`);
    }
    expect(hits).toEqual([]);
  });
});
