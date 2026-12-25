// Questions about files, asked one at a time per drive. One that is not
// answered holds one of this process's four file threads until its drive is
// back, so a drive that owes an answer is asked nothing more, while the others
// go on as before. However many drives are silent, one thread stays free for
// the rest of the app.

/**
 * A drive that leaves a question unanswered for this long counts as silent. The
 * time counts from when it is put, so they do not pile up on a slow drive.
 */
export const SILENT_DRIVE_MS = 3_000;
/** How many questions are open at once, to all drives together. While that many are silent, no other is asked. */
const OPEN_MAX = 3;

/** What a question to a silent drive fails with. */
export class SilentDrive extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(readonly drive: string) { super(`no answer from ${drive}`); }
}

/** By the name of the drive, while there is a question to it. */
const lanes = new Map<string, { turn: Promise<void>; silent: boolean }>();
const open = new Set<Promise<void>>();

const settled = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, () => undefined);

/** Asks once the questions before it to the same drive are answered; fails while the drive is silent. */
export async function askInTurn<T>(drive: string, question: () => Promise<T>): Promise<T> {
  const lane = lanes.get(drive) ?? { turn: Promise.resolve(), silent: false };
  lanes.set(drive, lane);
  if (lane.silent) throw new SilentDrive(drive);

  let over = false;
  const answer = lane.turn.then(async () => {
    while (!over && open.size >= OPEN_MAX) await Promise.race(open);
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
    timer = setTimeout(() => {
      over = true;
      lane.silent = true;
      reject(new SilentDrive(drive));
    }, SILENT_DRIVE_MS);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
