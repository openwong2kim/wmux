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
const drive = vi.hoisted(() => ({ asked: [] as unknown[][], answers: true, trouble: null as 'silent' | 'missing' | null }));
vi.mock('../../main/pty/networkRepo', () => ({
  folderAnswers: async (...args: unknown[]) => { drive.asked.push(args); return drive.answers; },
  driveTrouble: async (...args: unknown[]) => { drive.asked.push(args); return drive.trouble; },
}));
vi.mock('../../shared/wsl', async (original) => ({
  ...await original<typeof import('../../shared/wsl')>(),
  isWslShell: (cmd: string) => cmd === 'wsl.exe',
}));

import { DaemonSessionManager } from '../DaemonSessionManager';
import { PaneWaitsForDrive, paneDriveAnswers, paneDriveTrouble } from '../paneDrive';

beforeEach(() => { Object.assign(drive, { asked: [], answers: true, trouble: null }); spawned.length = 0; });

describe('paneDriveAnswers', () => {
  it('asks about the folder of a pane, and not about one its distribution looks at', async () => {
    drive.answers = false;
    expect(await paneDriveAnswers({ cmd: 'pwsh.exe', cwd: 'Z:\\repo' })).toBe(false);
    expect(await paneDriveAnswers({ cmd: 'wsl.exe', cwd: '/home/me' })).toBe(true);
    expect(await paneDriveAnswers({ cmd: 'pwsh.exe', cwd: '' })).toBe(true);
    expect(drive.asked).toEqual([['Z:\\repo']]);
  });
});

describe('paneDriveTrouble', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says what a stored pane has to wait for, except for one its distribution looks at', async () => {
    for (const trouble of ['silent', 'missing', null] as const) {
      drive.trouble = trouble;
      expect(await paneDriveTrouble({ cmd: 'pwsh.exe', cwd: 'Z:\\repo' })).toBe(trouble);
    }
    drive.trouble = 'silent';
    expect(await paneDriveTrouble({ cmd: 'wsl.exe', cwd: '/home/me' })).toBeNull();
    expect(await paneDriveTrouble({ cmd: 'pwsh.exe', cwd: '' })).toBeNull();
  });

  it('waits for as long as it is told to, and asks now and then only: that may take hours', async () => {
    drive.trouble = 'missing';
    let wanted = true;
    const said: unknown[] = [];
    void paneDriveTrouble({ cmd: 'pwsh.exe', cwd: 'Z:\\repo' }, () => wanted).then((trouble) => said.push(trouble));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said).toEqual([]);
    expect(drive.asked.length).toBeGreaterThan(5);
    expect(drive.asked.length).toBeLessThan(20);
    drive.trouble = null;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(said).toEqual([null]);
    drive.trouble = 'silent';
    void paneDriveTrouble({ cmd: 'pwsh.exe', cwd: 'Z:\\repo' }, () => wanted).then((trouble) => said.push(trouble));
    await vi.advanceTimersByTimeAsync(10_000);
    wanted = false;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(said).toEqual([null, 'silent']);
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
    await expect(starting).rejects.toThrow(new PaneWaitsForDrive(cwd, 'silent'));
    await expect(starting).rejects.toThrow(/is not available: its drive does not answer\.$/);
    expect(new PaneWaitsForDrive(cwd, 'missing').message).toMatch(/is not available: its drive is not connected\.$/);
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
describe('a stored pane whose drive does not answer, or is not connected', () => {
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
    for (const question of ['const trouble = await paneDriveTrouble(session);', 'await paneDriveTrouble(meta, wanted);', 'const trouble = startFresh ? null : await paneDriveTrouble(session);', 'promotions.push(paneDriveTrouble(session)']) expect(src.split(question), question).toHaveLength(2);
  });

  it('is kept at the start of the daemon, before its folder is looked at', () => {
    const recover = between('async function recoverSessions(', '// === X8 supervised restart ===');
    const kept = recover.indexOf('const trouble = await paneDriveTrouble(session);');
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(recover.indexOf('recoveryCwdLogged(session)'));
    const block = recover.slice(kept, recover.indexOf('continue;', kept));
    expect(block).toContain('keepForDrive(trouble);');
    const keep = recover.slice(recover.indexOf('const keepForDrive = (trouble: DriveTrouble): void => {'), kept);
    expect(keep).toContain("session.state = 'suspended';");
    expect(keep).toContain('session.bufferDumpPath ??= stateWriter.getBufferDumpPath(session.id);');
    expect(keep).toContain('sessionManager.keepPendingRecovery(session, session.recoveryError);');
    // Its previous shell is stopped first: a later start must not put a second one beside it.
    expect(block.indexOf('await leftoverShells.get(session.id);')).toBeGreaterThan(-1);
    // And when the drive falls silent right after it has answered: the start
    // asks again. With its scrollback: before the attempt that is without any.
    const failures = recover.split(/log\('error', `Failed to recover session \$\{session\.id\}(?: from snapshot)?:`, err\);/).slice(0, -1);
    expect(failures).toHaveLength(3);
    for (const before of failures) expect(before).toMatch(/\} catch \(err\) \{\s+(?:\/\/ [^\n]+\s+)?if \(err instanceof PaneWaitsForDrive\) \{\s+keepForDrive\(err\.trouble\);\s+continue;\s+\}\s+$/);
  });

  it('stays kept when its start is asked for, and is not started once it was closed', () => {
    const promote = between('const promoteSession = async (', 'const promoteOnce = createPromoteOnce(');
    const question = promote.indexOf('if (trouble) throw new PaneWaitsForDrive(session.cwd, trouble);');
    expect(question).toBeGreaterThan(-1);
    const closed = promote.indexOf('if (wasStored && !stored())', question);
    expect(closed).toBeGreaterThan(question);
    expect(closed).toBeLessThan(promote.indexOf('recoveryCwdLogged(session)'));
    expect(promote).toContain('const drive = err instanceof PaneWaitsForDrive ? err.trouble : null;');
    expect(promote).toContain("drive ? DRIVE_CODE[drive] : 'SPAWN_FAILED'");
    // The window names the folder in its own words.
    expect(promote).toContain("...(code === 'SPAWN_FAILED' ? {} : { folder: session.cwd })");
  });

  it('comes back as it would have at the start: with what the agent left about its conversation', () => {
    expect(between('const keepForDrive = (', 'const trouble = ')).toContain('waitedForDrive.add(session.id);');
    const promote = between('const promoteSession = async (', 'const promoteOnce = createPromoteOnce(');
    // Also one that was held for its credentials first, or skipped by the cap.
    expect(promote).toMatch(/if \(drive\) waitedForDrive\.add\(sessionId\);/);
    const asAtTheStart = promote.slice(promote.indexOf('if (!startFresh && (heldStart || waitedForDrive.has(sessionId))) {'), promote.indexOf('} else if (!startFresh && customResumeOffer('));
    expect(asAtTheStart).toContain('ingestResumeSpool(sessionManager, stateWriter);');
    expect(asAtTheStart).toContain('finishRecoveredPane(sessionManager, sessionId);');
    expect(promote.indexOf('waitedForDrive.delete(sessionId);')).toBeGreaterThan(promote.indexOf('waitedForDrive.has(sessionId)'));
  });

  it('that runs unseen does not hold up the end of the recovery', () => {
    const unseen = between('const promotions: Array<Promise<unknown>> = [];', 'startupRecovery.track(promotions);');
    // What is counted is over after one question. The long wait runs beside it.
    expect(unseen).toMatch(/promotions\.push\(paneDriveTrouble\(session\)\.then\(\(trouble\) => \{\s+if \(!trouble\) return start\(\);/);
    expect(unseen).toMatch(/void paneDriveTrouble\(session, kept\)\.then\(start\)\.catch\(failed\);\s+return undefined;/);
    // Nobody opens it, which would renew it: it is retained as a start that has failed. Unless it was closed meanwhile.
    expect(unseen).toMatch(/const record = kept\(\) \? sessionManager\.getPendingRecovery\(session\.id\) : undefined;\s+if \(!record\) return undefined;\s+(?:\/\/ [^\n]+\s+)?sessionManager\.keepPendingRecovery\(record, new PaneWaitsForDrive\(record\.cwd, trouble\)\.message\);\s+stateWriter\.saveDebounced\(buildState\(sessionManager\)\);/);
  });

  it('is started again by its supervision only while that is wanted', () => {
    const restart = between('async function restartSupervisedSession(', 'sessionManager.removeTombstone(id);');
    expect(restart).toContain("const wanted = (): boolean => !shuttingDown && isCurrent() && sessionManager.getSession(id) === managed && meta.state === 'dead';");
    expect(restart).toMatch(/await paneDriveTrouble\(meta, wanted\);\s+if \(!wanted\(\)\) throw/);
    expect(src).toContain('restartSession: (id, isCurrent) => restartSupervisedSession(id, sessionManager, stateWriter, processMonitor, isCurrent),');
  });

  it('is checked by the start itself, right before it, when a phone or browser asked for it', () => {
    const create = between('const createWebPane:', 'sessionLifecycle = {');
    const last = create.slice(create.indexOf('const beforeSpawn = async'));
    expect(last).toMatch(/if \(authorized && !await authorized\(\)\) throw new SessionAuthorizationExpiredError\(\);/);
    expect(last).toMatch(/remoteDurable: true,\s+beforeSpawn,/);
    expect(between('const createSessionRpc = async (', "pipeServer.onRpc('daemon.createSession'")).toContain('...(local?.beforeSpawn ? { beforeSpawn: local.beforeSpawn } : {}),');
  });
});
