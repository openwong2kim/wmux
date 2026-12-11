import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretCrypto, SecretCryptoState } from '../../factory/secretStore';
import type { TaskSupervisorGrant } from '../../../shared/a2aTaskSupervisor';
import {
  TASK_SUPERVISOR_BOOT_NOTICE,
  TASK_SUPERVISOR_FILE,
  TASK_SUPERVISOR_SEALED_FILE,
  TASK_SUPERVISOR_STORE_FAILED_NOTICE,
  TaskSupervisorGrantStore,
  type TaskSupervisorGrantDeps,
} from '../taskSupervisorGrant';

// A reversible stand-in for safeStorage, keyed so a copy made without the key does not unseal.
function fakeCrypto(state: SecretCryptoState = 'ok'): SecretCrypto {
  const KEY = 'k3y';
  const mix = (b: Buffer) => Buffer.from(b.map((c, i) => c ^ KEY.charCodeAt(i % KEY.length)));
  return {
    state: () => state,
    encrypt: (plain) => Buffer.concat([Buffer.from('SEAL:'), mix(Buffer.from(plain, 'utf8'))]),
    decrypt: (cipher) => {
      if (cipher.subarray(0, 5).toString() !== 'SEAL:') throw new Error('not sealed');
      return mix(cipher.subarray(5)).toString('utf8');
    },
  };
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-supervisor-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

function makeStore(over: Partial<TaskSupervisorGrantDeps> = {}) {
  const sent: TaskSupervisorGrant[] = [];
  const notices: string[] = [];
  const deps: TaskSupervisorGrantDeps = {
    dir,
    crypto: fakeCrypto(),
    send: async (grant) => { sent.push(grant); },
    notify: (text) => { notices.push(text); },
    ...over,
  };
  return { store: new TaskSupervisorGrantStore(deps), sent, notices };
}

const plainPath = () => path.join(dir, TASK_SUPERVISOR_FILE);
const sealedPath = () => path.join(dir, TASK_SUPERVISOR_SEALED_FILE);

describe('TaskSupervisorGrantStore: Settings SET', () => {
  it('resolves only after the daemon acknowledges, and the grant is in force only from then', async () => {
    let ack!: () => void;
    const { store } = makeStore({ send: () => new Promise<void>((resolve) => { ack = resolve; }) });
    let settled = false;
    const pending = store.set('ws-a').then((r) => { settled = true; return r; });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    expect(store.get()).toBeNull();
    ack();
    const result = await pending;
    expect(result).toEqual({ ok: true, grant: { workspaceId: 'ws-a', epoch: 1 }, persisted: true });
    expect(store.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
  });

  it('fails and leaves no grant when the daemon refuses', async () => {
    const refusing = makeStore({ send: async (g) => { if (g) throw new Error('answered for the app only'); } });
    const result = await refusing.store.set('ws-b');
    expect(result).toEqual({ ok: false, grant: null, error: 'answered for the app only' });
    expect(refusing.store.get()).toBeNull();
  });

  it('fails and leaves no grant when the daemon is down, and clears a grant held before', async () => {
    let down = false;
    const { store } = makeStore({ send: async () => { if (down) throw new Error('Daemon not connected'); } });
    await store.set('ws-a');
    down = true;
    const result = await store.set('ws-b');
    expect(result.ok).toBe(false);
    expect(store.get()).toBeNull();
    expect(JSON.parse(fs.readFileSync(plainPath(), 'utf8')).grant).toBeNull();
  });

  it('refuses a value that is not a workspace id', async () => {
    const { store, sent } = makeStore();
    expect((await store.set({ workspaceId: 'x' })).ok).toBe(false);
    expect((await store.set('')).ok).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('TaskSupervisorGrantStore: the stored copy', () => {
  it('editing the grant file at runtime grants nothing', async () => {
    const { store } = makeStore();
    await store.set(null);
    fs.writeFileSync(plainPath(), JSON.stringify({ version: 1, epoch: 9, grant: { workspaceId: 'ws-x', epoch: 9 } }));
    expect(store.get()).toBeNull();
    await store.set('ws-a');
    fs.writeFileSync(plainPath(), JSON.stringify({ version: 1, epoch: 9, grant: { workspaceId: 'ws-x', epoch: 9 } }));
    expect(store.get()).toEqual({ workspaceId: 'ws-a', epoch: 2 });
    await store.resend();
    expect(store.get()?.workspaceId).toBe('ws-a');
  });

  it('a stored grant that matches its sealed copy is restored at boot, with no notice', async () => {
    await makeStore().store.set('ws-a');
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
    expect(next.notices).toEqual([]);
  });

  it('a clean boot (no files) is no grant and no notice, even without safeStorage', () => {
    for (const state of ['ok', 'unavailable', 'basic_text'] as const) {
      const { store, notices } = makeStore({ crypto: fakeCrypto(state) });
      store.loadAtBoot();
      expect(store.get()).toBeNull();
      expect(notices).toEqual([]);
    }
  });

  it('a plain file that differs from its sealed copy at boot means no grant, plus one notice', async () => {
    await makeStore().store.set('ws-a');
    fs.writeFileSync(plainPath(), JSON.stringify({ version: 1, epoch: 1, grant: { workspaceId: 'ws-x', epoch: 1 } }));
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toBeNull();
    expect(next.notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
  });

  it('a plain file with no sealed copy at boot means no grant, plus one notice', () => {
    fs.writeFileSync(plainPath(), JSON.stringify({ version: 1, epoch: 1, grant: { workspaceId: 'ws-x', epoch: 1 } }));
    const { store, notices } = makeStore();
    store.loadAtBoot();
    expect(store.get()).toBeNull();
    expect(notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
  });

  it('a sealed copy that does not unseal, or a missing plain file, means no grant, plus one notice', async () => {
    await makeStore().store.set('ws-a');
    fs.writeFileSync(sealedPath(), Buffer.from('garbage').toString('base64'));
    const a = makeStore();
    a.store.loadAtBoot();
    expect(a.store.get()).toBeNull();
    expect(a.notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);

    await makeStore().store.set('ws-a');
    fs.unlinkSync(plainPath());
    const b = makeStore();
    b.store.loadAtBoot();
    expect(b.store.get()).toBeNull();
    expect(b.notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
  });

  it('stored files with safeStorage unavailable at boot mean no grant, plus one notice', async () => {
    await makeStore().store.set('ws-a');
    const { store, notices } = makeStore({ crypto: fakeCrypto('unavailable') });
    store.loadAtBoot();
    expect(store.get()).toBeNull();
    expect(notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
  });

  it('keeps counting the epoch across a revoke and a restart', async () => {
    const first = makeStore();
    await first.store.set('ws-a');
    await first.store.set(null);
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toBeNull();
    expect(next.notices).toEqual([]);
    expect((await next.store.set('ws-b')).grant).toEqual({ workspaceId: 'ws-b', epoch: 3 });
  });

  it('without safeStorage a SET is in force but not stored', async () => {
    const { store } = makeStore({ crypto: fakeCrypto('basic_text') });
    const result = await store.set('ws-a');
    expect(result).toEqual({ ok: true, grant: { workspaceId: 'ws-a', epoch: 1 }, persisted: false });
    expect(fs.existsSync(plainPath())).toBe(false);
    expect(fs.existsSync(sealedPath())).toBe(false);
  });
});

describe('TaskSupervisorGrantStore: read and store failures', () => {
  it('stored files that exist but cannot be read at boot mean no grant, plus one notice', async () => {
    await makeStore().store.set('ws-a');
    for (const file of [plainPath(), sealedPath()]) { fs.unlinkSync(file); fs.mkdirSync(file); }
    const { store, notices } = makeStore();
    store.loadAtBoot();
    expect(store.get()).toBeNull();
    expect(notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
  });

  it('a revoke whose store fails removes the previous pair, so the old grant does not return at boot', async () => {
    let sealFails = false;
    const base = fakeCrypto();
    const crypto: SecretCrypto = { ...base, encrypt: (plain) => { if (sealFails) throw new Error('seal failed'); return base.encrypt(plain); } };
    const { store, notices } = makeStore({ crypto });
    await store.set('ws-a');
    sealFails = true;
    expect(await store.set(null)).toEqual({ ok: true, grant: null, persisted: false });
    expect(notices).toEqual([]);
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toBeNull();
    expect(next.notices).toEqual([]);
  });

  it('a failed store that cannot remove the previous pair tells the person', async () => {
    let sealFails = false;
    const base = fakeCrypto();
    const crypto: SecretCrypto = { ...base, encrypt: (plain) => { if (sealFails) throw new Error('seal failed'); return base.encrypt(plain); } };
    const { store, notices } = makeStore({ crypto });
    await store.set('ws-a');
    sealFails = true;
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    await store.set(null);
    expect(notices).toEqual([TASK_SUPERVISOR_STORE_FAILED_NOTICE]);
  });

  it('a removed workspace clears memory and disk before the daemon answers', async () => {
    let block = false;
    const { store } = makeStore({ send: (g) => (block && g === null ? new Promise<void>(() => undefined) : Promise.resolve()) });
    await store.set('ws-a');
    block = true;
    void store.clearIfWorkspace('ws-a');
    await vi.waitFor(() => expect(store.get()).toBeNull(), { timeout: 5_000 });
    expect(JSON.parse(fs.readFileSync(plainPath(), 'utf8')).grant).toBeNull();
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toBeNull();
  });
});

describe('TaskSupervisorGrantStore: daemon and workspaces', () => {
  it('re-sends the grant in force after the daemon reconnects, none included', async () => {
    const { store, sent } = makeStore();
    await store.resend();
    await store.set('ws-a');
    await store.resend();
    expect(sent).toEqual([null, { workspaceId: 'ws-a', epoch: 1 }, { workspaceId: 'ws-a', epoch: 1 }]);
  });

  it('a removed workspace clears the grant that names it, and only that one', async () => {
    const { store, sent } = makeStore();
    await store.set('ws-a');
    await store.clearIfWorkspace('ws-b');
    expect(store.get()?.workspaceId).toBe('ws-a');
    await store.clearIfWorkspace('ws-a');
    expect(store.get()).toBeNull();
    expect(sent.at(-1)).toBeNull();
    expect(JSON.parse(fs.readFileSync(plainPath(), 'utf8')).grant).toBeNull();
  });

  it('runs sends one after another, so the daemon ends with the latest value', async () => {
    const order: Array<string | null> = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const send = vi.fn(async (g: TaskSupervisorGrant) => {
      order.push(`start:${g?.workspaceId ?? null}`);
      if (g?.workspaceId === 'ws-a') await firstHeld;
      order.push(`end:${g?.workspaceId ?? null}`);
    });
    const { store } = makeStore({ send });
    const both = Promise.all([store.set('ws-a'), store.set('ws-b')]);
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['start:ws-a']);
    releaseFirst();
    await both;
    expect(order).toEqual(['start:ws-a', 'end:ws-a', 'start:ws-b', 'end:ws-b']);
    expect(store.get()?.workspaceId).toBe('ws-b');
  });
});
