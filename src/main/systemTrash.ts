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
//   - a bin has 1 MB at least; a size policy of 0% changes nothing;
//   - a folder that is too large, a bin that is switched off or has no room at
//     all, a network drive and a SUBST drive are refused by the system itself.
// What cannot be told is refused too: nothing here ever deletes for good. So on
// an account where Explorer has not written the bin's settings yet (reg.exe
// answers 1 for that too), a file over 1 MB stays until it has.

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
  /** A program of System32; rejects when it fails (`code`: its exit code). */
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

/** The room of the bin of the volume at `root`, in bytes. Rejects when it
 *  cannot be told. */
async function binRoom(root: string, volumeMb: number, deps: WindowsTrashDeps): Promise<number> {
  // reg.exe says 1 for a key that is not there, as on most computers.
  const policy = (key: string): Promise<string> => deps.run('reg.exe', ['query', key]).catch((err: { code?: unknown }) => {
    if (err?.code === 1) return '';
    throw err;
  });
  const [named, settings, ...policies] = await Promise.all([deps.run('mountvol.exe', [root, '/L']), deps.run('reg.exe', ['query', BIN, '/s']), ...POLICIES.map(policy)]);
  const volume = /Volume(\{[0-9a-f-]+\})/i.exec(named)?.[1];
  if (!volume) throw new Error('no volume');
  const bin = regNumbers(settings);
  const under = (name: string): Map<string, number> | undefined => [...bin].find(([k]) => k.endsWith(name.toLowerCase()))?.[1];
  const limits = [under(`\\volume\\${volume}`)?.get('maxcapacity')
    ?? Math.min(DEFAULT_MAX_MB, Math.floor(Math.min(volumeMb, 40_960) * 0.1 + Math.max(0, volumeMb - 40_960) * 0.05))];
  const all = under('\\bitbucket');
  const shared = all?.get('useglobalsettings') ? all.get('maxcapacity') : undefined;
  if (shared !== undefined) limits.push(shared);
  for (const out of policies) {
    const percent = [...regNumbers(out).values()][0]?.get('recyclebinsize') ?? 0;
    if (percent > 0) limits.push(Math.floor((volumeMb * percent) / 100));
  }
  return Math.min(...limits) * MB;
}

/** By volume, for the files of one call. */
const known = new Map<string, { at: number; limit: Promise<number> }>();
const ROOM_MS = 10_000;

/** Whether Windows' Recycle Bin takes `abs`, rather than deleting it. `before`
 *  runs once the room is known, right before the file is measured. */
export async function recycleBinTakes(abs: string, before?: () => Promise<void> | void, deps: WindowsTrashDeps = windowsDeps): Promise<'yes' | 'too-large' | 'unknown'> {
  let room: number | null = null;
  const { root } = path.win32.parse(abs);
  try {
    if (/^[A-Za-z]:\\$/.test(root)) {
      const [st, top, bytes] = await Promise.all([deps.lstat(abs), deps.lstat(root), deps.volumeBytes(root)]);
      if (!st.isFile()) room = Infinity;
      else if (st.size <= BigInt(MB) && bytes >= 100 * MB) room = MB;
      // Another volume mounted in a folder has a bin of its own.
      else if (st.dev === top.dev) {
        const kept = deps === windowsDeps ? known.get(root) : undefined;
        const entry = kept && Date.now() - kept.at < ROOM_MS ? kept : { at: Date.now(), limit: binRoom(root, bytes / MB, deps) };
        known.set(root, entry);
        entry.limit.catch(() => known.delete(root));
        room = await entry.limit;
      }
    }
  } catch {
    room = null;
  }
  await before?.();
  if (room === null) return 'unknown';
  const now = await deps.lstat(abs);
  return !now.isFile() || Number(now.size) <= room ? 'yes' : 'too-large';
}

/** Put a file or folder into the system's Trash. `before` is the caller's last
 *  check: nothing is waited for between it and the system but a look at the
 *  file's size. Rejects with what stays where it is: what `before` threw, a
 *  TrashRefused, or the system's own refusal. */
export async function trashItem(abs: string, before?: () => Promise<void> | void): Promise<void> {
  if (process.platform === 'win32') {
    const takes = await recycleBinTakes(abs, before);
    if (takes !== 'yes') throw new TrashRefused(takes);
  } else await before?.();
  await shell.trashItem(abs);
}
