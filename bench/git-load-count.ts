// Counts the git processes that execFile has running. Imported first by
// git-load.ts, so the modules it measures take the counted execFile.
import * as cp from 'node:child_process';
import { promisify } from 'node:util';

export const running = { now: 0, peak: 0, started: 0 };

const real = cp.execFile;
const realAsync = promisify(real);
const counted = Object.assign((...args: Parameters<typeof real>) => real(...args), {
  [promisify.custom]: (...args: unknown[]) => {
    running.now++;
    running.started++;
    running.peak = Math.max(running.peak, running.now);
    return (realAsync as (...a: unknown[]) => Promise<unknown>)(...args).finally(() => { running.now--; });
  },
});
// The bundle is CommonJS: its other modules read execFile off this object.
// eslint-disable-next-line @typescript-eslint/no-require-imports
(require('node:child_process') as { execFile: unknown }).execFile = counted;
