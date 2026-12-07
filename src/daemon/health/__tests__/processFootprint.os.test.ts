import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { footprintAvailable, processFootprint } from '../processFootprint';
import { compareWithMachine, readTreeTable } from '../paneTreeHealth';

describe.runIf(process.platform === 'darwin')('processFootprint (macOS)', () => {
  it('reads this process, refuses another user\'s and a bad pid', () => {
    expect(footprintAvailable()).toBe(true);
    expect(processFootprint(process.pid)).toBeGreaterThan(1024 * 1024);
    expect(processFootprint(1)).toBeNull();
    expect(processFootprint(0)).toBeNull();
  });
});

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')('readTreeTable', () => {
  it('lists a child under this process with bytes', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      const table = await readTreeTable();
      expect(table).not.toBeNull();
      const row = table?.rows.find((r) => r.pid === child.pid);
      expect(row?.ppid).toBe(process.pid);
      const own = table?.rows.find((r) => r.pid === process.pid);
      expect(own && table?.memoryOf(own)).toBeGreaterThan(0);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')('compareWithMachine', () => {
  it('measures the tree and the rest of this user\'s processes in resident size', async () => {
    const cmp = await compareWithMachine([process.pid], new Set([process.pid]), process.getuid?.() ?? null, (name) => name === 'never-a-name');
    expect(cmp?.paneBytes).toBeGreaterThan(1024 * 1024);
    expect(cmp?.largestOtherBytes).toBeGreaterThan(0);
    expect(cmp?.systemDaemonHog).toBe(false);
  });
});
