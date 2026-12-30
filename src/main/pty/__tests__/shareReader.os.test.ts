// #2407 — the git watcher's reader processes: share reads run in a child that
// a missed deadline kills, so a hung read never holds this process's fs pool.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { ChildProbeReader, InProcessProbeReader, SHARE_READER_SOURCE } from '../shareReader';
import { defaultReaders, HOST_READER_IDLE_MS, offLoopReaders } from '../gitContextWatch';

/** Answers like the real reader, except that a path named `hang` never answers. */
const HANGING_SOURCE = SHARE_READER_SOURCE.replace(
  'answer(req.op, req.path, req.from).then(',
  "if (req.path.endsWith('hang')) continue;\n    answer(req.op, req.path, req.from).then(",
);

const readers: ChildProbeReader[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const reader of readers.splice(0)) reader.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function reader(deadlineMs = 10_000, source = SHARE_READER_SOURCE): ChildProbeReader {
  const r = new ChildProbeReader(deadlineMs, source);
  readers.push(r);
  return r;
}

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-share-reader-'));
  dirs.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function gone(pid: number, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}

describe('the git watcher\'s default readers', () => {
  it('reads a distro\'s share in a reader process, any other path in this process', () => {
    const share = defaultReaders('ubuntu');
    const host = defaultReaders('');
    try {
      expect(share).toBeInstanceOf(ChildProbeReader);
      expect(host).toBeInstanceOf(InProcessProbeReader);
    } finally {
      share.close();
      host.close();
    }
  });

  it('off the loop, a distro\'s reader stays up with its panes and any other goes when idle', () => {
    const idleMs = (share: string) => {
      const r = offLoopReaders(share);
      r.close();
      expect(r).toBeInstanceOf(ChildProbeReader);
      return (r as unknown as { idleMs?: number }).idleMs;
    };
    expect(idleMs('ubuntu-24.04')).toBeUndefined();
    for (const share of ['', 'z:', '\\\\nas\\team']) expect(idleMs(share)).toBe(HOST_READER_IDLE_MS);
  });
});

describe('ChildProbeReader', () => {
  it('answers stat, read and realpath the way the watcher\'s walk expects', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    const r = reader();
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    expect(await r.read({ op: 'stat', path: path.join(dir, 'HEAD') })).toBe('file');
    expect(await r.read({ op: 'stat', path: path.join(dir, 'nope') })).toBe('missing');
    expect(await r.read({ op: 'stat', path: path.join(dir, 'HEAD', 'x') })).toBe('missing'); // ENOTDIR
    expect(await r.read({ op: 'read', path: path.join(dir, 'HEAD') })).toBe('ref: refs/heads/main\n');
    expect(await r.read({ op: 'read', path: path.join(dir, 'nope') })).toBeNull();
    expect(await r.read({ op: 'realpath', path: dir })).toBe(fs.realpathSync.native(dir));
    expect(r.starts).toBe(1); // one process for every read
    expect(r.outstanding).toBe(0);
  }, 20_000);

  it('answers open for a directory it can open, null otherwise', async () => {
    const dir = tmp();
    const r = reader();
    expect(await r.read({ op: 'open', path: dir })).toBe('opened');
    expect(await r.read({ op: 'open', path: path.join(dir, 'nope') })).toBeNull();
  }, 20_000);

  it('with idleMs, lets its process go when idle and starts a new one on the next read', async () => {
    const dir = tmp();
    const r = new ChildProbeReader(10_000, SHARE_READER_SOURCE, 200);
    readers.push(r);
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    const first = r.pid as number;
    expect(first).toBeTypeOf('number');
    expect(await gone(first)).toBe(true);
    expect(r.pid).toBeUndefined();
    expect(r.kills).toBe(0); // let go, not killed for a missed deadline
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    expect(r.starts).toBe(2);
  }, 20_000);

  it('kills a reader whose read misses the deadline and starts a new one on the next read', async () => {
    const r = reader(500, HANGING_SOURCE);
    const dir = tmp();
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    const first = r.pid!;
    await expect(r.read({ op: 'stat', path: path.join(dir, 'hang') })).rejects.toThrow(/no answer within 500 ms/);
    expect(r.kills).toBe(1);
    expect(r.pid).toBeUndefined();
    expect(await gone(first)).toBe(true);
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    expect(r.starts).toBe(2);
    expect(r.pid).not.toBe(first);
  }, 20_000);

  it('a cancelled read waiting in the queue leaves it and never reaches the process', async () => {
    const r = reader(500, HANGING_SOURCE);
    const dir = tmp();
    const hung = r.read({ op: 'stat', path: path.join(dir, 'hang') });
    const cancel = new AbortController();
    const queued = r.read({ op: 'stat', path: path.join(dir, 'also-hang') }, cancel.signal);
    expect(r.outstanding).toBe(2);
    cancel.abort();
    await expect(queued).rejects.toThrow(/cancelled/);
    expect(r.outstanding).toBe(1);
    await expect(hung).rejects.toThrow(/no answer within 500 ms/);
    expect(r.kills).toBe(1);
    // Handed over, the cancelled read would have hung the new process too,
    // and this read would have waited out a second deadline behind it.
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    expect(r.kills).toBe(1);
    expect(r.starts).toBe(2);
  }, 20_000);

  it('reads one at a time: the next waits on the one being read, even a cancelled one', async () => {
    const r = reader(500, HANGING_SOURCE);
    const dir = tmp();
    const cancel = new AbortController();
    const hung = r.read({ op: 'stat', path: path.join(dir, 'hang') }, cancel.signal);
    const next = r.read({ op: 'stat', path: dir });
    cancel.abort();
    await expect(hung).rejects.toThrow(/cancelled/); // settles at once
    expect(r.outstanding).toBe(1);
    // The process is still inside the cancelled read: its deadline frees it.
    expect(await next).toBe('dir');
    expect(r.kills).toBe(1);
    expect(r.starts).toBe(2);
  }, 20_000);

  it('a cancelled read that the process answers keeps the process', async () => {
    const r = reader();
    const dir = tmp();
    const cancel = new AbortController();
    const first = r.read({ op: 'stat', path: dir }, cancel.signal);
    const second = r.read({ op: 'stat', path: path.join(dir, 'nope') });
    cancel.abort();
    await expect(first).rejects.toThrow(/cancelled/);
    expect(await second).toBe('missing');
    expect(r.kills).toBe(0);
    expect(r.starts).toBe(1);
  }, 20_000);

  it('while reads hang in one reader, another reader and this process\'s own fs calls go on', async () => {
    const dir = tmp();
    const wedged = reader(10_000, HANGING_SOURCE);
    // More hung reads than libuv has fs threads (4): none of them is ours.
    const hung = Array.from({ length: 6 }, () => wedged.read({ op: 'stat', path: path.join(dir, 'hang') }).catch(() => 'failed'));
    const healthy = reader();
    const started = Date.now();
    expect(await healthy.read({ op: 'stat', path: dir })).toBe('dir');
    const stats = await Promise.all(Array.from({ length: 8 }, () => fs.promises.stat(dir)));
    expect(stats.every((s) => s.isDirectory())).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(wedged.outstanding).toBe(6);
    wedged.close();
    expect(await Promise.all(hung)).toEqual(Array(6).fill('failed'));
  }, 20_000);

  it('close() rejects what is outstanding and leaves no process', async () => {
    const r = reader(10_000, HANGING_SOURCE);
    const dir = tmp();
    expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    const pid = r.pid!;
    const hung = r.read({ op: 'stat', path: path.join(dir, 'hang') });
    r.close();
    await expect(hung).rejects.toThrow(/closed/);
    expect(await gone(pid)).toBe(true);
    await expect(r.read({ op: 'stat', path: dir })).rejects.toThrow(/closed/);
  }, 20_000);

  describe('with a native helper that does not work out', () => {
    // Stand-ins for the helper, each its own command line: failures are
    // counted per command line, for every reader in this process.
    const helper = (code: string) => [process.execPath, '-e', `${code} // ${Math.random()}`];
    const withHelper = (command: string[], deadlineMs: number) => {
      const r = new ChildProbeReader(deadlineMs, SHARE_READER_SOURCE, undefined, command);
      readers.push(r);
      return r;
    };

    it.each([
      ['exits before it is ready, as one that predates the subcommand does', () => helper('')],
      ['prints something else and exits', () => helper("console.log('{}\\nnull\\n{\"id\":1,\"answer\":\"file\"}')")],
      ['cannot be started', () => [path.join(tmp(), 'wmux-native'), 'path-reader']],
    ])('one that %s: the script answers that same read', async (_, command) => {
      const line = command();
      const dir = tmp();
      const first = withHelper(line, 10_000);
      expect(await first.read({ op: 'stat', path: dir })).toBe('dir');
      expect([first.starts, first.kills]).toEqual([2, 0]);
      // Three failures in a row, and no reader starts it any more.
      for (const starts of [2, 2, 1]) {
        const next = withHelper(line, 10_000);
        expect(await next.read({ op: 'stat', path: dir })).toBe('dir');
        expect(next.starts).toBe(starts);
      }
    }, 30_000);

    it('when the script cannot start either, the read fails and nothing is thrown', async () => {
      const line = helper('');
      const dir = tmp();
      const file = path.join(dir, 'no-program.exe');
      fs.writeFileSync(file, Buffer.from([0, 1, 2, 3]), { mode: 0o755 });
      const r = withHelper(line, 10_000);
      const real = process.execPath;
      try {
        process.execPath = file;
        await expect(r.read({ op: 'stat', path: dir })).rejects.toThrow(/spawn|exited/);
      } finally { process.execPath = real; }
      expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
    }, 30_000);

    it('one that is no program: the script answers that same read', async () => {
      const dir = tmp();
      const file = path.join(dir, 'wmux-native.exe');
      fs.writeFileSync(file, Buffer.from([0, 1, 2, 3]), { mode: 0o755 });
      const r = withHelper([file, 'path-reader'], 10_000);
      expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
      expect(r.kills).toBe(0);
    }, 30_000);

    it('one that hangs before it is ready: killed at the deadline, and the script takes the next read', async () => {
      const line = helper('setInterval(() => {}, 1000)');
      const dir = tmp();
      const r = withHelper(line, 3_000);
      const hung = r.read({ op: 'stat', path: dir });
      const pid = r.pid as number;
      await expect(hung).rejects.toThrow(/no answer within 3000 ms/);
      expect(await gone(pid)).toBe(true);
      expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
      expect([r.starts, r.kills]).toEqual([2, 1]);
    }, 30_000);

    it('one that failed and then works is used again, its failures forgotten', async () => {
      const dir = tmp();
      const works = path.join(dir, 'works');
      const line = helper(`if (!require('fs').existsSync(${JSON.stringify(works)})) process.exit(0); console.log('{"ready":1}'); ${SHARE_READER_SOURCE}`);
      const startsOfNewReader = async () => {
        const r = withHelper(line, 10_000);
        expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
        return r.starts;
      };
      expect([await startsOfNewReader(), await startsOfNewReader()]).toEqual([2, 2]);
      fs.writeFileSync(works, '');
      expect(await startsOfNewReader()).toBe(1);
      fs.rmSync(works);
      expect([await startsOfNewReader(), await startsOfNewReader()]).toEqual([2, 2]);
    }, 60_000);

    it('readers that miss the deadline in one slow moment count once, so the helper is tried again later', async () => {
      const dir = tmp();
      const works = path.join(dir, 'works');
      const used = path.join(dir, 'used');
      // Silent until `works` exists; then ready, and it marks that it ran.
      const line = helper(`const fs0 = require('fs'); if (fs0.existsSync(${JSON.stringify(works)})) { fs0.writeFileSync(${JSON.stringify(used)}, ''); console.log('{"ready":1}'); } ${SHARE_READER_SOURCE}`);
      // Three readers (a host and two WSL distros) in one slow moment: more
      // than the cap of failures had each counted.
      const moment = [0, 1, 2].map(() => withHelper(line, 3_000));
      const reads = await Promise.allSettled(moment.map((r) => r.read({ op: 'stat', path: dir })));
      expect(reads.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
      expect(moment.map((r) => r.kills)).toEqual([1, 1, 1]);
      fs.writeFileSync(works, '');
      const later = withHelper(line, 10_000);
      expect(await later.read({ op: 'stat', path: dir })).toBe('dir');
      expect(later.starts).toBe(1);
      expect(fs.existsSync(used)).toBe(true);
    }, 30_000);

    it('one that is ready and then misses a deadline is still used', async () => {
      const line = helper(`console.log('{"ready":1}'); ${HANGING_SOURCE}`);
      const dir = tmp();
      const r = withHelper(line, 3_000);
      await expect(r.read({ op: 'stat', path: path.join(dir, 'hang') })).rejects.toThrow(/no answer/);
      // The script would answer this one; the helper hangs on it.
      await expect(r.read({ op: 'stat', path: path.join(dir, 'hang') })).rejects.toThrow(/no answer/);
      expect([r.starts, r.kills]).toEqual([2, 2]);
    }, 30_000);
  });

  it('the reader script runs under Electron\'s node too (the daemon\'s and main\'s runtime)', async () => {
    // Since Electron 42, `require('electron')` downloads a missing binary.
    // Look up the installed one without that side effect and skip when there
    // is none (CI installs it with `npx install-electron`).
    let electron: string;
    try {
      const dir = path.dirname(createRequire(__filename).resolve('electron/package.json'));
      electron = path.join(dir, 'dist', fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim());
    } catch { return; }
    if (!fs.existsSync(electron)) return;
    const dir = tmp();
    const child = spawn(electron, ['-e', SHARE_READER_SOURCE], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { out += chunk; if (out.includes('\n')) resolve(out.trim()); });
        child.on('error', reject);
        child.stdin.write(`${JSON.stringify({ id: 1, op: 'stat', path: dir })}\n`);
      });
      expect(JSON.parse(reply)).toEqual({ id: 1, answer: 'dir' });
    } finally {
      child.kill();
    }
  }, 30_000);
});
