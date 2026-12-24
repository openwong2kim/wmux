import { expect, it, vi } from 'vitest';
import { browserTasksChanged, onBrowserTasksChanged, openBrowserTaskWorkspaces } from '../openBrowserTasks';

it('lists the workspaces of open browser tasks only, and tells of a change', () => {
  const row = (taskWorkspaceId: string, preset: string) => ({ taskWorkspaceId, dispatch: { origin: { kind: 'bot', botId: 'b' }, preset } }) as never;
  expect(openBrowserTaskWorkspaces([row('ws-1', 'browser'), row('ws-2', 'research'), { taskWorkspaceId: 'ws-3' } as never])).toEqual(['ws-1']);
  const told = vi.fn();
  onBrowserTasksChanged(told);
  browserTasksChanged();
  onBrowserTasksChanged(() => undefined);
  expect(told).toHaveBeenCalledOnce();
});
