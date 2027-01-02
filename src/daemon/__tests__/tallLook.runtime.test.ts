// lookTall on a real PTY: the program is told of the tall screen by the system
// and back, the pane keeps its size and its viewers, and only the drawing for the
// pane's own size reaches anybody.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DaemonSessionManager } from '../DaemonSessionManager';
import { lookTall, TALL_ROWS } from '../tallLook';

/** Draws its whole screen on every resize, each time with a number one higher. */
const PROGRAM = `
let n = 0;
const draw = () => process.stdout.write('\\x1b[?2026h\\x1b[2J\\x1b[Hdrawing ' + (n++) + ' on ' + process.stdout.rows + ' rows\\x1b[?2026l');
process.stdout.write('\\x1b[?1049h');
process.stdout.on('resize', draw);
draw();
setInterval(() => undefined, 1000);
`;

describe.skipIf(process.platform === 'win32')('a tall look on a real PTY', () => {
  let dir: string;
  let manager: DaemonSessionManager;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-tall-')); manager = new DaemonSessionManager(); });
  afterEach(() => { manager.disposeAll(); fs.rmSync(dir, { recursive: true, force: true }); });

  const until = async (cond: () => boolean): Promise<void> => {
    const end = Date.now() + 30_000;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => { setTimeout(r, 20); });
    }
  };

  it('the program draws on both, twice, and the pane is as before', async () => {
    const script = path.join(dir, 'program.cjs');
    fs.writeFileSync(script, PROGRAM);
    manager.createSession({ id: 'pane', cmd: '/bin/sh', cwd: dir, cols: 60, rows: 24 });
    const managed = manager.getSession('pane')!;
    const heard: string[] = [];
    let resizes = 0;
    managed.bridge.on('data', (data: Buffer) => heard.push(data.toString()));
    managed.bridge.on('resize', () => { resizes++; });
    managed.ptyProcess.write(`exec '${process.execPath}' '${script}'\r`);
    await until(() => heard.join('').includes('drawing 0 on 24 rows'));
    for (let i = 0; i < 2; i++) {
      const read = await lookTall({ pane: () => manager.getSession('pane'), allowed: () => true, inFront: async () => true });
      expect(read).toMatchObject({ cols: 60, output: expect.stringContaining(`drawing ${1 + 2 * i} on ${TALL_ROWS} rows`) });
      expect(managed.meta).toMatchObject({ cols: 60, rows: 24 });
      expect(managed.ptyProcess.rows).toBe(24);
    }
    expect([...heard.join('').matchAll(/drawing (\d) on (\d+) rows/g)].map((m) => `${m[1]}:${m[2]}`))
      .toEqual(['0:24', '2:24', '4:24']);
    expect(managed.ringBuffer.readAll().toString()).toContain('drawing 4 on 24 rows');
    expect(resizes).toBe(0);

    // The owner's size in between stays.
    const run = lookTall({ pane: () => manager.getSession('pane'), allowed: () => true, inFront: async () => true });
    await until(() => managed.tallLook !== undefined);
    manager.resizeSession('pane', 60, 30);
    expect(await run).toBeNull();
    await until(() => heard.join('').includes('on 30 rows'));
    expect(managed.ptyProcess.rows).toBe(30);
  }, 60_000);
});
