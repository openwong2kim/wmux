/**
 * shell.handler — `openPath` channel.
 *
 * Verifies that:
 *   • absolute paths are forwarded to Electron's shell.openPath
 *   • relative paths, NUL bytes, non-strings, length overflow are rejected
 *   • path.normalize is applied (so `..` collapses before isAbsolute check)
 *   • openPath returning an error string triggers showItemInFolder fallback
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Module mocks (hoisted; cannot reference outer test variables) ──────────

vi.mock('electron', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const openPath = vi.fn();
  const showItemInFolder = vi.fn();
  const openExternal = vi.fn();
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return {
    ipcMain,
    shell: { openPath, showItemInFolder, openExternal },
    __handlers: handlers,
    __openPath: openPath,
    __showItemInFolder: showItemInFolder,
  };
});

// ShellDetector is constructed at handler registration time. Stub the
// constructor so the test doesn't drag in pty discovery side effects.
// Use a plain class — vi.fn().mockImplementation does not produce a real
// constructor and would fail `new ShellDetector()`.
vi.mock('../../../../shared/ShellDetector', () => ({
  ShellDetector: class {
    detect() {
      return Promise.resolve([]);
    }
  },
}));

import * as electron from 'electron';
import { registerShellHandlers } from '../shell.handler';
import { IPC } from '../../../../shared/constants';
import { ignoresFileModes, skipWithout } from '../../../../test-utils/missingTool';

const handlers = (electron as unknown as { __handlers: Map<string, (...a: unknown[]) => unknown> }).__handlers;
const openPath = (electron as unknown as { __openPath: ReturnType<typeof vi.fn> }).__openPath;
const showItemInFolder = (electron as unknown as { __showItemInFolder: ReturnType<typeof vi.fn> }).__showItemInFolder;

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

let cleanup: (() => void) | null = null;

beforeEach(() => {
  handlers.clear();
  openPath.mockReset();
  showItemInFolder.mockReset();
  // Default: openPath succeeds (empty error string).
  openPath.mockResolvedValue('');
  cleanup = registerShellHandlers();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('shell.handler — SHELL_OPEN_PATH', () => {
  const fakeEvent = {} as Electron.IpcMainInvokeEvent;

  it('forwards an absolute POSIX-style path on a POSIX host', async () => {
    if (process.platform === 'win32') return; // path.isAbsolute is OS-aware
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const result = await handler(fakeEvent, '/etc/hosts');
    expect(openPath).toHaveBeenCalledWith('/etc/hosts');
    expect(result).toEqual({ ok: true, error: undefined });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('forwards a Windows drive path on a Windows host', async () => {
    if (process.platform !== 'win32') return;
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-win-'));
    const input = path.join(dir, 'file.txt');
    fs.writeFileSync(input, 'x');
    try {
      expect(input).toMatch(/^[A-Za-z]:\\/);
      const result = await handler(fakeEvent, input);
      expect(openPath).toHaveBeenCalledWith(input);
      expect(result).toEqual({ ok: true, error: undefined });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a non-string argument', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    await expect(handler(fakeEvent, 42 as unknown as string)).rejects.toThrow(/string/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('rejects an empty string', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    await expect(handler(fakeEvent, '')).rejects.toThrow(/length/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('rejects an overlong path', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const huge = (process.platform === 'win32' ? 'C:\\' : '/') + 'a'.repeat(5000);
    await expect(handler(fakeEvent, huge)).rejects.toThrow(/length/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('rejects a path with NUL bytes', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const evil = (process.platform === 'win32' ? 'C:\\foo\0bar' : '/foo\0bar');
    await expect(handler(fakeEvent, evil)).rejects.toThrow(/NUL/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('rejects a relative path', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    await expect(handler(fakeEvent, 'relative/path/file.txt')).rejects.toThrow(/absolute/);
    expect(openPath).not.toHaveBeenCalled();
  });

  it('normalizes the path before forwarding (collapses `..`)', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-open-'));
    fs.writeFileSync(path.join(dir, 'bar.txt'), 'x');
    try {
      await handler(fakeEvent, `${dir}${path.sep}foo${path.sep}..${path.sep}bar.txt`);
      expect(openPath).toHaveBeenCalledWith(path.join(dir, 'bar.txt'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to showItemInFolder when openPath fails on a path that exists', async () => {
    openPath.mockResolvedValueOnce('Failed to open path');
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-open-'));
    const input = path.join(dir, 'notes.txt');
    fs.writeFileSync(input, 'x');
    try {
      const result = await handler(fakeEvent, input);
      expect(showItemInFolder).toHaveBeenCalledWith(input);
      expect(result).toEqual({ ok: false, error: 'Failed to open path' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says NOT_FOUND for a path that does not exist, without opening it or revealing a folder', async () => {
    const handler = getHandler(IPC.SHELL_OPEN_PATH);
    const input = process.platform === 'win32' ? 'C:\\does-not-exist' : '/does-not-exist';
    const result = await handler(fakeEvent, input);
    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
  });

  describe('executable extension blocklist', () => {
    // Each entry: the renderer-supplied path → the normalized form main
    // sends to showItemInFolder. Windows hosts normalize forward slashes
    // to backslashes; POSIX hosts leave the input unchanged.
    const expectNormalized = (input: string) =>
      process.platform === 'win32' ? input.replace(/\//g, '\\') : input;

    const blockedSamples = [
      '.exe', '.bat', '.cmd', '.com', '.scr', '.pif', '.ps1',
      '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msi',
      '.reg', '.lnk', '.hta', '.cpl',
      '.command', '.app', '.tool', '.terminal', '.workflow', '.sh',
    ];

    // The files exist: a missing one is NOT_FOUND whatever its extension.
    let dir = '';
    beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-blocked-')); });
    afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    const existing = (name: string): string => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x');
      return file;
    };

    for (const ext of blockedSamples) {
      it(`blocks ${ext} extension and reveals folder`, async () => {
        const handler = getHandler(IPC.SHELL_OPEN_PATH);
        const input = existing(`evil${ext}`);
        const result = await handler(fakeEvent, input);
        expect(openPath).not.toHaveBeenCalled();
        expect(showItemInFolder).toHaveBeenCalledWith(expectNormalized(input));
        expect(result).toEqual({ ok: false, error: 'BLOCKED_EXTENSION' });
      });
    }

    it('matches blocked extension case-insensitively', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const input = existing('foo.EXE');
      const result = await handler(fakeEvent, input);
      expect(openPath).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'BLOCKED_EXTENSION' });
    });

    it('a missing file with a blocked extension is NOT_FOUND, and reveals no folder', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const result = await handler(fakeEvent, path.join(dir, 'missing.sh'));
      expect(openPath).not.toHaveBeenCalled();
      expect(showItemInFolder).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'NOT_FOUND' });
    });

    it('allows non-executable extensions', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-txt-'));
      const input = path.join(dir, 'foo.txt');
      fs.writeFileSync(input, 'x');
      try {
        const result = await handler(fakeEvent, input);
        expect(openPath).toHaveBeenCalledWith(input);
        expect(result).toEqual({ ok: true, error: undefined });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses a sensitive path without opening or revealing it', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const input = path.join(os.homedir(), '.ssh', 'id_rsa');
      const result = await handler(fakeEvent, input);
      expect(openPath).not.toHaveBeenCalled();
      expect(showItemInFolder).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
    });

    it('refuses a symlink whose real path is sensitive', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-home-'));
      try {
        vi.spyOn(os, 'homedir').mockReturnValue(home);
        fs.mkdirSync(path.join(home, '.ssh'));
        fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'secret');
        const link = path.join(home, 'innocent.txt');
        fs.symlinkSync(path.join(home, '.ssh', 'id_rsa'), link);
        const result = await getHandler(IPC.SHELL_OPEN_PATH)(fakeEvent, link);
        expect(openPath).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('refuses to open a credential folder with Open with', async () => {
      const result = await getHandler(IPC.SHELL_OPEN_WITH)(fakeEvent, { appId: 'explorer', folderPath: path.join(os.homedir(), '.ssh') });
      expect(openPath).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
    });

    // A folder the user cannot search: realpath fails with EACCES, not ENOENT.
    it.skipIf(process.platform === 'win32')('refuses when the real path cannot be resolved for a reason other than a missing file', async () => {
      skipWithout(ignoresFileModes());
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-locked-'));
      const locked = path.join(dir, 'locked');
      try {
        fs.mkdirSync(locked);
        fs.writeFileSync(path.join(locked, 'notes.md'), 'x');
        fs.chmodSync(locked, 0o000);
        const result = await getHandler(IPC.SHELL_OPEN_PATH)(fakeEvent, path.join(locked, 'notes.md'));
        expect(openPath).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
      } finally {
        fs.chmodSync(locked, 0o755);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')('refuses a link whose target has a blocked extension', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-ext-'));
      try {
        fs.writeFileSync(path.join(dir, 'tool.exe'), 'x');
        fs.symlinkSync(path.join(dir, 'tool.exe'), path.join(dir, 'readme.txt'));
        const result = await getHandler(IPC.SHELL_OPEN_PATH)(fakeEvent, path.join(dir, 'readme.txt'));
        expect(openPath).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: false, error: 'BLOCKED_EXTENSION' });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('opens the spelling it was given, once its real path is checked', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-real-'));
      try {
        fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
        fs.symlinkSync(path.join(dir, 'notes.md'), path.join(dir, 'link.md'));
        await getHandler(IPC.SHELL_OPEN_PATH)(fakeEvent, path.join(dir, 'link.md'));
        // A mapped drive must stay a drive letter for the app it opens in.
        expect(openPath).toHaveBeenCalledWith(path.join(dir, 'link.md'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses a missing path inside a linked credential folder, without revealing it', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-home-'));
      try {
        vi.spyOn(os, 'homedir').mockReturnValue(home);
        fs.mkdirSync(path.join(home, '.ssh'));
        const link = path.join(home, 'keys');
        fs.symlinkSync(path.join(home, '.ssh'), link);
        const missing = path.join(link, 'gone', 'id_rsa');
        const opened = await getHandler(IPC.SHELL_OPEN_PATH)(fakeEvent, missing);
        const openedWith = await getHandler(IPC.SHELL_OPEN_WITH)(fakeEvent, { appId: 'explorer', folderPath: link });
        expect(openPath).not.toHaveBeenCalled();
        expect(showItemInFolder).not.toHaveBeenCalled();
        expect(opened).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
        expect(openedWith).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
      } finally {
        vi.restoreAllMocks();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    // A share path is absolute only on Windows.
    it.runIf(process.platform === 'win32')('refuses a WSL share path into ~/.ssh', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const result = await handler(fakeEvent, '\\\\wsl$\\Ubuntu\\home\\me\\.ssh\\id_rsa');
      expect(openPath).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'BLOCKED_SENSITIVE' });
    });

    it('allows extension-less paths (folders)', async () => {
      const handler = getHandler(IPC.SHELL_OPEN_PATH);
      const input = fs.mkdtempSync(path.join(os.tmpdir(), 'openpath-dir-'));
      try {
        const result = await handler(fakeEvent, input);
        expect(openPath).toHaveBeenCalledWith(input);
        expect(result).toEqual({ ok: true, error: undefined });
      } finally {
        fs.rmSync(input, { recursive: true, force: true });
      }
    });
  });
});
