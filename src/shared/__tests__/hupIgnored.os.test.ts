import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { ignoresHup, sigIgnHasHup } from '../hupIgnored';

describe('sigIgnHasHup (Linux /proc/<pid>/status)', () => {
  it('reads bit 0 of SigIgn', () => {
    expect(sigIgnHasHup('Name:\tsleep\nSigIgn:\t0000000000000001\nSigCgt:\t0\n')).toBe(true);
    expect(sigIgnHasHup('SigIgn:\t0000000000001006\n')).toBe(false);
    expect(sigIgnHasHup('SigIgn:\t0000000000001007\n')).toBe(true);
    expect(sigIgnHasHup('Name:\tsleep\n')).toBeNull();
  });
});

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('ignoresHup on a live process', () => {
  const started = (args: string[]): number => {
    const child = spawn(args[0], args.slice(1), { stdio: 'ignore' });
    if (child.pid === undefined) throw new Error(`could not start ${args[0]}`);
    return child.pid;
  };
  const kill = (pid: number) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };

  it('is true for a process that ignores SIGHUP and false for one that does not', async () => {
    const kept = started(['sh', '-c', "trap '' HUP; exec sleep 30"]);
    const plain = started(['sleep', '30']);
    try {
      await vi.waitFor(() => expect(ignoresHup(kept)).toBe(true), { timeout: 10_000 });
      await vi.waitFor(() => expect(ignoresHup(plain)).toBe(false), { timeout: 10_000 });
    } finally {
      kill(kept);
      kill(plain);
    }
  });

  it('is null for a pid with no process', () => {
    expect(ignoresHup(2 ** 22 + 12345)).toBeNull();
  });
});
