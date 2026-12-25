import fs from 'node:fs';
import path from 'node:path';
import { askInTurn, SilentDrive } from '../../shared/driveLanes';
import { within } from '../pty/gitContextWatch';
import { placeOnDrive } from '../pty/networkRepo';

/** How long the look takes at most. A drive that answers one question after the other, slowly, is not silent. */
const LOOK_MS = 5_000;

/**
 * The first drive that one of `folders` is on and that does not answer right
 * now, by the name a person knows; null when each answers. Each folder is asked
 * about, off this thread and in turn per drive: the drive that is silent is
 * asked one question.
 */
export async function silentDriveOf(folders: Iterable<string>): Promise<string | null> {
  const silent: Array<string | undefined> = [];
  await within(Promise.all([...new Set(folders)].map((dir, i) =>
    look(dir).catch((err: unknown) => { if (err instanceof SilentDrive) silent[i] = nameOf(err.drive, dir); }))), LOOK_MS);
  return silent.find((name) => name !== undefined) ?? null;
}

/** Its letter; elsewhere the mount, or the folder itself where the path does not tell which part is one. */
const nameOf = (drive: string, dir: string): string =>
  (process.platform === 'win32' ? drive.slice(0, 2).toUpperCase() : /^\/(?:Volumes|mnt)\/[^/]+/.exec(dir)?.[0] ?? dir);

/** Drives by their letter only: any other address would be opened by asking. */
const ON_A_DRIVE = /^[a-z]:[\\/]/i;

/** Fails with SilentDrive while the drive that `dir` is really on does not answer. */
async function look(dir: string): Promise<void> {
  if (process.platform !== 'win32') {
    // A mount has no name in the path: its first two folders stand for it.
    if (/^\/[^/]/.test(dir)) await askInTurn(dir.split('/', 3).join('/'), () => fs.promises.stat(dir));
    return;
  }
  if (!ON_A_DRIVE.test(dir)) return;
  const real = await placeOnDrive(dir);
  // In the lane of the app's other questions to that drive (networkRepo.ts).
  if (ON_A_DRIVE.test(real)) await askInTurn(path.parse(real).root.toLowerCase(), () => fs.promises.stat(real));
}
