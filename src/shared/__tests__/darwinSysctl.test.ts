import { describe, expect, it } from 'vitest';
import { mibText, swapUsageText } from '../darwinSysctl';

const MIB = 1n << 20n;

describe('sysctl text for struct xsw_usage', () => {
  it('prints MiB as printf %.2f does: two places, exact ties to even', () => {
    expect(mibText(0n)).toBe('0.00');
    expect(mibText(12288n * MIB)).toBe('12288.00');
    expect(mibText(MIB / 2n)).toBe('0.50');
    // 0.125 and 0.375 MiB are exact ties: to the even neighbour.
    expect(mibText(MIB / 8n)).toBe('0.12');
    expect(mibText((MIB * 3n) / 8n)).toBe('0.38');
    // Just above a tie rounds up.
    expect(mibText(MIB / 8n + 1n)).toBe('0.13');
    expect(mibText(11677n * MIB + (MIB * 94n) / 100n)).toBe('11677.94');
  });

  it('lays the line out as sysctl -n vm.swapusage', () => {
    expect(swapUsageText(12288n * MIB, 610n * MIB, 11678n * MIB, true)).toBe('total = 12288.00M  used = 11678.00M  free = 610.00M  (encrypted)\n');
    expect(swapUsageText(0n, 0n, 0n, false)).toBe('total = 0.00M  used = 0.00M  free = 0.00M  \n');
  });
});
