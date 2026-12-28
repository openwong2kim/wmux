import { describe, expect, it } from 'vitest';
import { createLeafPane, createWorkspace, type Workspace } from '../../../../shared/types';
import { resumeOnStartFor } from '../resumeOnStart';

const leafWith = (surfaceId: string, ptyId: string) => {
  const leaf = createLeafPane();
  leaf.surfaces = [{ id: surfaceId, ptyId, title: '', shell: 'zsh', cwd: '/repo' }];
  leaf.activeSurfaceId = surfaceId;
  return leaf;
};
const workspace = (name: string, choice?: boolean): Workspace => {
  const ws = createWorkspace(name);
  ws.rootPane = leafWith(`s-${name}`, `p-${name}`);
  if (choice !== undefined) ws.resumeAgentsOnStart = choice;
  return ws;
};

describe('resumeOnStartFor', () => {
  it.each([
    // own choice, app setting -> enabled, bypass kept
    [undefined, false, false, false],
    [undefined, true, true, false],
    [true, false, true, true],
    [true, true, true, true],
    [false, false, false, false],
    [false, true, false, false],
  ] as const)('choice %s with the app setting %s: enabled %s, bypass kept %s', (choice, app, enabled, keepBypass) => {
    const ws = workspace('a', choice);
    const state = { workspaces: [ws], claudeResumeOnStart: app };
    for (const at of [{ workspaceId: ws.id }, { surfaceId: 's-a' }, { ptyId: 'p-a' }]) {
      expect(resumeOnStartFor(state, at)).toEqual({ enabled, keepBypass });
    }
  });

  it('two workspaces, only one marked: each pane follows its own', () => {
    const state = { workspaces: [workspace('a', true), workspace('b')], claudeResumeOnStart: false };
    expect(resumeOnStartFor(state, { ptyId: 'p-a' }).enabled).toBe(true);
    expect(resumeOnStartFor(state, { ptyId: 'p-b' }).enabled).toBe(false);
  });

  it('a pane moved into another workspace follows that one', () => {
    const a = workspace('a', true);
    const b = workspace('b', false);
    const moved = a.rootPane;
    a.rootPane = createLeafPane();
    b.rootPane = { id: 'split', type: 'branch', direction: 'horizontal', children: [b.rootPane, moved], sizes: [50, 50] };
    const state = { workspaces: [a, b], claudeResumeOnStart: false };
    expect(resumeOnStartFor(state, { ptyId: 'p-a' })).toEqual({ enabled: false, keepBypass: false });
    expect(resumeOnStartFor(state, { surfaceId: 's-a' }).enabled).toBe(false);
  });

  it('a stashed pane belongs to its workspace; a pane no workspace holds follows the app setting', () => {
    const a = workspace('a', true);
    a.stashedPanes = [{ pane: leafWith('s-stash', 'p-stash') }] as unknown as Workspace['stashedPanes'];
    expect(resumeOnStartFor({ workspaces: [a], claudeResumeOnStart: false }, { ptyId: 'p-stash' }).enabled).toBe(true);
    expect(resumeOnStartFor({ workspaces: [a], claudeResumeOnStart: false }, { ptyId: 'p-none' }).enabled).toBe(false);
    expect(resumeOnStartFor({ workspaces: [a], claudeResumeOnStart: true }, { ptyId: 'p-none' })).toEqual({ enabled: true, keepBypass: false });
  });
});
