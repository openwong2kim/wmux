// Pieces for Windows tests that end the daemon abruptly (#3776): a GUI-subsystem
// program of our own, a fake daemon with a real ConPTY in a kill-on-close job
// (fakePaneDaemon.cjs), and the process facts the tests check. Windows only.
//
// The GUI program is built here, not taken from the system: notepad.exe on
// Windows 11 is a packaged app whose window can live in a process outside the
// job that started it.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { waitFor } from './waitFor';

/** How long every process a rig starts lives at most, so a leaked one on CI ends by itself. */
export const RIG_SELF_EXIT_MS = 120_000;

function powershell(script: string): string {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
}

/**
 * Compile a GUI-subsystem exe (PE Subsystem 2) into dir. It shows no window and
 * exits after the milliseconds given as its first argument.
 */
export function buildGuiStub(dir: string): string {
  const exe = path.join(dir, 'wmux-gui-stub.exe');
  const source = 'public static class GuiStub { public static void Main(string[] a) { System.Threading.Thread.Sleep(int.Parse(a[0])); } }';
  // A PowerShell single-quoted string doubles its own quotes.
  const quoted = exe.replace(/'/g, "''");
  powershell(`Add-Type -OutputType WindowsApplication -OutputAssembly '${quoted}' -TypeDefinition '${source}'`);
  return exe;
}

/** The PE Subsystem field of an image: 2 is GUI, 3 is console. */
export function peSubsystem(exe: string): number {
  const head = fs.readFileSync(exe).subarray(0, 4096);
  const pe = head.readUInt32LE(0x3c);
  // Signature (4) + COFF header (20) + Subsystem's offset in the optional header (68).
  return head.readUInt16LE(pe + 4 + 20 + 68);
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The parent pid and image name of pid, or null once it is gone. */
export function parentOf(pid: number): { ppid: number; name: string } | null {
  const out = powershell(
    `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | ForEach-Object { "$($_.ParentProcessId) $($_.Name)" }`,
  ).trim();
  const m = /^(\d+) (.+)$/.exec(out);
  return m ? { ppid: Number(m[1]), name: m[2] } : null;
}

/** The processes whose parent is pid, by image name. */
export function childrenOf(pid: number): Array<{ pid: number; name: string }> {
  const out = powershell(
    `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`,
  );
  return out.split(/\r?\n/).map((line) => /^(\d+) (.+)$/.exec(line.trim())).filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), name: m[2] }));
}

/**
 * Source of `startAway(commandLine)` for a pane's Node program: CreateProcessW
 * with CREATE_BREAKAWAY_FROM_JOB, which Node's own spawn cannot ask for.
 * Answers the pid, or minus the error code when the start is refused.
 */
export function startAwaySource(): string {
  return [
    `const koffi = require(${JSON.stringify(createRequire(path.resolve('package.json')).resolve('koffi'))});`,
    "const k32 = koffi.load('kernel32.dll');",
    "const CreateProcessW = k32.func('CreateProcessW', 'int', ['void *', 'void *', 'void *', 'void *', 'int', 'uint32', 'void *', 'void *', 'void *', 'void *']);",
    "const GetLastError = k32.func('GetLastError', 'uint32', []);",
    'function startAway(commandLine) {',
    "  const line = Buffer.from(commandLine + '\\0', 'utf16le');",
    '  const startup = Buffer.alloc(104); startup.writeUInt32LE(104, 0);',
    '  const info = Buffer.alloc(24);',
    // CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS
    '  const ok = CreateProcessW(null, line, null, null, 0, 0x01000008, null, null, startup, info);',
    '  return ok ? info.readUInt32LE(16) : -GetLastError();',
    '}',
  ].join('\n');
}

export interface FakeDaemon {
  daemon: number;
  shell: number;
  /** Whether the pane shell is in the fake daemon's job; null when unreadable. */
  shellInDaemonJob: boolean | null;
  /** "joined", or the error code that kept the fake daemon out of its job. */
  job: string | number;
  /** The pane's console host: read right after the spawn, and after up to 2 s. */
  hostAtSpawn: number | null;
  host: number | null;
  /** The pane reaper it started, if given one; membership null when unreadable. */
  reaper: { pid: number; brokeAway: boolean; inDaemonJob: boolean | null; inAnyJob: boolean | null } | null;
  /** A clean exit's disarm: the fake daemon's job limit, then disarmPaneJobs(). */
  disarm(): Promise<void>;
  /**
   * A fakePaneDaemon.cjs command (keep, stall, reaper); its answer.
   * keep: the keep setting on. stall: suspend the reaper and flood its input,
   * answering the ms the sends took. reaper: the running reaper's pid, 0
   * when none runs; it never starts one.
   */
  command(name: 'keep' | 'stall' | 'reaper'): Promise<string>;
  /** TerminateProcess on the fake daemon: a crash, or a force-stop. */
  crash(): void;
}

/**
 * Start fakePaneDaemon.cjs with one pane running command, and the pane reaper
 * at reaperExe if given. noBreakaway: its job refuses breakaway. Detached, so it is not in node's own kill-on-close
 * job, which would end it with the test runner and nest its job under that one.
 */
export async function startFakeDaemon(
  command: string,
  args: string[],
  record: (pid: number) => void,
  opts: { reaperExe?: string; noBreakaway?: boolean } = {},
): Promise<FakeDaemon> {
  const script = path.join(__dirname, 'fakePaneDaemon.cjs');
  const child = spawn(process.execPath, [script, String(RIG_SELF_EXIT_MS), opts.reaperExe ?? '-', command, ...args], {
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env: { ...process.env, FAKE_DAEMON_NO_BREAKAWAY: opts.noBreakaway ? '1' : '0' },
  });
  if (child.pid) record(child.pid);
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => { out += text; });
  await waitFor(() => out.includes('\n'), 15_000, 'the fake daemon reports its pane');
  const line = JSON.parse(out.slice(0, out.indexOf('\n'))) as Omit<FakeDaemon, 'disarm' | 'command' | 'crash'>;
  record(line.shell);
  if (line.host) record(line.host);
  if (line.reaper) record(line.reaper.pid);
  let answered = out.indexOf('\n') + 1;
  const ask = async (name: string): Promise<string> => {
    child.stdin.write(`${name}\n`);
    let answer = '';
    await waitFor(() => {
      const at = out.indexOf(`${name} `, answered);
      const end = at < 0 ? -1 : out.indexOf('\n', at);
      if (end < 0) return false;
      answer = out.slice(at + name.length + 1, end);
      answered = end + 1;
      return true;
    }, 15_000, `the fake daemon answers ${name}`);
    return answer;
  };
  return {
    ...line,
    disarm: async () => { await ask('disarm'); },
    command: ask,
    crash: () => child.kill(),
  };
}
