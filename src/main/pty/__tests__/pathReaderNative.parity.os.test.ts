// Parity: `wmux-native path-reader` against SHARE_READER_SOURCE under node.
// Every probe goes through both, each behind a real ChildProbeReader, and the
// answers must be the same text. native-hooks.yml runs this on macOS, Windows
// and Linux with the binary it just built.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChildProbeReader, SHARE_READER_SOURCE } from '../shareReader';
import type { Probe, ProbeAnswer } from '../gitContextWatch';

const isWin = process.platform === 'win32';
const exe = isWin ? 'wmux-native.exe' : 'wmux-native';
const NATIVE = [
  process.env.WMUX_NATIVE_HOOKS_BIN,
  path.join(process.cwd(), 'dist', 'native-hooks', exe),
  path.join(process.cwd(), 'core', 'wmux-native', 'target', 'release', exe),
  path.join(process.cwd(), 'core', 'wmux-native', 'target', 'debug', exe),
].find((p): p is string => !!p && fs.existsSync(p)) ?? null;
if (!NATIVE && process.env.WMUX_REQUIRE_NATIVE_HOOKS) throw new Error('path-reader parity: no wmux-native binary (set WMUX_NATIVE_HOOKS_BIN)');

/** The first `count` answers one reader process writes for `lines`, and any other line before them. */
async function raw(file: string, args: readonly string[], lines: string[], count: number): Promise<string[]> {
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  try {
    return await new Promise((resolve, reject) => {
      let out = '';
      child.on('error', reject);
      child.on('exit', () => reject(new Error(`exited after ${out}`)));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        out += chunk;
        if ((out.match(/"answer":.*\n/g) ?? []).length >= count) resolve(out.trim().split('\n'));
      });
      child.stdin.write(`${lines.join('\n')}\n`);
    });
  } finally { child.kill(); }
}

describe.skipIf(!NATIVE)('wmux-native path-reader answers as the script does', () => {
  let dir: string;
  let native: ChildProbeReader;
  let script: ChildProbeReader;
  const at = (...parts: string[]) => path.join(dir, ...parts);

  beforeAll(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-path-reader-')));
    fs.mkdirSync(at('d'));
    fs.writeFileSync(at('HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(at('empty'), '');
    // A BOM, stray and truncated sequences, an encoded surrogate, overlongs, NUL.
    fs.writeFileSync(at('bad-utf8'), Buffer.from('efbbbf61ffe28262f09f98eda080c0af0af09f988000', 'hex'));
    fs.writeFileSync(at('big'), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 31 + (i >> 8)) & 255)));
    fs.writeFileSync(at('한글 é 😀'), 'x');
    fs.symlinkSync(at('d'), at('link-dir'), 'junction');
    fs.symlinkSync(at('nowhere'), at('link-dangling'), 'junction');
    native = new ChildProbeReader(60_000, SHARE_READER_SOURCE, undefined, [NATIVE as string, 'path-reader']);
    script = new ChildProbeReader(60_000, SHARE_READER_SOURCE, undefined, null);
  });

  afterAll(() => {
    // Neither died nor fell back: every answer came from the process named.
    expect([native.starts, script.starts, native.kills, script.kills]).toEqual([1, 1, 0, 0]);
    native.close();
    script.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function both(probe: Probe): Promise<ProbeAnswer> {
    const [a, b] = await Promise.all([native.read(probe), script.read(probe)]);
    expect(a, `native, then node: ${JSON.stringify(probe).slice(0, 300)}`).toBe(b);
    return a;
  }

  /** Every probe of every path, all differences in one failure. */
  async function everyOp(paths: string[]): Promise<void> {
    const differences: string[] = [];
    for (const p of paths) {
      const probes: Probe[] = [
        ...(['stat', 'read', 'realpath', 'open', 'unknown'] as Probe['op'][]).map((op) => ({ op, path: p })),
        ...[undefined, 0, 5, -1, 1.5, 1e300, 199_999, 200_001, Number.MAX_SAFE_INTEGER].map((from) => ({ op: 'tail' as const, path: p, from })),
      ];
      for (const probe of probes) {
        const [a, b] = await Promise.all([native.read(probe), script.read(probe)]);
        if (a !== b) differences.push([JSON.stringify(probe), `native ${JSON.stringify(a)}`, `node ${JSON.stringify(b)}`].map((t) => t.slice(0, 300)).join(' | '));
      }
    }
    expect(differences).toEqual([]);
  }

  it('for files, directories, links and paths that are not there', async () => {
    await everyOp([
      // Nothing another process adds entries to: a tail gives a folder's size.
      '', 'src', 'package.json', path.parse(dir).root, dir, dir + path.sep, `${at('d')}/../HEAD`, `${at('d')}//.//..`,
      at('d'), at('HEAD'), at('HEAD', 'x'), at('nope'), at('nope', 'x'), at('empty'), at('bad-utf8'), at('big'),
      at('한글 é 😀'), at('link-dir'), at('link-dir', '..', 'HEAD'), at('link-dangling'), at('x'.repeat(300)),
      `${dir}/a\0b`, `${dir}/\ud800`,
    ]);
    // The answers the watcher's walk depends on, not only that the two agree.
    expect(await both({ op: 'stat', path: at('d') })).toBe('dir');
    expect(await both({ op: 'stat', path: at('HEAD') })).toBe('file');
    expect(await both({ op: 'stat', path: at('nope') })).toBe('missing');
    expect(await both({ op: 'stat', path: at('HEAD', 'x') })).toBe('missing');
    expect(await both({ op: 'read', path: at('HEAD') })).toBe('ref: refs/heads/main\n');
    expect(await both({ op: 'open', path: at('d') })).toBe('opened');
    expect(await both({ op: 'open', path: at('HEAD') })).toBeNull();
    // Compared with the cwd by the watcher, so the spelling counts.
    expect(await both({ op: 'realpath', path: dir })).toBe(dir);
    expect(await both({ op: 'realpath', path: at('link-dir') })).toBe(at('d'));
  }, 60_000);

  // Sparse where the file system has holes; NTFS would set the space aside.
  it.skipIf(isWin)('refuses to read a file too large for a string, and still reads its tail', async () => {
    fs.writeFileSync(at('huge'), '');
    fs.truncateSync(at('huge'), 3 * 1024 ** 3);
    try {
      expect(await both({ op: 'read', path: at('huge') })).toBeNull();
      await both({ op: 'tail', path: at('huge'), from: 3 * 1024 ** 3 - 5 });
    } finally {
      fs.rmSync(at('huge'));
    }
  }, 60_000);

  it('tail gives the file index Node gives', async () => {
    for (const name of ['HEAD', 'big', 'empty']) {
      const answer = JSON.parse(await both({ op: 'tail', path: at(name), from: 0 }) as string) as { size: number; ino: number };
      const st = fs.statSync(at(name));
      expect(answer).toMatchObject({ size: st.size, ino: st.ino });
    }
  }, 60_000);

  it.skipIf(isWin)('for POSIX links, devices and permissions', async () => {
    fs.symlinkSync('HEAD', at('link-relative'));
    fs.symlinkSync('loop', at('loop'));
    fs.writeFileSync(at('back\\slash "q"\nline'), 'x');
    fs.writeFileSync(at('no-read'), 'x', { mode: 0 });
    fs.mkdirSync(at('no-enter'));
    fs.writeFileSync(at('no-enter', 'x'), 'x');
    fs.chmodSync(at('no-enter'), 0);
    try {
      await everyOp([
        at('link-relative'), at('loop'), at('back\\slash "q"\nline'), at('no-read'), at('no-enter'), at('no-enter', 'x'),
        '/dev/null', `/${'y/'.repeat(1_000)}`, '/etc', dir.toUpperCase(),
      ]);
      expect(await both({ op: 'stat', path: at('loop') })).toBe('error');
      if (process.getuid?.() !== 0) expect(await both({ op: 'stat', path: at('no-enter', 'x') })).toBe('error');
    } finally {
      fs.chmodSync(at('no-enter'), 0o700);
    }
  }, 60_000);

  it.runIf(isWin)('for a path longer than MAX_PATH', async () => {
    const deep = at(...Array.from({ length: 12 }, (_, i) => `${i}`.padEnd(40, 'z')));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'HEAD'), 'ref: refs/heads/deep\n');
    expect(deep.length).toBeGreaterThan(400);
    await everyOp([deep, path.join(deep, 'HEAD'), path.join(deep, 'nope'), deep.replace(/\\/g, '/')]);
    expect(await both({ op: 'realpath', path: deep })).toBe(deep);
    expect(await both({ op: 'read', path: path.join(deep, 'HEAD') })).toBe('ref: refs/heads/deep\n');
    expect(await both({ op: 'stat', path: path.join(deep, 'nope') })).toBe('missing');
  }, 60_000);

  it.runIf(isWin)('for Windows spellings, reserved names and names it refuses', async () => {
    const drive = dir.slice(0, 2);
    const unused = [...'QXYWVU'].map((c) => `${c}:\\`).find((d) => !fs.existsSync(d)) as string;
    await everyOp([
      dir.replace(/\\/g, '/'), dir.toUpperCase(), dir.toLowerCase(), `\\\\?\\${dir}`, `\\\\?\\${dir}\\nope`,
      drive, `${drive}\\`, `${drive}/`, `${drive}\\..\\..`, `${drive}nope`, '\\', '\\nope',
      unused, `${unused}x`,
      at('HEAD.'), at('HEAD '), at('d.'), at('nope.'), at('NUL'), at('CON'), at('HEAD:stream'), 'NUL', 'CON',
      ...['a<b', 'a>b', 'a|b', 'a"b', 'a*b', 'a?b', 'a:b:c', 'a\tb'].map((n) => at(n)),
      `${drive}\\Program Files`, `${drive}\\PROGRA~1`, `${drive}\\Documents and Settings`, `${drive}\\Documents and Settings\\x`,
      `${drive}\\System Volume Information`, `${drive}\\System Volume Information\\x`, `${drive}\\pagefile.sys`,
      `${drive}\\Windows\\System32\\config\\SAM`,
    ]);
    expect(await both({ op: 'realpath', path: dir.toLowerCase() })).toBe(dir);
    expect(await both({ op: 'realpath', path: `\\\\?\\${dir}` })).toBe(dir);
  }, 120_000);

  it.runIf(isWin)('for a folder and a file that refuse to be opened', async () => {
    fs.mkdirSync(at('denied'));
    fs.writeFileSync(at('denied', 'x'), 'x');
    fs.writeFileSync(at('denied-file'), 'x');
    const targets = [at('denied'), at('denied-file')];
    for (const t of targets) execFileSync('icacls', [t, '/deny', '*S-1-1-0:(F)'], { windowsHide: true });
    try {
      await everyOp([...targets, at('denied', 'x'), at('denied', 'nope')]);
    } finally {
      for (const t of targets) execFileSync('icacls', [t, '/remove:d', '*S-1-1-0'], { windowsHide: true });
    }
  }, 60_000);

  // The known difference (path_reader.rs). Neither is "missing", which the
  // watcher would take as proof that there is no repository.
  it.runIf(isWin)('except for a device', async () => {
    const ask = async (probe: Probe) => Promise.all([native, script].map((r) => r.read(probe)));
    expect(await ask({ op: 'stat', path: '\\\\.\\NUL' })).toEqual(['error', 'other']);
    expect(await ask({ op: 'tail', path: '\\\\.\\NUL' })).toEqual([null, '{"size":0,"ino":0,"bytes":""}']);
  }, 60_000);

  it.runIf(isWin)('for UNC paths, a share or a server that is not there included', async () => {
    const share = `\\\\localhost\\${dir[0]}$`;
    const unc = share + dir.slice(2);
    await everyOp([
      share, `${share}\\`, unc, path.join(unc, 'HEAD'), path.join(unc, 'nope'), path.join(unc, 'HEAD', 'x'), unc.replace(/\\/g, '/'),
      `\\\\?\\UNC\\${unc.slice(2)}`, '\\\\localhost', '\\\\localhost\\wmux-no-such-share\\x',
    ]);
    for (const op of ['stat', 'realpath'] as const) await both({ op, path: '\\\\wmux-no-such-host.invalid\\share\\x' });
    // The runner's own administrative share; not every machine serves it.
    if (fs.existsSync(unc)) expect(await both({ op: 'realpath', path: unc })).toBe(unc);
  }, 120_000);

  it('answers one line per request, by id, and skips what is no request', async () => {
    const p = JSON.stringify(dir);
    const requests = [
      `{"op":"stat","path":${p}}`, `{"id":{"a":[1,"é"]},"op":"stat","path":${p}}`, `{"id":3,"path":${p}}`,
      `{"id":4,"op":"tail","path":${p},"from":"x"}`,
    ];
    const noise = ['nonsense', '', 'null', '7', '{"id":1,"op":"stat"}', '{"id":2,"op":"stat","path":5}'];
    const lines = [...noise, ...requests];
    const [ready, ...own] = await raw(NATIVE as string, ['path-reader'], lines, requests.length);
    expect(ready).toBe('{"ready":1}');
    // The script answers what it holds in any order.
    expect(own.sort()).toEqual((await raw(process.execPath, ['-e', SHARE_READER_SOURCE], lines, requests.length)).sort());
  }, 60_000);

  it.skipIf(isWin)('is killed when a read never returns, and the next read works', async () => {
    execFileSync('mkfifo', [at('fifo')]);
    for (const op of ['read', 'tail'] as const) {
      const r = new ChildProbeReader(1_000, SHARE_READER_SOURCE, undefined, [NATIVE as string, 'path-reader']);
      try {
        await r.read({ op: 'stat', path: dir });
        const pid = r.pid as number;
        await expect(r.read({ op, path: at('fifo') })).rejects.toThrow(/no answer within 1000 ms/);
        await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
        expect(await r.read({ op: 'stat', path: dir })).toBe('dir');
        expect([r.kills, r.starts]).toEqual([1, 2]);
      } finally { r.close(); }
    }
  }, 30_000);

  it.skipIf(isWin)('either reader ends with its parent, a stuck read or not', async () => {
    execFileSync('mkfifo', [at('fifo-parent')]);
    for (const [file, args] of [[NATIVE as string, ['path-reader']], [process.execPath, ['-e', SHARE_READER_SOURCE]]] as const) {
      const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'] });
      const exited = new Promise((resolve) => child.once('exit', () => resolve('gone')));
      const answered = new Promise<void>((resolve) => child.stdout.on('data', (d) => { if (String(d).includes('"id":1')) resolve(); }));
      child.stdin.write(`${JSON.stringify({ id: 1, op: 'stat', path: dir })}\n`);
      await answered;
      child.stdin.write(`${JSON.stringify({ id: 2, op: 'read', path: at('fifo-parent') })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      child.stdin.end(); // what the parent's death does
      try {
        expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still there'), 5_000))]), file).toBe('gone');
      } finally { child.kill('SIGKILL'); }
    }
  }, 30_000);
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
