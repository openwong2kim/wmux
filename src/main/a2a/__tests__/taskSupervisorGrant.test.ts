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
  taskSupervisorRestoredNotice,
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
    // A clock at zero: epochs count 1, 2, 3 unless a test sets the time.
    now: () => 0,
    // Retries wait forever unless a test drives them.
    wait: () => new Promise<void>(() => undefined),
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

  it('a stored grant that matches its sealed copy is restored at boot, with a notice naming the workspace', async () => {
    await makeStore().store.set('ws-a');
    const next = makeStore({ workspaceName: (id) => (id === 'ws-a' ? 'Planner' : undefined) });
    next.store.loadAtBoot();
    expect(next.store.get()).toEqual({ workspaceId: 'ws-a', epoch: 1 });
    expect(next.notices).toEqual([taskSupervisorRestoredNotice('Planner')]);
    expect(next.notices[0]).toContain('Planner');
  });

  it('a stored revoke is restored at boot with no notice', async () => {
    const first = makeStore();
    await first.store.set('ws-a');
    await first.store.set(null);
    const next = makeStore();
    next.store.loadAtBoot();
    expect(next.store.get()).toBeNull();
    expect(next.notices).toEqual([]);
  });

  it('a refused boot removes the stored pair, so a later boot has no grant even once the cause is gone', async () => {
    await makeStore().store.set('ws-a');
    // safeStorage unavailable at this boot: refused.
    const refused = makeStore({ crypto: fakeCrypto('unavailable') });
    refused.store.loadAtBoot();
    expect(refused.store.get()).toBeNull();
    expect(refused.notices).toEqual([TASK_SUPERVISOR_BOOT_NOTICE]);
    // safeStorage is back: still no grant, and nothing to report.
    const later = makeStore();
    later.store.loadAtBoot();
    expect(later.store.get()).toBeNull();
    expect(later.notices).toEqual([]);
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
    expect(notices).toContain(TASK_SUPERVISOR_BOOT_NOTICE);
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
    store.clearIfWorkspace('ws-a');
    expect(store.get()).toBeNull();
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
    store.clearIfWorkspace('ws-b');
    expect(store.get()?.workspaceId).toBe('ws-a');
    store.clearIfWorkspace('ws-a');
    expect(store.get()).toBeNull();
    await vi.waitFor(() => expect(sent.at(-1)).toBeNull(), { timeout: 5_000 });
    expect((await store.set('ws-a')).ok).toBe(false);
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

describe('TaskSupervisorGrantStore: epochs only rise across restarts', () => {
  // Time moves on between runs, as it does across a restart.
  let t = 1_000;
  const now = () => t++;
  const restartEpochAbove = async (prior: number[], over: Partial<TaskSupervisorGrantDeps> = {}) => {
    const next = makeStore({ now, ...over });
    next.store.loadAtBoot();
    const grant = (await next.store.set('ws-z')).grant;
    for (const e of prior) expect(grant!.epoch).toBeGreaterThan(e);
  };

  it('after a refused boot', async () => {
    const first = makeStore({ now });
    const epochs = [(await first.store.set('ws-a')).grant!.epoch];
    fs.writeFileSync(plainPath(), 'edited');
    await restartEpochAbove(epochs);
  });

  it('without safeStorage', async () => {
    const first = makeStore({ now, crypto: fakeCrypto('unavailable') });
    const epochs = [(await first.store.set('ws-a')).grant!.epoch, (await first.store.set('ws-b')).grant!.epoch];
    await restartEpochAbove(epochs, { crypto: fakeCrypto('unavailable') });
  });

  it('after a failed store', async () => {
    let sealFails = false;
    const base = fakeCrypto();
    const crypto: SecretCrypto = { ...base, encrypt: (plain) => { if (sealFails) throw new Error('seal failed'); return base.encrypt(plain); } };
    const first = makeStore({ now, crypto });
    const epochs = [(await first.store.set('ws-a')).grant!.epoch];
    sealFails = true;
    epochs.push((await first.store.set('ws-b')).grant!.epoch);
    await restartEpochAbove(epochs);
  });
});

describe('TaskSupervisorGrantStore: pushes retried until acknowledged', () => {
  it('a re-send that fails is retried until the daemon acknowledges', async () => {
    let failures = 2;
    const sent: TaskSupervisorGrant[] = [];
    const waits: number[] = [];
    const { store } = makeStore({
      send: async (g) => { sent.push(g); if (failures-- > 0) throw new Error('rate limited'); },
      wait: async (ms) => { waits.push(ms); },
    });
    await store.resend();
    expect(sent).toEqual([null, null, null]);
    expect(waits).toEqual([250, 500]);
  });

  it('a failed set asks the daemon for none until it acknowledges', async () => {
    let down = true;
    const sent: TaskSupervisorGrant[] = [];
    let release!: () => void;
    const { store } = makeStore({
      send: async (g) => { sent.push(g); if (down) throw new Error('Daemon not connected'); },
      wait: () => new Promise<void>((resolve) => { release = resolve; }),
    });
    expect((await store.set('ws-a')).ok).toBe(false);
    await vi.waitFor(() => expect(sent).toEqual([{ workspaceId: 'ws-a', epoch: 1 }, null]), { timeout: 5_000 });
    down = false;
    release();
    await vi.waitFor(() => expect(sent).toEqual([{ workspaceId: 'ws-a', epoch: 1 }, null, null]), { timeout: 5_000 });
  });

  it('a retry stops once a newer set replaces it, and never sends the old value', async () => {
    let failing = true;
    const sent: TaskSupervisorGrant[] = [];
    let release!: () => void;
    const { store } = makeStore({
      send: async (g) => { sent.push(g); if (failing) throw new Error('rate limited'); },
      wait: () => new Promise<void>((resolve) => { release = resolve; }),
    });
    const resent = store.resend();
    await vi.waitFor(() => expect(sent).toEqual([null]), { timeout: 5_000 });
    failing = false;
    expect((await store.set('ws-b')).ok).toBe(true);
    release();
    await resent;
    expect(sent).toEqual([null, { workspaceId: 'ws-b', epoch: 1 }]);
  });

  it('a re-send asked for while a set is in flight sends the value that set leaves', async () => {
    let ack!: () => void;
    const sent: TaskSupervisorGrant[] = [];
    const { store } = makeStore({
      send: (g) => { sent.push(g); return sent.length === 1 ? new Promise<void>((resolve) => { ack = resolve; }) : Promise.resolve(); },
    });
    const setting = store.set('ws-a');
    const resent = store.resend();
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5_000 });
    ack();
    await setting;
    await resent;
    expect(sent).toEqual([{ workspaceId: 'ws-a', epoch: 1 }, { workspaceId: 'ws-a', epoch: 1 }]);
  });
});
