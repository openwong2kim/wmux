// macOS physical footprint of one process: `proc_pid_rusage(RUSAGE_INFO_V2)`
// through koffi (the loader shared/processStartTime.ts uses), in process, no
// spawn: about a microsecond a call. It is what Activity Monitor's Memory
// column shows. Resident size leaves out compressed pages, which is where a
// growing tree's memory goes under pressure: measured 2–3× below footprint
// for live claude processes. Refused for another user's process: null.

/** struct rusage_info_v2: ri_uuid[16], then seven uint64 before ri_phys_footprint. */
const RUSAGE_INFO_V2 = 2;
const RUSAGE_INFO_V2_SIZE = 168;
const PHYS_FOOTPRINT = 72;

type ProcPidRusage = (pid: number, flavor: number, buffer: Buffer) => number;

let procPidRusage: ProcPidRusage | null | undefined;

function load(): ProcPidRusage | null {
  if (procPidRusage !== undefined) return procPidRusage;
  if (process.platform !== 'darwin') return (procPidRusage = null);
  try {
    // Runtime require, external to every bundle (its binary sits beside the package).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as { load(name: string): { func(name: string, result: string, args: string[]): unknown } };
    procPidRusage = koffi.load('libSystem.B.dylib').func('proc_pid_rusage', 'int', ['int', 'int', 'void *']) as ProcPidRusage;
  } catch {
    procPidRusage = null;
  }
  return procPidRusage;
}

/** Whether footprints can be read here (macOS with koffi). */
export function footprintAvailable(): boolean {
  return load() !== null;
}

/** One process's physical footprint in bytes, or null (not macOS, gone, another user's). */
export function processFootprint(pid: number): number | null {
  const read = load();
  if (!read || !Number.isInteger(pid) || pid <= 0) return null;
  const info = Buffer.alloc(RUSAGE_INFO_V2_SIZE);
  try {
    if (read(pid, RUSAGE_INFO_V2, info) !== 0) return null;
  } catch {
    return null;
  }
  return Number(info.readBigUInt64LE(PHYS_FOOTPRINT));
}
