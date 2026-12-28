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

import { LAYOUT_UNKNOWN_MARKER_FILE, SessionManager } from '../SessionManager';
import { SESSION_DATA_REGISTRY } from '../../../daemon/util/atomicWrite';
import { LAYOUT_HELD_TTL_HOURS } from '../../../daemon/heldSessions';
import type { SessionData } from '../../../shared/types';

const SESSION_SLOTS = ['', '.bak', '.bak.1', '.bak.2', '.bak.3'] as const;

function freshDir(): void {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
}

function sessionPath(suffix: (typeof SESSION_SLOTS)[number] = ''): string {
  return path.join(tmpRoot, `session.json${suffix}`);
}

function markerPath(): string {
  return path.join(tmpRoot, LAYOUT_UNKNOWN_MARKER_FILE);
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
    expect(fs.existsSync(markerPath())).toBe(true);
    expect(typeof (JSON.parse(fs.readFileSync(markerPath(), 'utf8')) as { at: unknown }).at).toBe('number');

    // The recovered session can save again, and the unreadable primary is kept
    // in corrupted/ by the atomic write path rather than silently thrown away.
    sm.save(makeSession('pty-recovered'));
    expect(new SessionManager().load()?.workspaces[0]?.id).toBe('ws-1');
    // The dated marker keeps the unknown-layout state true across instances.
    expect(new SessionManager().hasUnknownPriorLayout()).toBe(true);
    const kept = fs.readdirSync(path.join(tmpRoot, 'corrupted'));
    expect(kept.some((name) => name.startsWith('session.json.') && name.endsWith('.bak'))).toBe(true);
  });

  it('honours the layout-unknown marker for LAYOUT_HELD_TTL_HOURS and then expires it', () => {
    const at = Date.parse('2026-12-28T00:00:00.000Z');
    fs.writeFileSync(markerPath(), JSON.stringify({ at }), 'utf8');
    const sm = new SessionManager();
    const ttlMs = LAYOUT_HELD_TTL_HOURS * 60 * 60 * 1000;
    expect(sm.hasUnknownPriorLayout(at + ttlMs - 1)).toBe(true);
    expect(sm.hasUnknownPriorLayout(at + ttlMs)).toBe(false);
  });

  it('applies the TTL to the in-memory recovery state when the marker is gone', () => {
    writeZeroSlots();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();
    expect(sm.load()).toBeNull();
    fs.rmSync(markerPath());

    const now = Date.now();
    const ttlMs = LAYOUT_HELD_TTL_HOURS * 60 * 60 * 1000;
    expect(sm.hasUnknownPriorLayout(now + ttlMs - 60_000)).toBe(true);
    expect(sm.hasUnknownPriorLayout(now + ttlMs + 60_000)).toBe(false);
  });

  it('falls back to the marker modification time when the marker is malformed, and expires it', () => {
    fs.writeFileSync(markerPath(), 'not json', 'utf8');
    const sm = new SessionManager();
    expect(sm.hasUnknownPriorLayout()).toBe(true);

    const old = new Date(Date.now() - LAYOUT_HELD_TTL_HOURS * 60 * 60 * 1000 - 60_000);
    fs.utimesSync(markerPath(), old, old);
    expect(sm.hasUnknownPriorLayout()).toBe(false);
  });

  it('recovers after a boot-time targeted read already quarantined the invalid primary', () => {
    fs.writeFileSync(sessionPath(), JSON.stringify({ workspaces: 'not-an-array', activeWorkspaceId: 'ws-1' }), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sm = new SessionManager();

    expect(sm.readSpellcheckEnabled()).toBeNull();
    expect(fs.existsSync(sessionPath())).toBe(false);
    expect(sm.hasUnknownPriorLayout()).toBe(false);

    expect(sm.load()).toBeNull();
    expect(sm.hasUnknownPriorLayout()).toBe(true);
    expect(fs.existsSync(markerPath())).toBe(true);
    expect(warningLines(warn).some((line) => line.includes('all backups are corrupt'))).toBe(true);
  });

  it('does not recover when a migration throws', () => {
    fs.writeFileSync(sessionPath(), JSON.stringify(makeSession('pty-migrator')), 'utf8');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const steps = SESSION_DATA_REGISTRY.steps;
    try {
      SESSION_DATA_REGISTRY.steps = [{
        fromVersion: 0,
        toVersion: 1,
        migrate: () => { throw new Error('migration failed'); },
      }];
      expect(() => new SessionManager().load()).toThrow('refusing to treat as first launch');
      expect(fs.existsSync(markerPath())).toBe(false);
    } finally {
      SESSION_DATA_REGISTRY.steps = steps;
    }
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

  it('still throws when a slot is unreadable on the first read, even if a later read would succeed', () => {
    writeZeroSlots();
    const read = fs.readFileSync.bind(fs);
    let bakReads = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(file).endsWith('.bak')) {
        bakReads += 1;
        if (bakReads === 1) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        return '\0'.repeat(256);
      }
      return read(file, options as never);
    }) as typeof fs.readFileSync);

    expect(() => new SessionManager().load()).toThrow('refusing to treat as first launch');
    // The first read's error is final: no second scan, and no recovery marker.
    expect(bakReads).toBe(1);
    expect(read(sessionPath()).equals(Buffer.alloc(256))).toBe(true);
    expect(fs.existsSync(markerPath())).toBe(false);
    expect(fs.existsSync(path.join(tmpRoot, 'corrupted'))).toBe(false);
  });
});
