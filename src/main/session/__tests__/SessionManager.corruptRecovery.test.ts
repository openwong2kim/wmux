/**
 * Session recovery when every persisted slot is corrupt.
 *
 * A hard power loss or bugcheck can leave session.json and all of its rotation
 * backups zero-filled. The loader must not permanently lock the app out of
 * saving settings in that case, while a read error on a possibly-good file
 * still must never be treated as corruption (the lock-out guard for transient
 * antivirus/indexer locks stays in place).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const tmpRoot = path.join(os.tmpdir(), 'wmux-sessionmgr-corrupt-recovery-test');

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => tmpRoot),
  },
}));

import { SessionManager } from '../SessionManager';
import type { SessionData } from '../../../shared/types';

const SESSION_SLOTS = ['', '.bak', '.bak.1', '.bak.2', '.bak.3'] as const;

function freshDir(): void {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
}

function sessionPath(suffix: (typeof SESSION_SLOTS)[number] = ''): string {
  return path.join(tmpRoot, `session.json${suffix}`);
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

function writeZeroSlots(): void {
  for (const suffix of SESSION_SLOTS) {
    fs.writeFileSync(sessionPath(suffix), Buffer.alloc(256));
  }
}

function warningLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((args) => args.map(String).join(' '));
}

describe('SessionManager — corrupt session recovery', () => {
  beforeEach(freshDir);

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('treats a zero-filled primary and every backup as corrupt and starts a clean session', () => {
    writeZeroSlots();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();

    expect(sm.load()).toBeNull();
    expect(warningLines(warn).some((line) => line.includes('all backups are corrupt'))).toBe(true);
    expect(sm.hasUnknownPriorLayout()).toBe(true);

    // The recovered session can save again, and the unreadable primary is kept
    // in corrupted/ by the atomic write path rather than silently thrown away.
    sm.save(makeSession('pty-recovered'));
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
    const kept = fs.readdirSync(path.join(tmpRoot, 'corrupted'));
    expect(kept.some((name) => name.startsWith('session.json.') && name.endsWith('.bak'))).toBe(true);
  });

  it('keeps the prior-layout flag clear for a first launch and a valid backup load', () => {
    const first = new SessionManager();
    expect(first.load()).toBeNull();
    expect(first.hasUnknownPriorLayout()).toBe(false);

    fs.writeFileSync(sessionPath(), Buffer.alloc(256));
    fs.writeFileSync(sessionPath('.bak'), JSON.stringify(makeSession('pty-from-backup')), 'utf8');
    const fromBackup = new SessionManager();
    expect(fromBackup.load()).not.toBeNull();
    expect(fromBackup.hasUnknownPriorLayout()).toBe(false);
  });

  it('recovers when only a zero-filled primary exists and no backups were written yet', () => {
    fs.writeFileSync(sessionPath(), Buffer.alloc(256));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();

    expect(sm.load()).toBeNull();
    sm.save(makeSession('pty-recovered-single'));
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('recovers through the async periodic save path and keeps the corrupt primary aside', async () => {
    writeZeroSlots();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();
    expect(sm.load()).toBeNull();

    sm.saveAsync(makeSession('pty-recovered-async'));
    await sm.flush();

    const loaded = new SessionManager().load();
    const root = loaded?.workspaces[0]?.rootPane;
    expect(root?.type).toBe('leaf');
    if (root?.type === 'leaf') expect(root.surfaces[0]?.ptyId).toBe('pty-recovered-async');
    const kept = fs.readdirSync(path.join(tmpRoot, 'corrupted'));
    expect(kept.some((name) => name.startsWith('session.json.') && name.endsWith('.bak'))).toBe(true);
  });

  it('replaces every zero-filled backup slot once the recovered session saves repeatedly', () => {
    writeZeroSlots();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();
    expect(sm.load()).toBeNull();

    for (let i = 0; i < SESSION_SLOTS.length; i++) {
      sm.save(makeSession(`pty-recovered-${i}`));
    }

    // With rotation enabled, five writes push the good primary through every
    // backup slot, so no zero-filled slot is left to be chosen as a fallback.
    for (const suffix of SESSION_SLOTS) {
      expect(() => JSON.parse(fs.readFileSync(sessionPath(suffix), 'utf8'))).not.toThrow();
    }
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('recovers when every slot parses as JSON but fails SessionData validation', () => {
    for (const suffix of SESSION_SLOTS) {
      fs.writeFileSync(sessionPath(suffix), '{"not":"a session"}', 'utf8');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();

    expect(sm.load()).toBeNull();
    expect(warningLines(warn).some((line) => line.includes('all backups are corrupt'))).toBe(true);

    // atomicReadJSONSync quarantined each shape-rejected slot while walking the
    // fallback chain; none of them is left to block the next save.
    expect(fs.readdirSync(path.join(tmpRoot, 'corrupted')).length).toBe(SESSION_SLOTS.length);
    sm.save(makeSession('pty-after-shape-recovery'));
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
  });

  it('still restores a valid backup when the primary is zero-filled', () => {
    fs.writeFileSync(sessionPath(), Buffer.alloc(256));
    fs.writeFileSync(sessionPath('.bak'), JSON.stringify(makeSession('pty-from-backup')), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const loaded = new SessionManager().load();
    expect(loaded).not.toBeNull();
    const root = loaded?.workspaces[0]?.rootPane;
    expect(root?.type).toBe('leaf');
    if (root?.type === 'leaf') expect(root.surfaces[0]?.ptyId).toBe('pty-from-backup');
    expect(warningLines(warn).some((line) => line.includes('all backups are corrupt'))).toBe(false);
  });

  it('still throws when a corrupt primary has a backup that cannot be read', () => {
    fs.writeFileSync(sessionPath(), Buffer.alloc(256));
    fs.writeFileSync(sessionPath('.bak'), Buffer.alloc(256));
    const read = fs.readFileSync.bind(fs);
    const exists = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(file).endsWith('.bak')) {
        throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      }
      return read(file, options as never);
    }) as typeof fs.readFileSync);
    // existsSync reports false for some access failures; the scan must still
    // attempt the read and treat the failure as an unresolved slot.
    vi.spyOn(fs, 'existsSync').mockImplementation((file) => {
      if (String(file).endsWith('.bak')) return false;
      return exists(file);
    });

    expect(() => new SessionManager().load()).toThrow('refusing to treat as first launch');
    // The unreadable slot is not treated as corrupt and is left on disk untouched.
    expect(read(sessionPath()).equals(Buffer.alloc(256))).toBe(true);
    expect(exists(sessionPath('.bak'))).toBe(true);
    expect(exists(path.join(tmpRoot, 'corrupted'))).toBe(false);
  });
});
