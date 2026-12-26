// The production module list starts the fact log and the bot runtime before
// the trigger engine, the rooms and the handoffs that resolve them as ports.
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false, on: vi.fn() }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() }, BrowserWindow: class {} }));

describe('factory module order', () => {
  it('registers the secret store first (its redaction covers every later write), the connection library, then facts, the bot runtime and the access requests (their store starts with the triggers), the triggers and the wiring, then the taint marks, rooms, the group chats (after the rooms they read), handoffs, roles, the merge lane, approvals, the skills (their cards are approvals), the routines, the worker resume, the worker message, the hand sends, the workflows, the work items, the activity list, what tasks were asked, the memory, look around and the bot commands', async () => {
    const { registeredFactoryModules } = await import('../factoryHost');
    await import('../modules');
    expect(registeredFactoryModules()).toEqual(['secrets', 'connectors', 'facts', 'bot-runtime', 'access', 'triggerEngine', 'wiring', 'wakeTaint', 'rooms', 'groups', 'bot-folders', 'handoffs', 'roles', 'mergeLane', 'acts', 'approvals', 'skills', 'routines', 'worker-resume', 'worker-message', 'hand-send', 'workflows', 'work-items', 'bot-activity', 'web-read', 'task-asks', 'memory', 'look', 'work-folder', 'folder-changes', 'inbox', 'bot-commands']);
  // The dynamic import loads every factory module; that takes about 5 s on a
  // cold transform, the same as the default timeout, so give it room.
  }, 30_000);
});
