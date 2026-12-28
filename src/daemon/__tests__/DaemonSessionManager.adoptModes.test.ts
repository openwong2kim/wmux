// A pane taken over from the last daemon by one with a smaller buffer: what its
// program switched on at the start of the saved text is still on.
import { it, expect, vi } from 'vitest';
import os from 'node:os';
import type { IPty } from 'node-pty';
import { DaemonSessionManager } from '../DaemonSessionManager';
import { createDefaultConfig } from '../config';

vi.mock('../../shared/terminalPty', async (importOriginal) => (await import('../../test-utils/ptyTransportStub')).routeSpawnToNodePtyMock(importOriginal));

const pty = () => ({ pid: 4242, cols: 80, rows: 24, onData: () => ({ dispose: () => undefined }), onExit: () => ({ dispose: () => undefined }),
  write: () => undefined, resize: () => undefined, kill: () => undefined }) as unknown as IPty;

it('keeps a mode whose switch the smaller buffer has no room for', () => {
  const config = createDefaultConfig();
  config.session.bufferSizeMb = 1;
  const manager = new DaemonSessionManager();
  manager.setConfig(config);
  try {
    const text = Buffer.concat([Buffer.from('\x1b[?1049h\x1b[?1006h'), Buffer.alloc(1024 * 1024 + 100, 'x')]);
    manager.adoptSession({ id: 'vim', cmd: '/bin/bash', cwd: os.tmpdir(), env: {}, cols: 80, rows: 24, scrollbackData: text }, pty);
    const pane = manager.getSession('vim')!;
    expect(pane.ringBuffer.size).toBeLessThan(text.length);
    const modes = pane.bridge.outputModes!.preamble(pane.ringBuffer.totalBytesWritten - pane.ringBuffer.size);
    expect(modes).toContain('\x1b[?1049h');
    expect(modes).toContain('\x1b[?1006h');
  } finally {
    manager.disposeAll();
  }
});
