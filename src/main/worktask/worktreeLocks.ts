// One lock map for every write onto a task's worktree (#3021): the agent's
// task.adopt (TaskAdoptService) and the diff panel's apply onto a parent
// task's branch both write there, so both serialize on the same keys.
// In-process only, like the locks it replaces.

import * as path from 'node:path';

const chains = new Map<string, Promise<unknown>>();

function withKey<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prior = chains.get(key) ?? Promise.resolve();
  const run = prior.then(work, work);
  // Swallow on the CHAIN only; the returned promise still rejects normally.
  chains.set(key, run.then(() => undefined, () => undefined));
  return run;
}

/** Run `work` holding every directory's lock, taken in sorted order so two
 *  callers naming the same pair cannot each hold one. */
export function withWorktreeLocks<T>(dirs: readonly string[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(dirs.map((d) => path.resolve(d)))].sort();
  const run = keys.reduceRight<() => Promise<T>>((inner, key) => () => withKey(key, inner), work);
  return run();
}
