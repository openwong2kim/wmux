import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dir: string;
vi.mock('../../../daemon/config', async (importOriginal) => ({ ...(await importOriginal<object>()), getWmuxDir: () => dir }));
import { killDaemonByPidFileOutcome } from '../daemonLauncherCore';
import { PANE_HANDOVER_FILE } from '../daemonFiles';

describe('the mark that tells the pane reaper to stop the panes (Windows)', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const mark = () => path.join(dir, `${PANE_HANDOVER_FILE}.end`);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-end-mark-'));
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stays when the daemon is gone already, also before the reaper wrote its file', () => {
    expect(killDaemonByPidFileOutcome()).toBe('dead');
    expect(fs.existsSync(mark())).toBe(true);
  });

  it('goes when the process is not known to be a daemon, or to be gone', () => {
    fs.writeFileSync(path.join(dir, 'daemon.pid'), String(process.pid));
    expect(['not-daemon', 'unverifiable']).toContain(killDaemonByPidFileOutcome());
    expect(fs.existsSync(mark())).toBe(false);
  });
});
