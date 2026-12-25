import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ shell: { trashItem: vi.fn(async () => undefined) } }));
import { shell } from 'electron';
import { recycleBinTakes, trashItem, type WindowsTrashDeps } from '../systemTrash';

const MB = 1024 * 1024;
const GUID = '{223a4f3b-0000-0000-0000-010000000000}';
const BIN = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket';
/** reg.exe's answer, as a Windows Server 2025 gives it. */
const reg = (max: number | null, more = ''): string => ['', BIN, '    LastEnum    REG_MULTI_SZ    0,{x}', ...(more ? [more] : []), '', `${BIN}\\Volume`, '',
  `${BIN}\\Volume\\{0f7e963e-b7d6-4a88-a298-773c32df7334}`, '    MaxCapacity    REG_DWORD    0x33ff', '',
  ...(max === null ? [] : [`${BIN}\\Volume\\${GUID}`, `    MaxCapacity    REG_DWORD    0x${max.toString(16)}`, '    NukeOnDelete    REG_DWORD    0x0', ''])].join('\r\n');
let bin: string;
let policy: string;
let file: { dev: bigint; size: bigint; isFile(): boolean };
let volumeMb: number;
const deps: WindowsTrashDeps = {
  run: async (exe, args) => {
    if (exe === 'mountvol.exe') return `    \\\\?\\Volume${GUID}\\\r\n`;
    if (args[1].endsWith('BitBucket')) return bin;
    if (args[1].startsWith('HKCU') && policy) return policy;
    throw Object.assign(new Error('no key'), { code: 1 });
  },
  lstat: async (p) => (p === 'V:\\' ? { dev: 7n, size: 0n, isFile: () => false } : file),
  volumeBytes: async () => volumeMb * MB,
};
const takes = (bytes: number, p = 'V:\\d\\a.iso') => { file = { ...file, size: BigInt(bytes) }; return recycleBinTakes(p, undefined, deps); };
beforeEach(() => {
  bin = reg(5);
  policy = '';
  volumeMb = 198;
  file = { dev: 7n, size: 0n, isFile: () => true };
});

it('a file fits up to the room of its volume\'s bin, and not one byte more', async () => {
  expect([await takes(5 * MB), await takes(5 * MB + 1)]).toEqual(['yes', 'too-large']);
});

it('a bin that was never used has the room Windows will give it, as far as that was measured', async () => {
  bin = reg(null);
  for (const [size, mb] of [[198, 19], [2997, 299], [153_484, 9_722], [225_263, 13_311], [8_000_000, 13_311]]) {
    volumeMb = size;
    expect([await takes(mb * MB), await takes((mb + 1) * MB)], String(size)).toEqual(['yes', 'too-large']);
  }
});

it('one setting for all drives, and a policy, count too', async () => {
  bin = reg(5000, '    UseGlobalSettings    REG_DWORD    0x1\r\n    MaxCapacity    REG_DWORD    0x2');
  expect([await takes(2 * MB), await takes(3 * MB)]).toEqual(['yes', 'too-large']);
  bin = reg(5000);
  policy = '\r\nHKEY_CURRENT_USER\\Policies\\Explorer\r\n    RecycleBinSize    REG_DWORD    0x1\r\n';
  volumeMb = 1000;
  expect([await takes(10 * MB), await takes(11 * MB)]).toEqual(['yes', 'too-large']);
});

it('says that it cannot tell: a network path, another volume in a folder, no answer, a policy that was not read', async () => {
  expect(await takes(2 * MB, '\\\\server\\share\\a.txt')).toBe('unknown');
  file = { ...file, dev: 8n };
  expect(await takes(2 * MB)).toBe('unknown');
  file = { ...file, dev: 7n };
  const failing = (what: string, code: unknown): WindowsTrashDeps => ({ ...deps, run: async (exe, args) => { if (`${exe} ${args.join(' ')}`.includes(what)) throw Object.assign(new Error('no'), { code }); return deps.run(exe, args); } });
  for (const [what, code] of [['mountvol', 1], ['BitBucket', 1], ['HKLM', 5], ['HKLM', null]] as const) {
    expect(await recycleBinTakes('V:\\a', undefined, failing(what, code)), what).toBe('unknown');
    // What every bin has room for needs no answer.
    file = { ...file, size: BigInt(MB) };
    expect(await recycleBinTakes('V:\\a', undefined, failing(what, code)), what).toBe('yes');
    file = { ...file, size: BigInt(2 * MB) };
  }
  // Windows refuses a folder that is too large by itself.
  file = { ...file, isFile: () => false };
  expect(await takes(9999 * MB)).toBe('yes');
});

it('the caller\'s last check comes after the room was looked up, and the file is measured after it', async () => {
  file = { ...file, size: BigInt(2 * MB) };
  const seen: string[] = [];
  const watched = { ...deps, run: (exe: string, args: string[]) => { seen.push(exe); return deps.run(exe, args); } };
  expect(await recycleBinTakes('V:\\a', () => { seen.push('check'); file = { ...file, size: BigInt(6 * MB) }; }, watched)).toBe('too-large');
  expect(seen.at(-1)).toBe('check');
  await expect(recycleBinTakes('V:\\a', () => { throw new Error('stopped'); }, watched)).rejects.toThrow('stopped');
});

it('on Windows asks the system for nothing it might delete; elsewhere it asks as before', async () => {
  const was = process.platform;
  const on = (platform: string) => Object.defineProperty(process, 'platform', { value: platform });
  try {
    on('win32');
    await expect(trashItem('\\\\server\\share\\a.txt')).rejects.toMatchObject({ code: 'unknown' });
    expect(shell.trashItem).not.toHaveBeenCalled();
    on('darwin');
    await trashItem('/h/a.txt');
    expect(shell.trashItem).toHaveBeenCalledWith('/h/a.txt');
  } finally {
    on(was);
  }
});
