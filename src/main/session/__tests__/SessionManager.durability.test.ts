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

/** Assert the temp-file descriptor (not a directory fd) is fsynced before the
 *  commit rename that replaces session.json. */
function expectDurableSyncWrite(run: () => void): void {
  const open = vi.spyOn(fs, 'openSync');
  const fsync = vi.spyOn(fs, 'fsyncSync');
  const rename = vi.spyOn(fs, 'renameSync');
  run();

  const tmpOpenIdx = open.mock.calls.findIndex(([file]) => String(file).includes('session.json.tmp.'));
  expect(tmpOpenIdx).toBeGreaterThanOrEqual(0);
  const tmpOpenResult = open.mock.results[tmpOpenIdx];
  expect(tmpOpenResult?.type).toBe('return');
  const tmpFd = (tmpOpenResult as { value: number }).value;

  const fsyncIdx = fsync.mock.calls.findIndex(([fd]) => fd === tmpFd);
  expect(fsyncIdx).toBeGreaterThanOrEqual(0);
  const renameIdx = rename.mock.calls.findIndex(
    ([from, to]) => String(from).includes('session.json.tmp.') && String(to).endsWith('session.json'),
  );
  expect(renameIdx).toBeGreaterThanOrEqual(0);
  expect(fsync.mock.invocationCallOrder[fsyncIdx]).toBeLessThan(rename.mock.invocationCallOrder[renameIdx]);
}

describe('SessionManager — durable session writes', () => {
  beforeEach(freshDir);

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('save() fsyncs the temp file before renaming it into place', () => {
    const sm = new SessionManager();
    expectDurableSyncWrite(() => sm.save(makeSession('pty-durable-sync')));
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('saveAsync() fsyncs the temp-file handle before renaming it into place', async () => {
    const events: string[] = [];
    const realOpen = fsp.open.bind(fsp) as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof fsp.open>>>;
    const realRename = fsp.rename.bind(fsp) as (from: string, to: string) => Promise<void>;
    vi.spyOn(fsp, 'open').mockImplementation(((...args: unknown[]) =>
      realOpen(...args).then((handle) => {
        if (!String(args[0]).includes('session.json.tmp.')) return handle;
        return new Proxy(handle, {
          get(target, prop) {
            if (prop === 'sync') {
              return async () => {
                events.push('tmp-sync');
                return target.sync();
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      })) as unknown as typeof fsp.open);
    vi.spyOn(fsp, 'rename').mockImplementation((async (from: string, to: string) => {
      if (String(from).includes('session.json.tmp.') && String(to).endsWith('session.json')) events.push('rename');
      return realRename(String(from), String(to));
    }) as unknown as typeof fsp.rename);

    const sm = new SessionManager();
    sm.saveAsync(makeSession('pty-durable-async'));
    await sm.flush();

    expect(events).toEqual(['tmp-sync', 'rename']);
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('flushSync() writes a pending async snapshot through the durable sync fallback', () => {
    const sm = new SessionManager();
    expectDurableSyncWrite(() => {
      sm.saveAsync(makeSession('pty-durable-flush'));
      sm.flushSync();
    });
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('flushSync() writes a debounced snapshot through the durable immediate sync path', () => {
    const sm = new SessionManager();
    // No queue entry yet: pendingData is only staged in memory until flushSync().
    expectDurableSyncWrite(() => {
      sm.saveDebounced(makeSession('pty-durable-debounced'));
      sm.flushSync();
    });
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });
});
