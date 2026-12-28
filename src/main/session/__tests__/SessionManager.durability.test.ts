/**
 * Session writes must be durable: the temp file is fsynced before rename so a
 * hard power loss cannot replay NTFS metadata and leave session.json (and its
 * rotation backups) zero-filled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const tmpRoot = path.join(os.tmpdir(), 'wmux-sessionmgr-durability-test');

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => tmpRoot),
  },
}));

import { SessionManager } from '../SessionManager';
import type { SessionData } from '../../../shared/types';

function freshDir(): void {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
}

function makeSession(ptyId: string): SessionData {
  return {
    workspaces: [{
      id: 'ws-1',
      name: 'W1',
      rootPane: {
        id: 'pane-0',
        type: 'leaf',
        surfaces: [{ id: 'surf-0', ptyId, title: 't', shell: 'pwsh', cwd: '/x' }],
        activeSurfaceId: 'surf-0',
      },
      activePaneId: 'pane-0',
    } as SessionData['workspaces'][number]],
    activeWorkspaceId: 'ws-1',
    sidebarVisible: true,
  };
}

describe('SessionManager — durable session writes', () => {
  beforeEach(freshDir);

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('save() fsyncs the temp file before renaming it into place', () => {
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const sm = new SessionManager();
    sm.save(makeSession('pty-durable-sync'));
    expect(fsync).toHaveBeenCalled();
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('saveAsync() writes through the durable temp-file path', async () => {
    const open = vi.spyOn(fsp, 'open');
    const sm = new SessionManager();
    sm.saveAsync(makeSession('pty-durable-async'));
    await sm.flush();
    expect(open.mock.calls.some(([file, flags]) =>
      String(file).includes('session.json.tmp.') && flags === 'w')).toBe(true);
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('flushSync() writes a pending async snapshot through the durable sync fallback', () => {
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const sm = new SessionManager();
    sm.saveAsync(makeSession('pty-durable-flush'));
    sm.flushSync();
    expect(fsync).toHaveBeenCalled();
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('flushSync() writes a debounced snapshot through the durable immediate sync path', () => {
    const fsync = vi.spyOn(fs, 'fsyncSync');
    const sm = new SessionManager();
    // No queue entry yet: pendingData is only staged in memory until flushSync().
    sm.saveDebounced(makeSession('pty-durable-debounced'));
    sm.flushSync();
    expect(fsync).toHaveBeenCalled();
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });
});
