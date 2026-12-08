// One process's run state: stopped by a signal (`ps -o stat` `T`), a zombie
// (`Z`, exited and not yet reaped) or running. Read in process: on macOS
// `proc_pidinfo(PROC_PIDTBSDINFO).pbi_status` through koffi (the loader
// shared/processStartTime.ts uses), on Linux the state letter of
// /proc/<pid>/stat. null when it cannot be read (gone, another user's on
// macOS, another OS).

import fs from 'node:fs';

const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_SIZE = 136;
/** struct proc_bsdinfo: pbi_flags (u32), then pbi_status (u32). */
const PBI_STATUS = 4;
const SSTOP = 4;
const SZOMB = 5;

export type ProcessRunState = 'stopped' | 'zombie' | 'running';

type ProcPidInfo = (pid: number, flavor: number, arg: number, buffer: Buffer, size: number) => number;
let procPidInfo: ProcPidInfo | null | undefined;

function loadProcPidInfo(): ProcPidInfo | null {
  if (procPidInfo !== undefined) return procPidInfo;
  try {
    // Runtime require, external to every bundle (its binary sits beside the package).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as { load(name: string): { func(name: string, result: string, args: string[]): unknown } };
    procPidInfo = koffi.load('libSystem.B.dylib').func('proc_pidinfo', 'int', ['int', 'int', 'uint64_t', 'void *', 'int']) as ProcPidInfo;
  } catch {
    procPidInfo = null;
  }
  return procPidInfo;
}

/** The state letter of a /proc/<pid>/stat line (field 3, after the last ')'). */
export function statState(stat: string): string | null {
  const close = stat.lastIndexOf(')');
  const state = close < 0 ? undefined : stat.slice(close + 2, close + 3);
  return state && /[A-Za-z]/.test(state) ? state : null;
}

export function processState(pid: number): ProcessRunState | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const state = statState(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (state === null) return null;
      return state === 'T' || state === 't' ? 'stopped' : state === 'Z' || state === 'X' ? 'zombie' : 'running';
    } catch {
      return null;
    }
  }
  if (process.platform !== 'darwin') return null;
  const read = loadProcPidInfo();
  if (!read) return null;
  const info = Buffer.alloc(PROC_BSDINFO_SIZE);
  try {
    if (read(pid, PROC_PIDTBSDINFO, 0, info, PROC_BSDINFO_SIZE) !== PROC_BSDINFO_SIZE) return null;
  } catch {
    return null;
  }
  const status = info.readUInt32LE(PBI_STATUS);
  return status === SSTOP ? 'stopped' : status === SZOMB ? 'zombie' : 'running';
}
