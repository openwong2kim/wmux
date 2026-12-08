// 'session:destroying' fires while the session is still held, so a listener
// can read what it is about to lose (wmux_search_history's closed-pane record).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import os from 'node:os';

class MockPty extends EventEmitter {
  pid = 4242;
  onData() { return { dispose: () => undefined }; }
  onExit() { return { dispose: () => undefined }; }
  write(): void { /* noop */ }
  resize(): void { /* noop */ }
  kill(): void { /* noop */ }
}

vi.mock('../../shared/terminalPty', async (importOriginal) => (await import('../../test-utils/ptyTransportStub')).routeSpawnToNodePtyMock(importOriginal));
vi.mock('node-pty', () => {
  const spawn = () => new MockPty();
  return { default: { spawn }, spawn };
});

import { DaemonSessionManager } from '../DaemonSessionManager';

describe("DaemonSessionManager 'session:destroying'", () => {
  let manager: DaemonSessionManager;
  afterEach(() => manager.disposeAll());

  it('fires once before destroy, with the session still held', async () => {
    manager = new DaemonSessionManager();
    await manager.createSessionAsync({ id: 'shell-1', cmd: '/bin/bash', cwd: os.tmpdir(), env: { PATH: '/usr/bin' }, cols: 80, rows: 24 });
    const seen: string[] = [];
    manager.on('session:destroying', ({ id }: { id: string }) => seen.push(`destroying:${id}:${manager.getSession(id) ? 'held' : 'gone'}`));
    manager.on('session:destroyed', ({ id }: { id: string }) => seen.push(`destroyed:${id}:${manager.getSession(id) ? 'held' : 'gone'}`));
    manager.destroySession('shell-1');
    manager.destroySession('shell-1');
    expect(seen).toEqual(['destroying:shell-1:held', 'destroyed:shell-1:gone']);
  });

  it('still tears the session down when a listener throws', async () => {
    manager = new DaemonSessionManager();
    await manager.createSessionAsync({ id: 'shell-2', cmd: '/bin/bash', cwd: os.tmpdir(), env: { PATH: '/usr/bin' }, cols: 80, rows: 24 });
    let destroyed = false;
    manager.on('session:destroying', () => { throw new Error('boom'); });
    manager.on('session:destroyed', () => { destroyed = true; });
    expect(() => manager.destroySession('shell-2')).not.toThrow();
    expect(manager.getSession('shell-2')).toBeUndefined();
    expect(destroyed).toBe(true);
  });
});
