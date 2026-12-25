import fs from 'node:fs';
import { askInTurn, driveOf, SilentDrive } from '../../shared/driveLanes';
import { within } from '../pty/gitContextWatch';
import { withoutLinks } from '../pty/networkRepo';

/** How long the look takes at most. A drive that answers one question after the other, slowly, is not silent. */
const LOOK_MS = 5_000;

/**
 * Whether a drive that one of `folders` is on does not answer right now. Each
 * folder is asked about, off this thread and in turn per drive: the drive that
 * is silent is asked one question.
 */
export async function aDriveIsSilent(folders: Iterable<string>): Promise<boolean> {
  let silent = false;
  await within(Promise.all([...new Set(folders)].map((dir) =>
    look(dir).catch((err: unknown) => { silent ||= err instanceof SilentDrive; }))), LOOK_MS);
  return silent;
}

/** Drives by their letter only: any other address would be opened by asking. */
const ON_A_DRIVE = /^[a-z]:[\\/]/i;

/** Fails with SilentDrive while the drive that `dir` is really on does not answer. */
async function look(dir: string): Promise<void> {
  if (process.platform !== 'win32') {
    if (/^\/[^/]/.test(dir)) await askInTurn(driveOf(dir), () => fs.promises.stat(dir));
    return;
  }
  if (!ON_A_DRIVE.test(dir)) return;
  const real = await withoutLinks(dir);
  // In the lane of the app's other questions to that drive (networkRepo.ts).
  if (ON_A_DRIVE.test(real)) await askInTurn(driveOf(real), () => fs.promises.stat(real));
}
