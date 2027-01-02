// The bots' stores whose saves are flushed to the disk, so a save survives a
// power failure. Each is changed once by its own way in.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWriteJSON } from '../../../daemon/util/atomicWrite';
import { AccessRequestStore } from '../accessRequests';
import { BotCommandRulesStore } from '../botCommandRules';
import { ConnectorStore } from '../connectorStore';
import { FactorySettingsStore } from '../factorySettings';
import { GuestWorkspaceStore } from '../guestWorkspaces';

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
