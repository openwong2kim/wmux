// What a bot asked its workers: kept masked and cut, outside anything a
// worker or a bot's own tools can read or write, read by the owner's window
// alone, gone with the task's row, and never in the way of a start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const handled = vi.hoisted(() => new Map<string, unknown>());
vi.mock('electron', () => ({ ipcMain: { handle: (c: string, f: unknown) => handled.set(c, f), removeHandler: (c: string) => handled.delete(c) }, app: { getPath: () => '' }, dialog: {}, shell: {}, BrowserWindow: class {} }));
import { LEDGER_TERMINAL_RETENTION_MS } from '../../../shared/ledger';
import { TASK_ASKED_IPC, TASK_ASKED_MAX } from '../../../shared/taskAsked';
import { workerFenceDataDirSecrets } from '../../agents/botWorkerFence';
import { botSandboxDenyRead } from '../botExecSandbox';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../secretRedaction';
import { getTaskAsks, TASK_ASKS_DIRNAME, TaskAsks } from '../taskAsks';
import { taskAskedHandler, taskAsksModule } from '../taskAsksModule';

const T1 = 'wtask-mxz1-a';
let root = '';
let dir = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-task-asks-'));
  dir = path.join(root, 'factory', TASK_ASKS_DIRNAME);
});
afterEach(() => {
  __resetRedactedSecretsForTesting();
  fs.rmSync(root, { recursive: true, force: true });
});
const file = (id: string) => path.join(dir, `${id}.json`);

describe('the kept words', () => {
  it('are the bot\'s, line for line, without hidden characters', () => {
    const asks = new TaskAsks(dir);
    asks.keep(T1, ' Fix the export.\r\n\r\n- keep\tthe tabs\n- bill\u202Egnp ');
    expect(asks.read(T1)).toEqual({ ok: true, text: 'Fix the export.\n\n- keep\tthe tabs\n- bill gnp' });
    if (process.platform !== 'win32') expect(fs.statSync(file(T1)).mode & 0o777).toBe(0o600);
  });

  it('are masked when written, and for a key stored since when read', () => {
    setRedactedSecrets([{ name: 'SHOP', value: 'first_secret_value_1' }]);
    const asks = new TaskAsks(dir);
    asks.keep(T1, 'log in with first_secret_value_1 or late_secret_value_22');
    expect(fs.readFileSync(file(T1), 'utf8')).not.toContain('first_secret_value_1');
    setRedactedSecrets([{ name: 'LATE', value: 'late_secret_value_22' }]);
    expect(asks.read(T1)).toMatchObject({ text: 'log in with [secret:SHOP] or [secret:LATE]' });
  });

  it('are cut at the limit and say so, also once the bot wrote again', () => {
    const asks = new TaskAsks(dir);
    asks.keep(T1, 'x '.repeat(TASK_ASKED_MAX));
    const kept = asks.read(T1);
    expect(kept).toMatchObject({ ok: true, cut: true });
    expect(kept.ok && kept.text.length).toBeLessThanOrEqual(TASK_ASKED_MAX);
    asks.wroteAgain(T1);
    expect(asks.read(T1)).toEqual({ ...kept, later: true });
  });

  it('are none for a task without any, an id that is no task\'s, or a damaged file', () => {
    const asks = new TaskAsks(dir);
    asks.keep(T1, '  \n ');
    asks.keep('../../x', 'words');
    asks.wroteAgain('wtask-none');
    expect(fs.existsSync(dir)).toBe(false);
    expect([T1, '../../x'].map((id) => asks.read(id))).toEqual([{ ok: false }, { ok: false }]);
    asks.keep(T1, 'words');
    fs.writeFileSync(file(T1), '{');
    expect(asks.read(T1)).toEqual({ ok: false });
  });

  it('that cannot be written hold nothing up', () => {
    fs.writeFileSync(path.join(root, 'factory'), 'a file');
    const log = vi.fn();
    expect(() => new TaskAsks(dir, log).keep(T1, 'words')).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('go with the task\'s row; a file as young as a start is left alone', () => {
    const asks = new TaskAsks(dir);
    for (const id of [T1, 'wtask-gone']) asks.keep(id, 'words');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not ours');
    const has = (id: string) => id === T1;
    asks.sweep(has);
    expect(fs.readdirSync(dir)).toHaveLength(3);
    const later = Date.now() + 2 * 3600_000;
    // The ledger lost lines since: its row may be among them, for the days a row stays.
    asks.sweep(has, later - 1, later);
    expect(fs.readdirSync(dir)).toHaveLength(3);
    asks.sweep(has, later - 1, later + LEDGER_TERMINAL_RETENTION_MS);
    expect(fs.readdirSync(dir).sort()).toEqual(['notes.txt', `${T1}.json`]);
    asks.keep('wtask-gone', 'words');
    // Lost before it was written: not its row.
    asks.sweep(has, Date.now() - 60_000, later);
    expect(fs.readdirSync(dir).sort()).toEqual(['notes.txt', `${T1}.json`]);
  });
});

describe('who reaches them', () => {
  it('no worker and no tool of a bot: the folder is closed to both', () => {
    expect(workerFenceDataDirSecrets(root)).toContain(dir);
    const denied = botSandboxDenyRead({ botDir: path.join(root, 'bot'), wmuxDir: root, env: {}, accountConfigDirs: [] });
    expect(denied.some((d) => dir === d || dir.startsWith(d + path.sep))).toBe(true);
  });

  it('the main window alone, over its own channel: the module registers no RPC', async () => {
    const register = vi.fn();
    const frame = {};
    const contents = { id: 1, mainFrame: frame };
    const win = { isDestroyed: () => false, webContents: contents } as never;
    const h = await taskAsksModule({ register } as never, { wmuxDir: () => root, getMainWindow: () => win } as never);
    await h?.start?.();
    try {
      expect(register).not.toHaveBeenCalled();
      expect([...handled.keys()]).toEqual([TASK_ASKED_IPC.read]);
      getTaskAsks()?.keep(T1, 'words');
      const read = taskAskedHandler(() => win, getTaskAsks);
      expect(await read({ sender: contents, senderFrame: frame } as never, { taskId: T1 })).toEqual({ ok: true, text: 'words' });
      for (const e of [{ sender: { id: 2 }, senderFrame: {} }, { sender: contents, senderFrame: {} }]) expect(await read(e as never, { taskId: T1 })).toEqual({ ok: false });
      expect(await read({ sender: contents, senderFrame: frame } as never, { taskId: 7 })).toEqual({ ok: false });
    } finally {
      await h?.dispose?.();
    }
    expect(handled.size).toBe(0);
    expect(getTaskAsks()).toBeNull();
  });
});
