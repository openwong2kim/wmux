import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The fence's hook must keep a runtime while its worker runs: an update deletes
// the installed wmux.exe, and the hook then refuses every call the worker makes.
describe('the worker fence hook\'s runtime', () => {
  const fence = readFileSync(path.resolve('src/main/agents/botWorkerFence.ts'), 'utf8');
  const main = readFileSync(path.resolve('src/main/index.ts'), 'utf8');

  it('is never the installed app by default at a launch', () => {
    const calls = [...fence.matchAll(/workerFenceHookCommand\((?:opts|input)\.runtime \?\? ([\w.()]+),/g)].map((m) => m[1]);
    expect(calls).toEqual(['workerFenceRuntime()', 'workerFenceRuntime()']);
  });

  it('is named by main before the first daemon connects', () => {
    expect(main.indexOf('setWorkerFenceRuntime(')).toBeGreaterThan(0);
    expect(main.indexOf('setWorkerFenceRuntime(')).toBeLessThan(main.indexOf('new DaemonRespawnController('));
  });

  // An older daemon that was kept has its own copy; this version's may be deleted by the next update.
  it('is the connected daemon\'s copy, not this version\'s', () => {
    const at = main.indexOf('setWorkerFenceRuntime(');
    expect(main.slice(at, main.indexOf('});', at))).toContain('connectedDaemonRuntimeExe');
  });
});
