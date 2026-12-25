// ─── The system's Trash, for every caller in main ──────────────────────────
//
// macOS and Linux put a file there or say no. Windows says that all went well
// when it deleted a file for good because its Recycle Bin has no room for it
// (shell.trashItem resolves), so the room is looked up first. Measured on
// Windows Server 2025 (NTFS, FAT32, exFAT):
//   - a file fits while its size is at most `MaxCapacity` MB of the volume's
//     bin; what is in the bin already does not count, older files make way;
//   - Windows writes that value when the bin is first used: 10% of the first
//     40 GB of the volume and 5% of the rest;
//   - a folder that is too large, a bin that is switched off, a network drive
//     and a SUBST drive are refused by the system itself.
// What cannot be told is refused too: nothing here ever deletes for good.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shell } from 'electron';

export class TrashRefused extends Error {
  constructor(readonly code: 'too-large' | 'unknown') {
    super(code === 'too-large' ? 'it is larger than the Recycle Bin takes, and Windows would delete it for good' : 'wmux cannot tell whether the Recycle Bin takes it');
  }
}

const MB = 1024 * 1024;
/** The largest default that was seen; of a larger volume only this is taken. */
const DEFAULT_MAX_MB = 13_311;
const BIN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket';
const POLICIES = ['HKCU', 'HKLM'].map((h) => `${h}\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer`);

export interface WindowsTrashDeps {
  /** A program of System32; rejects when it fails. */
  run: (exe: string, args: string[]) => Promise<string>;
  lstat: (p: string) => Promise<{ dev: bigint; size: bigint; isFile(): boolean }>;
  volumeBytes: (root: string) => Promise<number>;
}

const windowsDeps: WindowsTrashDeps = {
  run: (exe, args) => new Promise((resolve, reject) => {
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe), args, { timeout: 5_000, windowsHide: true, maxBuffer: 4 * MB }, (err, out) => (err ? reject(err) : resolve(out)));
  }),
  lstat: (p) => fs.promises.lstat(p, { bigint: true }),
  volumeBytes: async (root) => {
    const s = await fs.promises.statfs(root);
    return s.blocks * s.bsize;
  },
};

/** The numbers under each key of `reg query`'s answer; names in small letters. */
export function regNumbers(out: string): Map<string, Map<string, number>> {
  const keys = new Map<string, Map<string, number>>();
  let at: Map<string, number> | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (/^HK/i.test(line)) keys.set(line.trim().toLowerCase(), at = new Map());
    const v = /^\s+(\S+)\s+REG_DWORD\s+0x([0-9a-f]+)\s*$/i.exec(line);
    if (v) at?.set(v[1].toLowerCase(), parseInt(v[2], 16));
  }
  return keys;
}

/** Whether Windows' Recycle Bin takes `abs`, rather than deleting it. */
export async function recycleBinTakes(abs: string, deps: WindowsTrashDeps = windowsDeps): Promise<'yes' | 'too-large' | 'unknown'> {
  try {
    const { root } = path.win32.parse(abs);
    if (!/^[A-Za-z]:\\$/.test(root)) return 'unknown';
    const st = await deps.lstat(abs);
    // Another volume mounted in a folder has a bin of its own.
    if ((await deps.lstat(root)).dev !== st.dev) return 'unknown';
    const volume = /Volume(\{[0-9a-f-]+\})/i.exec(await deps.run('mountvol.exe', [root, '/L']))?.[1];
    if (!volume) return 'unknown';
    if (!st.isFile()) return 'yes';
    const bin = regNumbers(await deps.run('reg.exe', ['query', BIN, '/s']));
    const under = (name: string): Map<string, number> | undefined => [...bin].find(([k]) => k.endsWith(name.toLowerCase()))?.[1];
    const all = under('\\bitbucket');
    const own = under(`\\volume\\${volume}`)?.get('maxcapacity');
    const volumeMb = (await deps.volumeBytes(root)) / MB;
    const limits = [own ?? Math.min(DEFAULT_MAX_MB, Math.floor(Math.min(volumeMb, 40_960) * 0.1 + Math.max(0, volumeMb - 40_960) * 0.05))];
    const shared = all?.get('useglobalsettings') ? all.get('maxcapacity') : undefined;
    if (shared !== undefined) limits.push(shared);
    for (const key of POLICIES) {
      // Most computers have no such key, and reg.exe fails then.
      const percent = [...regNumbers(await deps.run('reg.exe', ['query', key]).catch(() => '')).values()][0]?.get('recyclebinsize');
      if (percent) limits.push(Math.floor((volumeMb * percent) / 100));
    }
    return st.size <= BigInt(Math.min(...limits)) * BigInt(MB) ? 'yes' : 'too-large';
  } catch {
    return 'unknown';
  }
}

/** Put a file or folder into the system's Trash. Rejects with what stays where
 *  it is: a TrashRefused, or the system's own refusal. */
export async function trashItem(abs: string): Promise<void> {
  if (process.platform === 'win32') {
    const takes = await recycleBinTakes(abs);
    if (takes !== 'yes') throw new TrashRefused(takes);
  }
  await shell.trashItem(abs);
}
