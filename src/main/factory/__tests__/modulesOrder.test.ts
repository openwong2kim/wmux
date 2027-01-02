// The order main starts the factory's modules in, through main/index.ts itself:
// its imports are followed in their own order up to ./factory/modules, since
// several modules are reached before that file. index.ts is not run.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  // Whatever a module asks of electron while it loads.
  const any: unknown = new Proxy(function electron() { /* callable */ }, {
    get: (_t, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '/tmp' : any),
    apply: () => '/tmp',
    construct: () => ({}),
  });
  return Object.fromEntries(['default', 'app', 'BrowserWindow', 'clipboard', 'desktopCapturer', 'dialog', 'globalShortcut', 'ipcMain', 'Menu', 'MenuItem', 'nativeImage', 'nativeTheme',
    'net', 'Notification', 'powerMonitor', 'powerSaveBlocker', 'protocol', 'safeStorage', 'screen', 'session', 'shell', 'systemPreferences', 'Tray', 'webContents', 'WebContentsView'].map((k) => [k, any]));
});

const MAIN = path.resolve(__dirname, '../..');

describe('factory module order', () => {
  it('main/index.ts starts the secret store before every other module, whatever it imports first', async () => {
    const { registeredFactoryModules } = await import('../factoryHost');
    const source = fs.readFileSync(path.join(MAIN, 'index.ts'), 'utf8');
    const imports = [...source.matchAll(/^import (?!type\b)(?:[^;']*? from )?'(\.[^']+)';/gm)].map((m) => m[1]);
    const upTo = imports.indexOf('./factory/modules');
    expect(upTo).toBeGreaterThan(0);
    for (const spec of imports.slice(0, upTo)) await import(/* @vite-ignore */ path.resolve(MAIN, spec));
    // What makes this more than a test of modules.ts. None of these brings the
    // rooms in: started before the facts, they would hear of none.
    expect(registeredFactoryModules()).not.toContain('rooms');
    expect(registeredFactoryModules()).toContain('work-items');
    await import('../modules');
    const order = registeredFactoryModules();
    expect(order[0]).toBe('secrets');
    expect([...order].sort()).toEqual(['access', 'acts', 'approvals', 'bot-activity', 'bot-commands', 'bot-folders', 'bot-runtime', 'connectors', 'facts', 'folder-changes', 'groups', 'hand-send', 'handoffs', 'inbox', 'look', 'memory', 'mergeLane', 'roles', 'rooms', 'routines', 'secrets', 'skills', 'task-asks', 'triggerEngine', 'wakeTaint', 'web-read', 'wiring', 'work-folder', 'work-items', 'worker-message', 'worker-resume', 'workflows']);
    // The connection library, then facts, the bot runtime and the access
    // requests (their store starts with the triggers), the triggers and the
    // wiring, then the taint marks, rooms, the group chats (after the rooms
    // they read) and the handoffs.
    const set = ['connectors', 'facts', 'bot-runtime', 'access', 'triggerEngine', 'wiring', 'wakeTaint', 'rooms', 'groups', 'bot-folders', 'handoffs'];
    expect(order.filter((m) => set.includes(m))).toEqual(set);
  // Loads most of main: about 20 s on a cold transform.
  }, 240_000);
});
