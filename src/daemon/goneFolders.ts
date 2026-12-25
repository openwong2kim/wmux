import fs from 'node:fs';
import path from 'node:path';
import { within } from '../main/pty/gitContextWatch';
import { askInTurn } from '../shared/driveLanes';

/** How long an answer is good for a list without waiting for a newer one: lists come every few seconds. */
const FRESH_MS = 30_000;

/** The drive a folder is on: its letter, elsewhere the first two names, as in `/Volumes/x` and `/mnt/x`. */
const driveOf = (dir: string): string => (process.platform === 'win32' ? path.parse(dir).root.toLowerCase() : dir.split('/', 3).join('/'));

/**
 * Which folders are gone, as their drives last answered. A list of the panes
 * goes by these answers: a look at the disk in the list itself stops the
 * daemon, and every pane with it, for as long as a network drive that one of
 * them is on does not answer.
 */
export class GoneFolders {
  private readonly answers = new Map<string, { gone: boolean; at: number }>();
  private readonly asking = new Map<string, Promise<void>>();

  /** One that has never answered counts as there. */
  has(dir: string): boolean {
    return this.answers.get(dir)?.gone === true;
  }

  /**
   * Asks about each again, off this thread. The promise is for a list that
   * needs an answer it has none of, or an old one: it ends after `limitMs` at
   * the latest. Null when there is nothing to wait for.
   */
  ask(dirs: readonly string[], limitMs: number): Promise<unknown> | null {
    const answeredAt = (dir: string): number => this.answers.get(dir)?.at ?? -Infinity;
    const needed: Array<Promise<void>> = [];
    // The oldest first: on a slow drive not every one gets its turn each time.
    for (const dir of [...dirs].sort((a, b) => answeredAt(a) - answeredAt(b))) {
      const answer = this.asking.get(dir) ?? this.askAbout(dir);
      if (performance.now() - answeredAt(dir) > FRESH_MS) needed.push(answer);
    }
    return needed.length ? within(Promise.all(needed), limitMs) : null;
  }

  private askAbout(dir: string): Promise<void> {
    const answered = (gone: boolean) => { this.answers.set(dir, { gone, at: performance.now() }); };
    // In turn per drive (driveLanes.ts): a silent one holds one file thread, not all of them.
    const answer = askInTurn(`folders on ${driveOf(dir)}`, () => fs.promises.stat(dir)).then(
      () => answered(false),
      (err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') answered(true); },
    ).finally(() => { this.asking.delete(dir); });
    this.asking.set(dir, answer);
    return answer;
  }
}
