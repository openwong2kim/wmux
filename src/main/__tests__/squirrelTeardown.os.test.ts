import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Only terminateStagedDaemons reaches child_process here: the win32 runs below
// answer PowerShell, taskkill and our own CLI from this table.
type ExecOptions = { timeout?: number; env?: NodeJS.ProcessEnv };
const { exec } = vi.hoisted(() => ({
  exec: {
    powershell: (): string => '',
    taskkill: ((): void => undefined) as (pid: string) => void,
    wmux: ((): void => undefined) as (args: string[], options: ExecOptions) => void,
  },
}));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFileSync = (file: string, args: string[], options: ExecOptions) => {
    if (String(file).includes('powershell')) return exec.powershell();
    if (String(file).includes('taskkill')) return exec.taskkill(args[1] ?? '');
    if (String(file).endsWith('wmux.exe')) return exec.wmux(args, options);
    throw new Error(`unexpected exec ${file}`);
  };
  return { ...actual, default: { ...actual, execFileSync }, execFileSync };
});

import {
  classifyWmuxProcess,
  selectAppInstancePids,
  selectStagedDaemonPids,
  selectAppTreeKillPids,
  forceKillArgs,
  hookTimeLeftMs,
  parseCimProcessJson,
  terminateRunningAppInstances,
  terminateStagedDaemons,
  type WmuxProcessRow,
} from '../squirrelTeardown';

// Pure classification/parsing for the #502 installer-time takeover: which
// same-image processes the Squirrel hook may kill. The kill boundary is the
// whole fix — killing the daemon would destroy the user's live sessions
// (persistence promise), killing a concurrent hook would wedge the install,
// and NOT killing the running app instance is the original crash.

const OWN_PID = 4000;
const EXE = 'C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\wmux.exe';

const row = (pid: number, commandLine: string): WmuxProcessRow => ({ pid, commandLine });

describe('classifyWmuxProcess', () => {
  it('classifies the hook process itself as self (even with a --squirrel arg)', () => {
    expect(classifyWmuxProcess(row(OWN_PID, `"${EXE}" --squirrel-updated 3.28.0`), OWN_PID)).toBe('self');
  });

  it('classifies a plain GUI launch as app — the kill target', () => {
    expect(classifyWmuxProcess(row(1234, `"${EXE}"`), OWN_PID)).toBe('app');
  });

  it('classifies Chromium helper children as helper (killed as descendants of their app)', () => {
    expect(
      classifyWmuxProcess(row(1300, `"${EXE}" --type=renderer --user-data-dir="C:\\Users\\me\\AppData\\Roaming\\wmux"`), OWN_PID),
    ).toBe('helper');
    expect(classifyWmuxProcess(row(1301, `"${EXE}" --type=gpu-process`), OWN_PID)).toBe('helper');
  });

  it.each([
    'C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\resources\\daemon-bundle\\index.js',
    'C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\resources\\daemon\\daemon\\index.js',
    'C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\resources\\daemon\\index.js',
    'C:/dev/wmux/dist/daemon-bundle/index.js',
  ])('classifies the daemon (script %s) as daemon — never killed', (script) => {
    expect(classifyWmuxProcess(row(2000, `"${EXE}" "${script}"`), OWN_PID)).toBe('daemon');
  });

  it('classifies concurrent Squirrel processes as squirrel-hook — never killed', () => {
    // The old exe handling --squirrel-obsolete mid-update…
    expect(classifyWmuxProcess(row(3000, `"${EXE}" --squirrel-obsolete 3.27.0`), OWN_PID)).toBe('squirrel-hook');
    // …and the fresh post-install launch of the NEW version.
    expect(classifyWmuxProcess(row(3001, `"${EXE}" --squirrel-firstrun`), OWN_PID)).toBe('squirrel-hook');
  });

  it('treats an unreadable (empty) command line as app — old instance must not survive', () => {
    expect(classifyWmuxProcess(row(1500, ''), OWN_PID)).toBe('app');
  });
});

describe('selectAppInstancePids', () => {
  it('returns only GUI app instances from a realistic mixed process table', () => {
    const rows: WmuxProcessRow[] = [
      row(OWN_PID, `"${EXE}" --squirrel-updated 3.28.0`), // this hook process
      row(1234, `"${EXE}"`), // the running old app — kill
      row(1300, `"${EXE}" --type=renderer`), // its helper
      row(1301, `"${EXE}" --type=gpu-process`), // its helper
      row(2000, `"${EXE}" "C:\\...\\resources\\daemon-bundle\\index.js"`), // daemon
      row(3000, `"${EXE}" --squirrel-obsolete 3.27.0`), // old exe's obsolete hook
    ];
    expect(selectAppInstancePids(rows, OWN_PID)).toEqual([1234]);
  });

  it('returns [] when nothing is running besides ourselves (fresh install)', () => {
    expect(selectAppInstancePids([row(OWN_PID, `"${EXE}" --squirrel-install 3.28.0`)], OWN_PID)).toEqual([]);
  });
});

describe('parseCimProcessJson', () => {
  it('parses ConvertTo-Json single-object output (one match)', () => {
    const out = JSON.stringify({ ProcessId: 1234, CommandLine: '"C:\\wmux\\wmux.exe"' });
    expect(parseCimProcessJson(out)).toEqual([{ pid: 1234, commandLine: '"C:\\wmux\\wmux.exe"' }]);
  });

  it('parses ConvertTo-Json array output (several matches)', () => {
    const out = '[{"ProcessId":1,"CommandLine":"a"},{"ProcessId":2,"CommandLine":"b"}]';
    expect(parseCimProcessJson(out)).toEqual([
      { pid: 1, commandLine: 'a' },
      { pid: 2, commandLine: 'b' },
    ]);
  });

  it('maps a null CommandLine (access denied / exited mid-query) to empty string', () => {
    expect(parseCimProcessJson('{"ProcessId":9,"CommandLine":null}')).toEqual([{ pid: 9, commandLine: '' }]);
  });

  it('returns [] for empty output (no matching process)', () => {
    expect(parseCimProcessJson('')).toEqual([]);
    expect(parseCimProcessJson('   \r\n')).toEqual([]);
  });

  it('returns [] on malformed JSON instead of throwing into the installer hook', () => {
    expect(parseCimProcessJson('INFO: not json')).toEqual([]);
  });

  it('carries ParentProcessId and Name when the query selected them', () => {
    const out = '[{"ProcessId":5,"ParentProcessId":4,"Name":"wmux.exe","CommandLine":"a"},{"ProcessId":6,"ParentProcessId":null,"Name":null,"CommandLine":"b"}]';
    expect(parseCimProcessJson(out)).toEqual([
      { pid: 5, parentPid: 4, name: 'wmux.exe', commandLine: 'a' },
      { pid: 6, parentPid: 0, name: '', commandLine: 'b' },
    ]);
  });

  it('drops rows without a valid positive integer ProcessId', () => {
    expect(parseCimProcessJson('[{"ProcessId":0,"CommandLine":"x"},{"CommandLine":"y"},{"ProcessId":"12","CommandLine":"z"}]')).toEqual([]);
  });
});

describe('selectAppTreeKillPids (#3007: the app kill must not reach the daemon)', () => {
  const STAGED = 'C:\\Users\\me\\.wmux\\daemon-runtime\\4.13.0-1730000000000';
  const ROOT_DAEMON = 'C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\resources\\daemon-bundle\\index.js';
  const proc = (pid: number, parentPid: number, name: string, commandLine: string): WmuxProcessRow => ({
    pid, parentPid, name, commandLine,
  });
  // The table the issue observed on Windows 11: the daemon's parent pid is the app.
  const table: WmuxProcessRow[] = [
    proc(100, 4, 'explorer.exe', 'C:\\Windows\\explorer.exe'),
    proc(1234, 100, 'wmux.exe', `"${EXE}"`), // the running app
    proc(1300, 1234, 'wmux.exe', `"${EXE}" --type=renderer`),
    proc(1301, 1234, 'wmux.exe', `"${EXE}" --type=gpu-process`),
    proc(1302, 1234, 'wmux.exe', `"${EXE}" --type=utility --utility-sub-type=network.mojom.NetworkService`),
    proc(1303, 1300, 'wmux.exe', `"${EXE}" --type=renderer`), // a grandchild
    proc(1400, 1234, 'powershell.exe', 'powershell.exe -NoLogo'), // a shell the app spawned itself
    proc(2000, 1234, 'wmux.exe', `"${STAGED}\\wmux.exe" "${STAGED}\\resources\\daemon-bundle\\index.js"`),
    proc(2100, 2000, 'powershell.exe', 'powershell.exe -NoLogo'), // a daemon session's shell
    proc(2200, 2100, 'claude.exe', 'claude'), // an agent in that session
    proc(2001, 1234, 'wmux.exe', `"${EXE}" "${ROOT_DAEMON}"`), // a daemon from the install root
    proc(9000, 7777, 'notepad.exe', 'notepad.exe'), // a stranger whose parent is gone
    proc(OWN_PID, 3333, 'wmux.exe', `"${EXE}" --squirrel-updated 3.28.0`),
  ];

  it('kills the app and its non-daemon descendants', () => {
    const { appPids, descendantPids } = selectAppTreeKillPids(table, OWN_PID, 'wmux.exe');
    expect(appPids).toEqual([1234]);
    expect([...descendantPids].sort((a, b) => a - b)).toEqual([1300, 1301, 1302, 1303, 1400]);
  });

  it('spares every daemon and everything under it', () => {
    const { appPids, descendantPids } = selectAppTreeKillPids(table, OWN_PID, 'wmux.exe');
    const all = [...appPids, ...descendantPids];
    for (const spared of [2000, 2001, 2100, 2200, 9000, OWN_PID, 100]) expect(all).not.toContain(spared);
  });

  it("never roots at the daemon's own Node children, only at a GUI with helpers (#3018)", () => {
    // Our exe run as Node under a daemon has a plain command line, which
    // classifies as 'app': the shareReader, and node-pty's console agent fork
    // (it inherits the daemon's V8 flag and has no .js extension).
    const shareReader = `"${STAGED}\\wmux.exe" -e "'use strict'; const fs = require('fs');"`;
    const consoleAgent = `"${STAGED}\\wmux.exe" --max-semi-space-size=8 ${STAGED}\\resources\\node-pty\\lib\\conpty_console_list_agent 2100`;
    const rows = [
      ...table,
      proc(2300, 2000, 'wmux.exe', shareReader),
      proc(2400, 2300, 'cmd.exe', 'cmd.exe'), // a child of that reader
      // Another program's --type= under the reader is not a Chromium helper of ours.
      proc(2401, 2300, 'tool.exe', 'tool.exe --type=renderer'),
      proc(2301, 2001, 'wmux.exe', consoleAgent),
      proc(2302, 2000, 'wmux.exe', ''), // an unreadable command line under the daemon
      // A GUI started from a daemon session's shell is an app: it has helpers.
      proc(2500, 2100, 'wmux.exe', `"${EXE}"`),
      proc(2501, 2500, 'wmux.exe', `"${EXE}" --type=renderer`),
      // Outside a daemon nothing changes: our exe run as Node is a root,
      // under the app or with no app above it.
      proc(1500, 1234, 'wmux.exe', `"${EXE}" "C:\\x\\resources\\mcp-broker\\index.js"`),
      proc(1600, 8888, 'wmux.exe', `"${EXE}" "C:\\x\\resources\\mcp\\index.js"`),
    ];
    const { appPids, descendantPids } = selectAppTreeKillPids(rows, OWN_PID, 'wmux.exe');
    expect([...appPids].sort((a, b) => a - b)).toEqual([1234, 1500, 1600, 2500]);
    expect([...descendantPids].sort((a, b) => a - b)).toEqual([1300, 1301, 1302, 1303, 1400, 2501]);
  });

  it('keeps a pid cycle in the daemon subtree from looping', () => {
    const rows = [
      proc(2000, 2300, 'wmux.exe', `"${EXE}" "${ROOT_DAEMON}"`),
      proc(2300, 2000, 'wmux.exe', `"${EXE}" -e "1"`),
    ];
    expect(selectAppTreeKillPids(rows, OWN_PID, 'wmux.exe')).toEqual({ appPids: [], descendantPids: [] });
  });

  it('matches the image name regardless of case and never roots at another image', () => {
    const rows = [proc(1, 0, 'WMUX.EXE', `"${EXE}"`), proc(2, 0, 'other.exe', 'other.exe')];
    expect(selectAppTreeKillPids(rows, OWN_PID, 'wmux.exe').appPids).toEqual([1]);
  });

  it('spares the hook process and a concurrent hook even when they sit under the app', () => {
    const rows = [
      proc(1234, 100, 'wmux.exe', `"${EXE}"`),
      proc(OWN_PID, 1234, 'wmux.exe', `"${EXE}" --squirrel-install 3.28.0`),
      proc(4100, OWN_PID, 'cmd.exe', 'cmd.exe'),
      proc(3000, 1234, 'wmux.exe', `"${EXE}" --squirrel-obsolete 3.27.0`),
    ];
    expect(selectAppTreeKillPids(rows, OWN_PID, 'wmux.exe').descendantPids).toEqual([]);
  });

  it('terminates on a parent-pid cycle left by pid reuse', () => {
    const rows = [
      proc(1234, 1500, 'wmux.exe', `"${EXE}"`),
      proc(1500, 1234, 'cmd.exe', 'cmd.exe'),
    ];
    expect(selectAppTreeKillPids(rows, OWN_PID, 'wmux.exe')).toEqual({ appPids: [1234], descendantPids: [1500] });
  });

  it('kills each pid without /T, so taskkill cannot follow the tree to the daemon', () => {
    expect(forceKillArgs(1234)).toEqual(['/PID', '1234', '/F']);
    expect(forceKillArgs(1234)).not.toContain('/T');
  });
});

describe('terminateRunningAppInstances', () => {
  it('is a no-op off win32 (never enumerates or kills)', () => {
    // On the POSIX CI/dev hosts this suite runs on, the function must return
    // [] without touching PowerShell/taskkill. The win32 behavior is covered
    // by the pure classification tests above plus the index.ts wiring lock.
    if (process.platform !== 'win32') {
      expect(terminateRunningAppInstances()).toEqual([]);
    }
  });
});

describe('hookTimeLeftMs (uninstall)', () => {
  // The uptime at which a real uninstall hook reached its PATH edit: 8000 minus
  // it is 6929.1136, and Node refused to start the edit with that timeout.
  const UPTIME_S = 1.0708864;

  it('gives a timeout that Node starts a child process with', async () => {
    const { execFileSync } = await vi.importActual<typeof import('child_process')>('child_process');
    const run = (timeout: number) => () => execFileSync(process.execPath, ['--version'], { timeout });
    expect(run(8_000 - UPTIME_S * 1000)).toThrow(expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }));
    expect(hookTimeLeftMs(8_000, UPTIME_S)).toBe(6_929);
    expect(run(hookTimeLeftMs(8_000, UPTIME_S))).not.toThrow();
  });

  it('is negative once the budget is spent', () => {
    expect(hookTimeLeftMs(8_000, 8.0004)).toBe(-1);
  });
});

describe('selectStagedDaemonPids (uninstall)', () => {
  const STAGE = 'C:\\Users\\me\\.wmux\\daemon-runtime';
  const staged = `${STAGE}\\4.13.0-1730000000000`;

  it('selects only daemons running from a staged copy', () => {
    const rows = [
      row(11, `"${staged}\\wmux.exe" "${staged}\\resources\\daemon-bundle\\index.js"`),
      row(12, `"${EXE}" "C:\\Users\\me\\AppData\\Local\\wmux\\app-3.27.0\\resources\\daemon-bundle\\index.js"`),
      row(13, `"${staged}\\wmux.exe" --type=gpu-process`),
      row(14, `"${EXE}"`),
    ];
    expect(selectStagedDaemonPids(rows, OWN_PID, STAGE)).toEqual([11]);
  });

  it('matches regardless of case, slash direction and a trailing separator', () => {
    const rows = [row(21, `${staged.toLowerCase().replace(/\\/g, '/')}/wmux.exe ${staged.replace(/\\/g, '/')}/resources/daemon-bundle/index.js`)];
    expect(selectStagedDaemonPids(rows, OWN_PID, `${STAGE}\\`)).toEqual([21]);
  });

  it('does not take a sibling folder that only shares the prefix', () => {
    const rows = [row(31, `"${STAGE}-old\\x\\wmux.exe" "${STAGE}-old\\x\\resources\\daemon-bundle\\index.js"`)];
    expect(selectStagedDaemonPids(rows, OWN_PID, STAGE)).toEqual([]);
  });
});

describe('terminateStagedDaemons (uninstall, win32)', () => {
  const STAGE = 'C:\\Users\\me\\.wmux\\daemon-runtime';
  const staged = `${STAGE}\\4.13.0-1730000000000`;
  const realPlatform = process.platform;
  const realExecPath = process.execPath;
  const killed: string[] = [];
  const asked: string[][] = [];
  /** The daemons that still run; asking ends them all unless a test says otherwise. */
  let running = new Set<number>();
  let clock = 0;
  const exit = {
    liveness: (pid: number) => (running.has(pid) ? 'alive' as const : 'dead' as const),
    sleep: (ms: number) => { clock += ms; },
    now: () => clock,
  };
  const daemons = (...pids: number[]) => () => JSON.stringify(pids.map((ProcessId) => (
    { ProcessId, CommandLine: `"${staged}\\wmux.exe" "${staged}\\resources\\daemon-bundle\\index.js"` })));

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    // posix path.basename on this host: forward slashes.
    Object.defineProperty(process, 'execPath', { value: EXE.replace(/\\/g, '/'), configurable: true, writable: true });
    exec.powershell = () => '';
    exec.taskkill = (pid) => { killed.push(pid); };
    exec.wmux = (args) => { asked.push(args); running.clear(); };
    killed.length = 0;
    asked.length = 0;
    running = new Set([11, 12]);
    clock = 0;
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true, writable: true });
  });

  it('returns [] only when the listing worked and found no staged daemon, and asks nothing then', () => {
    expect(terminateStagedDaemons(STAGE, exit)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('returns null, not [], when the processes cannot be listed', () => {
    exec.powershell = () => { throw new Error('Get-CimInstance failed'); };
    expect(terminateStagedDaemons(STAGE, exit)).toBeNull();
    exec.powershell = () => 'Get-CimInstance : Invalid class';
    expect(terminateStagedDaemons(STAGE, exit)).toBeNull();
  });

  // taskkill /T ends an editor that was started from a pane; the daemon's own
  // shutdown leaves it open.
  it('kills nothing when the daemon ends after `wmux daemon stop`', () => {
    exec.powershell = daemons(11);
    let options: ExecOptions = {};
    exec.wmux = (args, o) => { asked.push(args); options = o; running.delete(11); };
    expect(terminateStagedDaemons(STAGE, exit)).toEqual([11]);
    expect(asked.map((args) => args.join(' ').replace(/\\/g, '/')))
      .toEqual(['C:/Users/me/AppData/Local/wmux/app-3.27.0/resources/cli-bundle/index.js daemon stop']);
    expect(options.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(killed).toEqual([]);
  });

  it('kills a daemon that does not answer, without waiting for it', () => {
    exec.powershell = daemons(11);
    exec.wmux = () => { throw new Error('ETIMEDOUT'); };
    expect(terminateStagedDaemons(STAGE, exit)).toEqual([11]);
    expect(killed).toEqual(['11']);
    expect(clock).toBe(0);
  });

  it('kills one that still runs a moment after the answer, and only that one', () => {
    exec.powershell = daemons(11, 12);
    exec.wmux = () => { running.delete(11); };
    expect(terminateStagedDaemons(STAGE, exit)).toEqual([11, 12]);
    expect(killed).toEqual(['12']);
    expect(clock).toBeGreaterThan(1_000);
    expect(clock).toBeLessThan(2_000);
  });

  it('goes straight to the kill when the hook has no time left for an answer', () => {
    exec.powershell = daemons(11);
    expect(terminateStagedDaemons(STAGE, exit, () => 1_000)).toEqual([11]);
    expect(asked).toEqual([]);
    expect(killed).toEqual(['11']);
  });

  it('asks for the time each step may take when it starts it', () => {
    exec.powershell = daemons(11);
    const left = [5_000, 4_000, 900];
    let timeout: number | undefined;
    exec.wmux = (_args, o) => { timeout = o.timeout; running.clear(); };
    terminateStagedDaemons(STAGE, exit, () => left.shift() ?? 0);
    expect(timeout).toBe(3_000);
    expect(left).toEqual([]);
  });

  it('returns a found daemon even when its kill failed, so the caller waits on it', () => {
    exec.powershell = daemons(11, 12);
    exec.wmux = () => { throw new Error('ETIMEDOUT'); };
    exec.taskkill = (pid) => { if (pid === '11') throw new Error('Access is denied.'); };
    expect(terminateStagedDaemons(STAGE, exit)).toEqual([11, 12]);
  });
});
