// Granting the task supervisor is a person's act in Settings only. A source
// scan: the only writers of the grant are Settings' SET IPC (main window
// only, fanout.handler.ts) and main's push of it to the daemon. No MCP tool,
// CLI command, pipe method or bot path names the SET channel, the daemon's
// set RPC or the grant store. A new reference fails here and must be argued
// for, not slipped in.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { appSettingKeyRefusal, humanOnlySettingSection } from '../../../shared/appSettings';
import { checkAppActionArgs, findAppAction } from '../../../shared/appActions';

const SRC = join(__dirname, '..', '..', '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      sources(p, out);
    } else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const files = sources(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));
const referencing = (re: RegExp): string[] => files.filter((f) => re.test(f.text)).map((f) => f.rel).sort();

describe('who can set the task supervisor', () => {
  it("only Settings' IPC and main's grant store name the SET channel", () => {
    expect(referencing(/A2A_TASK_SUPERVISOR_SET|a2a:taskSupervisor:set/)).toEqual([
      'main/a2a/taskSupervisorGrant.ts',
      'main/ipc/handlers/fanout.handler.ts',
      'preload/preload.ts',
      'shared/constants.ts',
    ]);
    // The preload bridge, called by the Settings row alone.
    expect(referencing(/\bsetTaskSupervisor\b/)).toEqual([
      'preload/preload.ts',
      'renderer/components/Settings/TaskSupervisorSetting.tsx',
    ]);
  });

  it("only main's push names the daemon's set RPC", () => {
    expect(referencing(/A2A_SUPERVISOR_RPC|a2a\.supervisor\.set/)).toEqual([
      'daemon/a2a/supervisorGrant.ts',
      'main/index.ts',
      'shared/a2aTaskSupervisor.ts',
    ]);
  });

  it('no MCP, CLI, pipe or bot code reaches the grant store', () => {
    const reach = referencing(/getTaskSupervisorGrant|TaskSupervisorGrantStore|initTaskSupervisorGrant/);
    expect(reach.filter((f) => /^(mcp|cli|main\/pipe|main\/factory|main\/mcp)\//.test(f))).toEqual([]);
    expect(reach).toEqual([
      'main/a2a/taskSupervisorGrant.ts',
      'main/index.ts',
      'main/ipc/handlers/channelLocal.handler.ts',
      'main/ipc/handlers/fanout.handler.ts',
    ]);
  });

  it('the settings action an agent or the CLI uses refuses it, whatever the spelling', () => {
    const set = findAppAction('settings.set')!;
    for (const key of ['a2a.taskSupervisor', 'A2A.TaskSupervisor', ' a2a.taskSupervisor ', 'a2a.taskSupervisor.workspaceId']) {
      expect(humanOnlySettingSection(key)).toBe('Roles & fan-out');
      expect(appSettingKeyRefusal(key.trim())).toContain('changed by a person in Settings › Roles & fan-out');
      const res = checkAppActionArgs(set, { key, value: 'ws-a' });
      expect(res.ok).toBe(false);
    }
  });
});
