// @wmux-lane unit
// macOS sysctl reads in-process: no sysctl spawn per sample while sysctlbyname
// answers, the spawn when it does not. child_process and the reader are stubbed;
// the platform is faked, so this runs on every OS.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
    spawned.calls.push([file, ...args].join(' '));
    if (file === '/usr/sbin/sysctl' && args[1] === 'vm.swapusage') return cb(null, 'total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)\n');
    if (file === '/usr/sbin/sysctl') return cb(null, '2\n');
    cb(null, '  1024 /usr/libexec/logd\n');
  },
}));
const inProcess = vi.hoisted(() => ({ pressure: null as string | null, swap: null as string | null }));
vi.mock('../../../shared/darwinSysctl', () => ({
  darwinPressureLevelText: () => inProcess.pressure,
  darwinSwapUsageText: () => inProcess.swap,
}));

import { sampleMachineHealth } from '../machineHealth';

const realPlatform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  spawned.calls = [];
});
afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform }); });

describe('macOS machine health sample', () => {
  it('reads pressure and swap in-process, spawning only ps', async () => {
    inProcess.pressure = '2\n';
    inProcess.swap = 'total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)\n';
    for (let sample = 0; sample < 3; sample++) {
      const s = await sampleMachineHealth();
      expect(s.pressure).toBe('warning');
      expect(s.swapUsedBytes).toBe(1024 * 1024 ** 2);
    }
    expect(spawned.calls.filter((c) => c.startsWith('/usr/sbin/sysctl'))).toEqual([]);
    expect(spawned.calls).toEqual(Array(3).fill('/bin/ps -A -o rss= -o comm='));
  });

  it('spawns sysctl for each value the in-process read cannot give, with the same result', async () => {
    inProcess.pressure = null;
    inProcess.swap = null;
    const s = await sampleMachineHealth();
    expect(s.pressure).toBe('warning');
    expect(s.swapUsedBytes).toBe(1024 * 1024 ** 2);
    expect(spawned.calls.sort()).toEqual([
      '/bin/ps -A -o rss= -o comm=',
      '/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level',
      '/usr/sbin/sysctl -n vm.swapusage',
    ]);
  });
});
