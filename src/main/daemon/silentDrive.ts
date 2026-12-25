import fs from 'node:fs';
import path from 'node:path';
import { askInTurn, SilentDrive } from '../../shared/driveLanes';
import { withoutLinks } from '../pty/networkRepo';

/**
 * Whether a drive that one of `folders` is on does not answer right now. Each
 * folder is asked about, off this thread and in turn per drive: the drive that
 * is silent is asked one question.
 */
export async function aDriveIsSilent(folders: Iterable<string>): Promise<boolean> {
  const silent = await Promise.all([...new Set(folders)].map((dir) =>
    look(dir).then(() => false, (err: unknown) => err instanceof SilentDrive)));
  return silent.includes(true);
}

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
  const real = await withoutLinks(dir);
  // In the lane of the app's other questions to that drive (networkRepo.ts).
  if (ON_A_DRIVE.test(real)) await askInTurn(path.parse(real).root.toLowerCase(), () => fs.promises.stat(real));
}
