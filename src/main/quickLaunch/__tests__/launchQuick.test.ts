import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({
  sendToRenderer: vi.fn(),
  startGuiFanOut: vi.fn(),
  home: '',
  // main's custom agent approvals: the listed definition and the dialog's answer.
  pickerDefinition: vi.fn(),
  requestByStem: vi.fn(),
}));

vi.mock('electron', () => ({ globalShortcut: {}, ipcMain: {}, BrowserWindow: class {}, screen: {} }));
vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: h.sendToRenderer }));
vi.mock('../../ipc/handlers/fanout.handler', () => ({ startGuiFanOut: h.startGuiFanOut }));
vi.mock('../../worktask/customAgentApprovals', () => ({
  customAgentApprovals: () => ({ pickerDefinition: h.pickerDefinition, requestByStem: h.requestByStem, pickers: () => ({ entries: [], unreadable: false }) }),
}));
vi.mock('os', async (orig) => {
  const real = await orig<typeof import('os')>();
  return { ...real, homedir: () => h.home };
});

import { launchQuick } from '../index';
import type { FanOutService } from '../../worktask/FanOutService';

const ws = { id: 'ws-1', name: 'Repo', cwd: '/repo' };
const deps = { getMainWindow: () => null, fanOutService: {} as FanOutService };

describe('launchQuick', () => {
  beforeEach(() => {
    vi.stubEnv('DISABLE_AUTOUPDATER', undefined);
    h.home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-ql-home-'));
    h.sendToRenderer.mockReset();
    h.startGuiFanOut.mockReset();
    h.sendToRenderer.mockImplementation(async (_w: unknown, method: string) =>
      method === 'quickLaunch.context' ? { workspaces: [ws] } : { workspaceId: 'ws-new' },
    );
    h.startGuiFanOut.mockResolvedValue({ ok: true, tasks: [] });
  });

  it('starts a worktree task on the chosen agent', async () => {
    const result = await launchQuick(
      { prompt: 'fix it', workspaceId: 'ws-1', agent: { kind: 'agent', agent: 'codex' }, checkout: 'worktree' },
      deps,
    );
    expect(result).toEqual({ ok: true });
    const req = h.startGuiFanOut.mock.calls[0][1];
    expect(req).toMatchObject({ repoPath: '/repo', verifiedWorkspaceId: 'ws-1', worktree: true, agents: [{ agent: 'codex' }], prepOrigin: 'human' });
    expect(req.roles).toBeUndefined();
  });

  it('says a skipped setup in the main window, since the composer closes on start', async () => {
    const send = vi.fn();
    h.startGuiFanOut.mockResolvedValueOnce({ ok: true, setupSkipped: 'needs-review', tasks: [{ index: 0, title: 't', ok: true }] });
    const win = { isDestroyed: () => false, webContents: { send } };
    await launchQuick({ prompt: 'fix it', workspaceId: 'ws-1', agent: { kind: 'agent', agent: 'codex' }, checkout: 'worktree' }, { ...deps, getMainWindow: () => win as never });
    expect(send).toHaveBeenCalledWith('workspace-prep:notice', { skipped: 'needs-review', missing: 0, refused: 0 });
  });

  it('starts a worktree task on a role', async () => {
    await launchQuick({ prompt: 'review', workspaceId: 'ws-1', agent: { kind: 'role', role: 'Reviewer' }, checkout: 'worktree' }, deps);
    expect(h.startGuiFanOut.mock.calls[0][1]).toMatchObject({ roles: ['Reviewer'] });
  });

  it('starts the current checkout on the chosen agent, nested but not stamped as a task', async () => {
    await launchQuick({ prompt: 'fix it', workspaceId: 'ws-1', agent: { kind: 'agent', agent: 'codex' }, checkout: 'current' }, deps);
    const [, method, params] = h.sendToRenderer.mock.calls[1];
    expect(method).toBe('fanout.spawnWorkspace');
    // The renderer swaps the base launcher for the chosen CLI (applyRoleAgent).
    expect(params).toMatchObject({ cwd: '/repo', agentChoice: { agent: 'codex' }, nestUnder: 'ws-1' });
    expect(params.fanoutTaskOf).toBeUndefined();
    expect(params.workerPermissionMode).toBeUndefined();
    // An agent wmux starts: its updater is off (it would rewrite the launcher every pane runs).
    expect(params.env).toMatchObject({ DISABLE_AUTOUPDATER: '1' });
    // The prompt is read from a file, never typed into the shell: `cat '…'`
    // on POSIX, `Get-Content -LiteralPath '…'` in PowerShell on Windows.
    const file = /(?:cat|-LiteralPath) '([^']+)'/.exec(params.initialCommand)?.[1];
    expect(file && fs.readFileSync(file, 'utf8')).toBe('fix it');
  });

  it('keeps the user\'s own DISABLE_AUTOUPDATER for the current checkout', async () => {
    vi.stubEnv('DISABLE_AUTOUPDATER', '0');
    try {
      await launchQuick({ prompt: 'fix it', workspaceId: 'ws-1', agent: { kind: 'agent', agent: 'codex' }, checkout: 'current' }, deps);
      const [, , params] = h.sendToRenderer.mock.calls[1];
      expect(params.env?.DISABLE_AUTOUPDATER).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a workspace without a folder', async () => {
    h.sendToRenderer.mockResolvedValueOnce({ workspaces: [{ ...ws, cwd: '' }] });
    const result = await launchQuick({ prompt: 'x', workspaceId: 'ws-1', agent: { kind: 'default' }, checkout: 'current' }, deps);
    expect(result.ok).toBe(false);
  });

  describe('a custom agent from the pickers', () => {
    const tern = { name: 'Tern', command: 'tern', args: 'chat' };
    beforeEach(() => {
      h.pickerDefinition.mockReset();
      h.requestByStem.mockReset();
      h.pickerDefinition.mockImplementation((stem: string) => (stem === 'tern' ? tern : undefined));
    });

    it('waits for main\'s dialog, then launches with main\'s definition', async () => {
      h.requestByStem.mockResolvedValue('approved');
      expect(await launchQuick({ prompt: 'go', workspaceId: 'ws-1', agent: { kind: 'custom', stem: 'tern' }, checkout: 'current' }, deps)).toEqual({ ok: true });
      expect(h.requestByStem).toHaveBeenCalledWith('tern');
      const [, method, params] = h.sendToRenderer.mock.calls[1];
      expect(method).toBe('fanout.spawnWorkspace');
      expect(params).toMatchObject({ agentChoice: { agent: 'tern' }, customAgents: [tern] });
      await launchQuick({ prompt: 'go', workspaceId: 'ws-1', agent: { kind: 'custom', stem: 'tern' }, checkout: 'worktree' }, deps);
      expect(h.startGuiFanOut.mock.calls[0][1]).toMatchObject({ agents: [{ agent: 'tern' }], customAgents: [tern] });
    });

    it('a cancelled dialog starts nothing', async () => {
      h.requestByStem.mockResolvedValue('needs-approval');
      const result = await launchQuick({ prompt: 'go', workspaceId: 'ws-1', agent: { kind: 'custom', stem: 'tern' }, checkout: 'current' }, deps);
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed to start/) });
      expect(h.sendToRenderer.mock.calls.some(([, m]) => m === 'fanout.spawnWorkspace')).toBe(false);
      expect(h.startGuiFanOut).not.toHaveBeenCalled();
    });

    it('one not offered in the pickers starts nothing and asks nothing', async () => {
      const result = await launchQuick({ prompt: 'go', workspaceId: 'ws-1', agent: { kind: 'custom', stem: 'kite' }, checkout: 'current' }, deps);
      expect(result).toMatchObject({ ok: false });
      expect(h.requestByStem).not.toHaveBeenCalled();
      expect(h.sendToRenderer.mock.calls.some(([, m]) => m === 'fanout.spawnWorkspace')).toBe(false);
    });
  });
});
