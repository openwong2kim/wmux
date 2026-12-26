// The keys a pane's agent holds that ask the owner first, read from the
// session record, the task and the record of keys' use on disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  readable: true,
  panes: {} as Record<string, { workspaceId: string; at: number; taskId?: string }>,
  tasks: [] as { id: string; taskWorkspaceId: string; dispatch?: { origin: { kind: string; botId?: string } } }[],
}));
vi.mock('../../agents/botWorkerMergeGuard', () => ({
  isBotWorkerSession: (id: string) => !h.readable || id in h.panes,
  botWorkerSessionRecord: (id: string) => (h.readable ? h.panes[id] ?? null : null),
}));
vi.mock('../../deck/taskLedgerHost', () => ({
  getTaskLedger: () => ({ get: (id: string) => h.tasks.find((t) => t.id === id), findByTaskWorkspace: (ws: string) => h.tasks.find((t) => t.taskWorkspaceId === ws) }),
}));

import { __resetAppPanesForTesting, noteAppPane } from '../../connectors/appPanes';
import { askingKeysOf } from '../keyPanes';
import { setSecretGrantSource, type SecretGrantSource } from '../secretGrants';
import { SecretUseLog, setSecretUseLog } from '../vaultLog';

const A = 'bot-0000000a';
const START = 1_000_000_000;
let dir: string;
let at: number;
let log: SecretUseLog;
let rulesRead: boolean;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-panes-'));
  at = START;
  rulesRead = true;
  log = new SecretUseLog(dir, () => at, fs, () => undefined);
  setSecretUseLog(log);
  setSecretGrantSource(() => ({
    rulesRefusal: () => (rulesRead ? null : { ok: false }),
    countAsAsking: (names: readonly string[]) => names.filter((n) => n.startsWith('ASKS')),
  }) as unknown as SecretGrantSource);
  Object.assign(h, {
    readable: true,
    panes: { worker: { workspaceId: 'ws-1', at: START + 1_000, taskId: 't1' } },
    tasks: [{ id: 't1', taskWorkspaceId: 'ws-1', dispatch: { origin: { kind: 'bot', botId: A } } }],
  });
  log.record({ actor: 'bot', purpose: 'worker', botId: A, taskId: 't1', items: ['ASKS_NPM', 'PLAIN'] });
  log.record({ actor: 'bot', purpose: 'worker', botId: A, taskId: 't2', items: ['ASKS_OTHER'] });
});
afterEach(() => {
  setSecretUseLog(null);
  setSecretGrantSource(null);
  __resetAppPanesForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('askingKeysOf', () => {
  it('names the worker\'s own keys that ask, and nothing for a pane that is no worker\'s', async () => {
    expect(await askingKeysOf('worker')).toEqual(['ASKS_NPM']);
    expect(await askingKeysOf('mine')).toEqual([]);
  });

  it('counts a key given with a launch that reported a failure', async () => {
    h.panes.worker.taskId = 't3';
    h.tasks.push({ id: 't3', taskWorkspaceId: 'ws-3', dispatch: { origin: { kind: 'bot', botId: A } } });
    log.launchFailed(log.record({ actor: 'bot', purpose: 'worker', botId: A, taskId: 't3', items: ['ASKS_NPM'] }) as string);
    expect(await askingKeysOf('worker')).toEqual(['ASKS_NPM']);
  });

  it('counts every use of the pane\'s task, however long before the pane was recorded; what the log dropped before that is no gap', async () => {
    h.panes.worker.at = START + 3_600_000;
    expect(await askingKeysOf('worker')).toEqual(['ASKS_NPM']);
    // A damaged line counts up to the next one written.
    const file = path.join(dir, 'uses.jsonl');
    fs.writeFileSync(file, `{"id":\n${fs.readFileSync(file, 'utf8')}`);
    expect(await askingKeysOf('worker')).toEqual(['ASKS_NPM']);
    h.panes.worker.at = START + 1_000;
    expect(await askingKeysOf('worker')).toBeNull();
  });

  it('finds the task of a pane recorded without one by its workspace; a pane opened later beside the worker holds none of its keys', async () => {
    delete h.panes.worker.taskId;
    expect(await askingKeysOf('worker')).toEqual(['ASKS_NPM']);
    h.panes.worker.at = START + 600_000;
    expect(await askingKeysOf('worker')).toEqual([]);
  });

  it('says that it cannot tell when any of the records is missing or cannot be read', async () => {
    h.readable = false;
    expect(await askingKeysOf('mine')).toBeNull();
    h.readable = true;
    rulesRead = false;
    expect(await askingKeysOf('worker')).toBeNull();
    rulesRead = true;
    fs.appendFileSync(path.join(dir, 'uses.jsonl'), '{"id":\n');
    at += 5_000;
    log.record({ actor: 'owner', purpose: 'terminal', items: ['PLAIN'] });
    expect(await askingKeysOf('worker')).toBeNull();
    setSecretUseLog(null);
    expect(await askingKeysOf('worker')).toBeNull();
    h.tasks = [];
    setSecretUseLog(log);
    expect(await askingKeysOf('worker')).toBeNull();
  });

  it('knows the key of a connection the owner opened a terminal with', async () => {
    noteAppPane('mine', [{ id: 'con-0000000a', name: 'mail', secrets: [{ secret: 'ASKS_MAIL', as: 'header', header: 'X-Key' }] }] as never);
    expect(await askingKeysOf('mine')).toEqual(['ASKS_MAIL']);
  });
});
