// Whether a process ignores SIGHUP: `nohup`, `trap '' HUP`, or a program that
// set SIG_IGN itself. A pane close leaves such a process running, as a
// terminal does: the hangup it is closed with does not reach it.
//
// macOS: sysctl(CTL_KERN, KERN_PROC, KERN_PROC_PID) through koffi, from struct
// kinfo_proc's extern_proc (p_pid at byte 40, p_sigignore at 232). The pid read
// back must match, or the reading is not of that process. Linux: the SigIgn
// mask in /proc/<pid>/status. Bit 0 is SIGHUP on both. Elsewhere, or when the
// reading fails: null.

import fs from 'node:fs';

const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_PID = 1;
/** sizeof(struct kinfo_proc) is 648 on 64-bit macOS; read into a larger buffer. */
const KINFO_PROC_BUFFER = 1024;
const P_PID = 40;
const P_SIGIGNORE = 232;
const SIGHUP_BIT = 1;

type Sysctl = (name: number[], namelen: number, oldp: Buffer, oldlenp: number[], newp: null, newlen: number) => number;

let sysctl: Sysctl | null | undefined;

function loadSysctl(): Sysctl | null {
  if (sysctl !== undefined) return sysctl;
  try {
    // Runtime require, external to every bundle (its binary sits beside the package).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as { load(name: string): { func(name: string, result: string, args: string[]): unknown } };
    sysctl = koffi.load('libSystem.B.dylib').func('sysctl', 'int', ['int *', 'uint', 'void *', 'size_t *', 'void *', 'size_t']) as Sysctl;
  } catch {
    sysctl = null;
  }
  return sysctl;
}

function darwinIgnoresHup(pid: number): boolean | null {
  const read = loadSysctl();
  if (!read) return null;
  const buffer = Buffer.alloc(KINFO_PROC_BUFFER);
  try {
    if (read([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid], 4, buffer, [buffer.length], null, 0) !== 0) return null;
  } catch {
    return null;
  }
  // A pid with no process reads back as zeroes.
  if (buffer.readInt32LE(P_PID) !== pid) return null;
  return (buffer.readUInt32LE(P_SIGIGNORE) & SIGHUP_BIT) !== 0;
}

/** Linux, exported for tests: the SigIgn line of a /proc/<pid>/status text. */
export function sigIgnHasHup(status: string): boolean | null {
  const m = /^SigIgn:\s*([0-9a-fA-F]+)\s*$/m.exec(status);
  if (!m) return null;
  return (parseInt(m[1].slice(-1), 16) & SIGHUP_BIT) !== 0;
}

export function ignoresHup(pid: number): boolean | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'darwin') return darwinIgnoresHup(pid);
  if (process.platform === 'linux') {
    try {
      return sigIgnHasHup(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}
