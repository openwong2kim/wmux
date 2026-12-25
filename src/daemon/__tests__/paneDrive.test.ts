import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSourceText } from '../../test-utils/sourceText';

const spawned = vi.hoisted(() => [] as unknown[]);
vi.mock('../../shared/terminalPty', async (importOriginal) => (await import('../../test-utils/ptyTransportStub')).routeSpawnToNodePtyMock(importOriginal));
vi.mock('node-pty', () => {
  const spawn = (...args: unknown[]) => {
    spawned.push(args);
    return { pid: 4242, onData: () => ({ dispose: vi.fn() }), onExit: () => ({ dispose: vi.fn() }), write: vi.fn(), resize: vi.fn(), kill: vi.fn() };
  };
  return { default: { spawn }, spawn };
});
const drive = vi.hoisted(() => ({ asked: [] as unknown[][], answers: true }));
vi.mock('../../main/pty/networkRepo', () => ({
  folderAnswers: async (...args: unknown[]) => { drive.asked.push(args); return drive.answers; },
}));
vi.mock('../../shared/wsl', async (original) => ({
  ...await original<typeof import('../../shared/wsl')>(),
  isWslShell: (cmd: string) => cmd === 'wsl.exe',
}));

import { DaemonSessionManager } from '../DaemonSessionManager';
import { PaneDriveSilent, paneDriveAnswers } from '../paneDrive';

beforeEach(() => { Object.assign(drive, { asked: [], answers: true }); spawned.length = 0; });

describe('paneDriveAnswers', () => {
  it('asks about the folder of a pane, and not about one its distribution looks at', async () => {
    drive.answers = false;
    expect(await paneDriveAnswers({ cmd: 'pwsh.exe', cwd: 'Z:\\repo' }, 1000)).toBe(false);
    expect(await paneDriveAnswers({ cmd: 'wsl.exe', cwd: '/home/me' })).toBe(true);
    expect(await paneDriveAnswers({ cmd: 'pwsh.exe', cwd: '' })).toBe(true);
    expect(drive.asked).toEqual([['Z:\\repo', 1000]]);
  });
});

describe('a start in a folder', () => {
  let manager: DaemonSessionManager;
  const cwd = process.cwd();
  const pane = { id: 'p-1', cmd: process.execPath, cwd };
  /** The answer still owed. */
  let answer: (is: boolean) => void;
  const asked: Array<{ cmd: string; cwd: string }> = [];
  beforeEach(() => {
    asked.length = 0;
    manager = new DaemonSessionManager();
    manager.setDriveAnswers((p) => { asked.push(p); return new Promise((r) => { answer = r; }); });
  });
  afterEach(() => manager.disposeAll());
  const soon = () => new Promise<void>((r) => setImmediate(r));

  it('comes after the answer of its drive', async () => {
    const starting = manager.createSessionAsync(pane);
    await soon();
    expect(asked).toEqual([{ cmd: process.execPath, cwd }]);
    expect(spawned).toEqual([]);
    answer(true);
    expect((await starting).id).toBe('p-1');
    expect(spawned).toHaveLength(1);
  });

  it('is refused while the drive does not answer, and says so', async () => {
    const starting = manager.createSessionAsync(pane);
    await soon();
    answer(false);
    await expect(starting).rejects.toThrow(new PaneDriveSilent(cwd));
    await expect(starting).rejects.toThrow(/is not available: its drive does not answer\.$/);
    expect(spawned).toEqual([]);
    expect(manager.getSession('p-1')).toBeUndefined();
  });

  it('does not come any more for a pane that was closed meanwhile, nor once the daemon ends', async () => {
    for (const end of [() => manager.destroySession('p-1'), () => manager.cancelPendingCreates()]) {
      const starting = manager.createSessionAsync(pane);
      await soon();
      end();
      answer(true);
      await expect(starting).rejects.toThrow('Session creation cancelled');
    }
    expect(spawned).toEqual([]);
  });

  it('is checked last by the one who asked for it, once nothing is waited for any more', async () => {
    const order: string[] = [];
    let allowed = false;
    const beforeSpawn = async () => { order.push('checked'); if (!allowed) throw new Error('no longer allowed'); };
    const refused = manager.createSessionAsync({ ...pane, beforeSpawn });
    await soon();
    expect(order).toEqual([]);
    answer(true);
    await expect(refused).rejects.toThrow('no longer allowed');
    expect(spawned).toEqual([]);
    allowed = true;
    const started = manager.createSessionAsync({ ...pane, beforeSpawn });
    await soon();
    answer(true);
    await started;
    expect(order).toEqual(['checked', 'checked']);
  });
});

// index.ts runs main() at import, so what it does with the answer is read.
describe('a stored pane whose drive does not answer', () => {
  const src = readSourceText(path.join(__dirname, '..', 'index.ts'));
  const between = (from: string, to: string): string => {
    const at = src.indexOf(from);
    expect(at, from).toBeGreaterThan(-1);
    const end = src.indexOf(to, at);
    expect(end, to).toBeGreaterThan(at);
    return src.slice(at, end);
  };

  it('is asked about wherever the daemon starts one', () => {
    expect(src).toContain('sessionManager.setDriveAnswers(paneDriveAnswers);');
    // The start of the daemon, the restart of a supervised pane, a pane that is shown, a unit that runs unseen.
    expect(src.match(/await paneDriveAnswers\(|paneDriveAnswers\(session, kept\)/g)).toHaveLength(4);
  });

  it('is kept at the start of the daemon, before its folder is looked at', () => {
    const recover = between('async function recoverSessions(', '// === X8 supervised restart ===');
    const kept = recover.indexOf('if (!(await paneDriveAnswers(session))) {');
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(recover.indexOf('recoveryCwdLogged(session)'));
    const block = recover.slice(kept, recover.indexOf('continue;', kept));
    expect(block).toContain('keepForDrive();');
    const keep = recover.slice(recover.indexOf('const keepForDrive = (): void => {'), kept);
    expect(keep).toContain("session.state = 'suspended';");
    expect(keep).toContain('session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);');
    expect(keep).toContain('sessionManager.keepPendingRecovery(session, session.recoveryError);');
    // Its previous shell is stopped first: a later start must not put a second one beside it.
    expect(block.indexOf('await leftoverShells.get(session.id);')).toBeGreaterThan(-1);
    // And when the drive falls silent right after it has answered: the start asks again.
    const gaveUp = recover.split('log(\'error\', `Failed to recover session ${session.id}:`, err);').slice(0, -1);
    expect(gaveUp).toHaveLength(2);
    for (const before of gaveUp) expect(before).toMatch(/\} catch \(err\) \{\s+if \(err instanceof PaneDriveSilent\) \{\s+keepForDrive\(\);\s+continue;\s+\}\s+$/);
  });

  it('stays kept when its start is asked for, and is not started once it was closed', () => {
    const promote = between('const promoteSession = async (', 'const promoteOnce = createPromoteOnce(');
    const question = promote.indexOf('if (!startFresh && !(await paneDriveAnswers(session))) throw new PaneDriveSilent(session.cwd);');
    expect(question).toBeGreaterThan(-1);
    const closed = promote.indexOf('if (wasStored && !stored())', question);
    expect(closed).toBeGreaterThan(question);
    expect(closed).toBeLessThan(promote.indexOf('recoveryCwdLogged(session)'));
    expect(promote).toContain('const silent = err instanceof PaneDriveSilent;');
    expect(promote).toContain("silent ? 'DRIVE_SILENT' : 'SPAWN_FAILED'");
  });

  it('is started again by its supervision only while that is wanted', () => {
    const restart = between('async function restartSupervisedSession(', 'sessionManager.removeTombstone(id);');
    expect(restart).toMatch(/const wanted = \(\): boolean => !shuttingDown && sessionManager\.getSession\(id\) === managed\s+&& meta\.state === 'dead' && meta\.supervision\?\.status !== 'stopped';/);
    expect(restart).toMatch(/await paneDriveAnswers\(meta, wanted\);\s+if \(!wanted\(\)\) throw/);
  });

  it('is checked by the start itself, right before it, when a phone or browser asked for it', () => {
    const create = between('const createWebPane:', 'sessionLifecycle = {');
    const last = create.slice(create.indexOf('const beforeSpawn = async'));
    expect(last).toMatch(/if \(authorized && !await authorized\(\)\) throw new SessionAuthorizationExpiredError\(\);/);
    expect(last).toMatch(/remoteDurable: true,\s+beforeSpawn,/);
    expect(between('const createSessionRpc = async (', "pipeServer.onRpc('daemon.createSession'")).toContain('...(local?.beforeSpawn ? { beforeSpawn: local.beforeSpawn } : {}),');
  });
});
