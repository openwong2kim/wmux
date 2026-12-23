import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keyHolders, stopKeyHolders } from '../vaultHolders';
import { SecretUseLog } from '../vaultLog';
import type { FactoryStopPorts } from '../factoryStop';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp2-holders-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const row = (id: string, status: string) => ({ id, status, rev: 1, ownerWorkspaceId: 'ws-1', dispatch: { origin: { kind: 'bot', botId: 'bot-0000000a' } } });

describe('the workers that already hold keys', () => {
  it('are the tasks given a key whose worker still runs: not a failed launch, a check or a sign-in alone', () => {
    const log = new SecretUseLog(dir);
    const use = (taskId: string, purpose: 'worker' | 'resume' | 'worker_connection' | 'tool_list', items: string[] = ['NPM_TOKEN']) => log.record({ actor: 'bot', purpose, taskId, items }) as string;
    use('wtask-a', 'worker');
    use('wtask-b', 'resume');
    log.launchFailed(use('wtask-failed', 'worker'));
    use('wtask-signin', 'worker_connection', []);
    log.record({ actor: 'owner', purpose: 'connection_check', items: ['API_KEY'] });
    fs.appendFileSync(path.join(dir, 'uses.jsonl'), '{"half');
    expect([...log.tasksGivenKeys()]).toEqual(['wtask-a', 'wtask-b']);
    // Its worker started again in a new pane, without the key.
    use('wtask-again', 'worker');
    log.paneReplaced('wtask-again');
    log.paneReplaced('wtask-never');
    expect([...log.tasksGivenKeys()]).toEqual(['wtask-a', 'wtask-b']);
    expect(fs.readFileSync(path.join(dir, 'uses.jsonl'), 'utf8')).not.toContain('wtask-never');
    const deps = { given: () => log.tasksGivenKeys(), stopPorts: () => null };
    expect(keyHolders({ ...deps, running: () => new Set(['wtask-b', 'wtask-other']) })).toEqual(['wtask-b']);
    // Not known what runs: the open tasks.
    const ledger = { get: (id: string) => row(id, id === 'wtask-a' ? 'working' : 'completed') };
    expect(keyHolders({ ...deps, running: () => null, stopPorts: () => ({ ledger }) as unknown as FactoryStopPorts })).toEqual(['wtask-a']);
  });

  it('Stop counts the ones it stopped and the ones left, such as a task that had ended', async () => {
    const rows = new Map([['wtask-open', row('wtask-open', 'working')], ['wtask-ended', row('wtask-ended', 'completed')]]);
    const ports = {
      ledger: { get: (id: string) => rows.get(id) ?? null, list: () => [...rows.values()], update: async ({ id }: { id: string }) => { rows.get(id)!.status = 'cancelled'; return { ok: true }; } },
      gates: () => null, runtime: () => null, botIds: () => [], stopWorker: vi.fn(async () => 1), log: () => undefined,
    } as unknown as FactoryStopPorts;
    const r = await stopKeyHolders({ given: () => new Set(rows.keys()), running: () => new Set(rows.keys()), stopPorts: () => ports });
    expect(r).toEqual({ ok: true, stopped: 1, left: 1 });
    expect(rows.get('wtask-open')?.status).toBe('cancelled');
  });
});
