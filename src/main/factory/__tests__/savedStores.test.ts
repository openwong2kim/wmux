// The bots' stores whose saves are flushed to the disk, so a save survives a
// power failure. Each is changed once by its own way in.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWriteJSON } from '../../../daemon/util/atomicWrite';
import { AccessRequestStore } from '../accessRequests';
import { BotCommandRulesStore } from '../botCommandRules';
import { BotStore } from '../botStore';
import { recordTurn } from '../budget';
import { ConnectorStore } from '../connectorStore';
import { FactorySettingsStore } from '../factorySettings';
import { GuestWorkspaceStore } from '../guestWorkspaces';
import { persisterWritesSettled } from '../versionedFile';

// The real write, watched.
vi.mock('../../../daemon/util/atomicWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../daemon/util/atomicWrite')>();
  return { ...real, atomicWriteJSON: vi.fn(real.atomicWriteJSON) };
});

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-saved-'));
  vi.mocked(atomicWriteJSON).mockClear();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const log = () => undefined;
const STORES: Array<[string, (file: string) => Promise<unknown>]> = [
  ['command rules', (file) => new BotCommandRulesStore(file).setCommandsEnabled('bot-0000000a', false)],
  ['connectors', (file) => new ConnectorStore(file, { log }).flush()],
  ['settings', (file) => new FactorySettingsStore(file).update({})],
  ['guest workspaces', (file) => {
    const store = new GuestWorkspaceStore({ file, log });
    store.load();
    return store.add('ws-1');
  }],
  ['access requests', (file) => {
    const store = new AccessRequestStore(file, { log });
    store.note({ botId: 'bot-0000000a', workspaceId: 'ws-1', identity: 'github.com/alice', repoKey: 'github.com/acme/shop', kind: 'issue.opened', ref: { issue: 1 } });
    return store.flush();
  }],
];

describe('a save that survives a power failure', () => {
  it.each(STORES)('%s', async (_name, save) => {
    const file = path.join(dir, 'store.json');
    await save(file);
    expect(vi.mocked(atomicWriteJSON).mock.calls.map(([to, , opts]) => [to, opts])).toEqual([[file, { durable: true }]]);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('the bots file', () => {
  /** Whether each write so far asked for the flush; then counted from zero. */
  const flushed = async () => {
    await persisterWritesSettled();
    const out = vi.mocked(atomicWriteJSON).mock.calls.map(([, , opts]) => opts?.durable === true);
    vi.mocked(atomicWriteJSON).mockClear();
    return out;
  };
  const made = async () => {
    const store = new BotStore(path.join(dir, 'bots.json'), { platform: 'darwin' });
    const r = store.create({ workspaceId: 'ws-1', name: 'Dev' });
    if (!r.ok) throw new Error(r.message);
    return { store, id: r.bot.id };
  };

  it('a change of a bot itself is flushed, its usage counts are not', async () => {
    const { store, id } = await made();
    expect(await flushed()).toEqual([true]);
    const changes: Array<() => unknown> = [
      () => store.update(id, { enabled: false }),
      () => store.setParked(id, { reason: 'human', at: 1 }),
      () => store.setFolder(id, { path: path.join(dir, 'work') }),
      () => store.setConnected(id, []),
    ];
    for (const change of changes) {
      change();
      expect(await flushed()).toEqual([true]);
    }
    store.mutateUsage(id, (u) => recordTurn(u, 1));
    expect(await flushed()).toEqual([false]);
    store.remove(id);
    expect(await flushed()).toEqual([true]);
  });

  it('of a flushed save and a plain one that fall together the flush wins, and one that failed is made up for', async () => {
    const { store, id } = await made();
    await flushed();
    store.mutateUsage(id, (u) => recordTurn(u, 1));
    store.setParked(id, { reason: 'human', at: 1 });
    store.mutateUsage(id, (u) => recordTurn(u, 2));
    expect(await flushed()).toEqual([true]);
    vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
    vi.mocked(atomicWriteJSON).mockRejectedValueOnce(new Error('no space'));
    store.setParked(id, null);
    expect(await flushed()).toEqual([true]);
    store.mutateUsage(id, (u) => recordTurn(u, 3));
    store.mutateUsage(id, (u) => recordTurn(u, 4));
    expect(await flushed()).toEqual([true]);
    store.mutateUsage(id, (u) => recordTurn(u, 5));
    expect(await flushed()).toEqual([false]);
  });
});
