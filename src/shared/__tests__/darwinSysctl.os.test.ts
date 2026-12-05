// macOS: the in-process reads against `sysctl -n`, the spawn they replace.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { darwinPressureLevelText, darwinSwapUsageText } from '../darwinSysctl';

const sysctl = (key: string) => execFileSync('/usr/sbin/sysctl', ['-n', key], { encoding: 'utf8' });

describe.runIf(process.platform === 'darwin')('darwinSysctl on this Mac', () => {
  it('prints what sysctl -n prints for the pressure level', () => {
    // The level can move between the two reads; it rarely does twice.
    let same = false;
    for (let i = 0; i < 5 && !same; i++) same = darwinPressureLevelText() === sysctl('kern.memorystatus_vm_pressure_level');
    expect(same).toBe(true);
  });

  it('prints what sysctl -n prints for vm.swapusage', () => {
    // Swap in use moves between reads: compare a pair read back to back.
    let pair: [string | null, string] = [null, ''];
    for (let i = 0; i < 10 && pair[0] !== pair[1]; i++) pair = [darwinSwapUsageText(), sysctl('vm.swapusage')];
    expect(pair[0]).toBe(pair[1]);
  });
});
