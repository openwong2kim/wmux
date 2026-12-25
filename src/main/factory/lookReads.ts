// ─── What a look around read in the connected folders ─────────────────────
//
// The folders the running look of a bot has read (connectedFolders.ts), in
// memory, so that a suggestion it makes is kept with them (lookAround.ts):
// disconnecting one clears what came from it.

import { currentWakeId } from './wakeQueue';

/** One wake per bot: a new one replaces it. */
const reads = new Map<string, { wake: string; paths: Set<string> }>();

/** The wake `botId` is running now reads in `folder`. */
export function noteFolderRead(botId: string, folder: string, wake = currentWakeId(botId)): void {
  if (!wake) return;
  const had = reads.get(botId);
  if (had?.wake === wake) had.paths.add(folder);
  else reads.set(botId, { wake, paths: new Set([folder]) });
}

/** The folders `wake` of `botId` has read. */
export function foldersRead(botId: string, wake: string): string[] {
  const had = reads.get(botId);
  return had?.wake === wake ? [...had.paths] : [];
}
