import os from 'node:os';
import path from 'node:path';

// Questions about files, asked one at a time per drive. One that is not
// answered holds one of this process's four file threads until its drive is
// back, so a drive that owes an answer is asked nothing more, while the others
// go on as before. However many drives are silent, one thread stays free for
// the drive wmux itself is on, and for the rest of the app.

/** A drive that leaves a question unanswered for this long counts as silent. */
export const SILENT_DRIVE_MS = 3_000;
/** What a person reads where a folder was needed whose drive is silent. */
export const DRIVE_SILENT_TEXT = 'The drive of this folder does not answer.';
/** How many questions are open at once, to all drives but wmux's own. While that many are silent, no other is asked. */
const OPEN_MAX = 3;

/** What a path is on: its drive or share, elsewhere its first two folders, as in `/Volumes/x` and `/mnt/x`. */
export const driveOf = (at: string): string => (process.platform === 'win32' ? path.parse(at).root.toLowerCase() : at.split('/', 3).join('/'));
const OWN_DRIVE = driveOf(os.homedir());

/** What a question to a silent drive fails with. */
export class SilentDrive extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(readonly drive: string) { super(`no answer from ${drive}`); }
}

/** By the name of the drive, while there is a question to it. `since`: when the one that is next had its turn. */
const lanes = new Map<string, { turn: Promise<void>; since: number; silent: boolean }>();
const open = new Set<Promise<void>>();

const settled = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, () => undefined);

/** Asks once the questions before it to the same drive are answered; fails while the drive is silent. */
export async function askInTurn<T>(drive: string, question: () => Promise<T>): Promise<T> {
  const lane = lanes.get(drive) ?? { turn: Promise.resolve(), since: 0, silent: false };
  lanes.set(drive, lane);
  if (lane.silent) throw new SilentDrive(drive);

  let over = false;
  const answer = lane.turn.then(async () => {
    lane.since = performance.now();
    while (!over && open.size >= OPEN_MAX && drive !== OWN_DRIVE) await Promise.race(open);
    // Nobody waits for this one any more.
    if (over) throw new SilentDrive(drive);
    const asked = question();
    const done = settled(asked);
    open.add(done);
    void done.then(() => open.delete(done));
    return asked;
  });
  const turn = settled(answer);
  lane.turn = turn;
  void turn.then(() => {
    lane.silent = false;
    if (lane.turn === turn) lanes.delete(drive);
  });

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    const look = (): void => {
      // It waits for as long as the drive answers the ones before it.
      const left = lane.since + SILENT_DRIVE_MS - performance.now();
      if (left > 0) {
        timer = setTimeout(look, left);
        return;
      }
      over = true;
      lane.silent = true;
      reject(new SilentDrive(drive));
    };
    timer = setTimeout(look, SILENT_DRIVE_MS);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
