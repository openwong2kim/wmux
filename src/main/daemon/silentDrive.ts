import fs from 'node:fs';
import path from 'node:path';
import { askInTurn, SilentDrive } from '../../shared/driveLanes';

/**
 * Whether a drive that one of `folders` is on does not answer right now. Asked
 * off this thread, one question per drive, in the lane the app's other
 * questions to it go through on Windows (networkRepo.ts).
 */
export async function aDriveIsSilent(folders: Iterable<string>): Promise<boolean> {
  const byLane = new Map<string, string>();
  for (const dir of folders) {
    const lane = laneOf(dir);
    if (lane) byLane.set(lane, dir);
  }
  const silent = await Promise.all([...byLane].map(([lane, dir]) =>
    askInTurn(lane, () => fs.promises.stat(dir)).then(() => false, (err: unknown) => err instanceof SilentDrive)));
  return silent.includes(true);
}

/**
 * On Windows a drive letter; no address, which would be opened by asking. Elsewhere
 * a mount has no name in the path: its first two folders stand for it.
 */
function laneOf(dir: string): string | null {
  if (process.platform === 'win32') return /^[a-z]:[\\/]/i.test(dir) ? path.win32.parse(dir).root.toLowerCase() : null;
  return /^\/[^/]/.test(dir) ? dir.split('/', 3).join('/') : null;
}
