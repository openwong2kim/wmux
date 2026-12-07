// A paused pane's terminal takes no write (health/paneTreePauses.ts), and a
// POSIX shell's kernel start is stamped at spawn, before anything else runs.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import os from 'node:os';

const writes: string[] = [];

class MockPty extends EventEmitter {
  // This process: its kernel start is readable.
  pid = process.pid;
  onData() { return { dispose: () => undefined }; }
  onExit() { return { dispose: () => undefined }; }
  write(data: string): void { writes.push(data); }
  resize(): void { /* noop */ }
  kill(): void { /* noop */ }
}

vi.mock('../../shared/terminalPty', async (importOriginal) => (await import('../../test-utils/ptyTransportStub')).routeSpawnToNodePtyMock(importOriginal));
vi.mock('node-pty', () => {
  const spawn = () => new MockPty();
  return { default: { spawn }, spawn };
});

import { DaemonSessionManager } from '../DaemonSessionManager';
import { kernelStartOf } from '../../shared/processStartTime';

describe('DaemonSessionManager write hold', () => {
  let manager: DaemonSessionManager;
  afterEach(() => { manager.disposeAll(); writes.length = 0; });

  it('drops every write while the session is held, and counts them', async () => {
    manager = new DaemonSessionManager();
    await manager.createSessionAsync({ id: 'p1', cmd: '/bin/bash', cwd: os.tmpdir(), env: { PATH: '/usr/bin' }, cols: 80, rows: 24 });
    let held = true;
    manager.setWriteHeld((id) => held && id === 'p1');
    const pty = manager.getSession('p1')?.ptyProcess;
    if (!pty) throw new Error('no session');
    pty.write('typed while paused\x03');
    expect(writes).toEqual([]);
    expect(manager.writesDroppedWhilePaused).toBe(1);
    held = false;
    pty.write('after resume');
    expect(writes).toEqual(['after resume']);
  });

  it.runIf(process.platform !== 'win32')('stamps the shell\'s kernel start before createSession returns', async () => {
    manager = new DaemonSessionManager();
    const meta = await manager.createSessionAsync({ id: 'p2', cmd: '/bin/bash', cwd: os.tmpdir(), env: { PATH: '/usr/bin' }, cols: 80, rows: 24 });
    expect(meta.pidStartKernel).toBe(kernelStartOf(process.pid));
  });
});
