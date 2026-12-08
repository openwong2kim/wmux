// macOS sysctl values read in-process with sysctlbyname (through koffi, as
// processStartTime.ts reads kern.bootsessionuuid), in place of spawning
// `/usr/sbin/sysctl -n`. Each reader returns the exact text `sysctl -n` prints
// for that key, so the callers' parsers read both paths the same way; null
// off macOS or when the read fails, and the caller then spawns sysctl.

type SysctlByName = (name: string, oldp: Buffer, oldlenp: Buffer, newp: null, newlen: number) => number;

let sysctlByName: SysctlByName | null | undefined;

function loadSysctlByName(): SysctlByName | null {
  if (sysctlByName !== undefined) return sysctlByName;
  try {
    // Runtime require, external to every bundle (its binary sits beside the package).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi') as { load(name: string): { func(name: string, result: string, args: string[]): unknown } };
    sysctlByName = koffi.load('libSystem.B.dylib').func('sysctlbyname', 'int', ['str', 'void *', 'void *', 'void *', 'size_t']) as SysctlByName;
  } catch {
    sysctlByName = null;
  }
  return sysctlByName;
}

/** The value of `name`, exactly `size` bytes, or null. */
function readSysctl(name: string, size: number): Buffer | null {
  if (process.platform !== 'darwin') return null;
  const read = loadSysctlByName();
  if (!read) return null;
  const out = Buffer.alloc(size);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(size));
  try {
    if (read(name, out, len, null, 0) !== 0) return null;
  } catch {
    return null;
  }
  return Number(len.readBigUInt64LE()) === size ? out : null;
}

/** `sysctl -n kern.memorystatus_vm_pressure_level`: the int, in decimal. */
export function darwinPressureLevelText(): string | null {
  const v = readSysctl('kern.memorystatus_vm_pressure_level', 4);
  return v === null ? null : `${v.readInt32LE(0)}\n`;
}

const MIB = 1n << 20n;

/** `bytes` in MiB as printf's `%.2f` prints it: the exact value, ties to even. */
export function mibText(bytes: bigint): string {
  const scaled = bytes * 100n;
  let q = scaled / MIB;
  const r = scaled % MIB;
  if (r * 2n > MIB || (r * 2n === MIB && q % 2n === 1n)) q += 1n;
  return `${q / 100n}.${String(q % 100n).padStart(2, '0')}`;
}

/** sysctl's line for a struct xsw_usage (total, avail, used: bytes). */
export function swapUsageText(total: bigint, avail: bigint, used: bigint, encrypted: boolean): string {
  return `total = ${mibText(total)}M  used = ${mibText(used)}M  free = ${mibText(avail)}M  ${encrypted ? '(encrypted)' : ''}\n`;
}

/**
 * `sysctl -n vm.swapusage`, from struct xsw_usage: xsu_total, xsu_avail,
 * xsu_used (u_int64_t), xsu_pagesize (u_int32_t), xsu_encrypted (boolean_t);
 * 32 bytes.
 */
export function darwinSwapUsageText(): string | null {
  const v = readSysctl('vm.swapusage', 32);
  if (v === null) return null;
  return swapUsageText(v.readBigUInt64LE(0), v.readBigUInt64LE(8), v.readBigUInt64LE(16), v.readInt32LE(28) !== 0);
}
