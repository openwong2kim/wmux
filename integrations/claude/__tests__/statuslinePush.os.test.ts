// The statusline script pushes Claude Code's `rate_limits` to the running wmux
// app over the main pipe (`usage.rateLimits`) AFTER it has written its line.
// The contract that matters most is what it must never do: change stdout,
// change the exit code, write to stderr, or hang — with wmux down, with no
// token, or with a pipe that never answers. Spawned exactly the way Claude
// Code runs it, with a fully scrubbed env so nothing can reach a real wmux.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const SCRIPT = fileURLToPath(new URL('../bin/wmux-statusline.mjs', import.meta.url));
const SUFFIX = '-statusline-push-test';
const RESET = Math.floor(Date.now() / 1000) + 3 * 3600;

let root: string;
let home: string;
let tmp: string;
/** The running case's signal, aborted when it times out (see waitFor). */
let caseSignal: AbortSignal | undefined;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsp-'));
  tmp = path.join(root, 't');
  fs.mkdirSync(tmp);
});

// Each test gets its own home. A detached `--push` child outlives the test that
// spawned it and can still write its state record (tmp file, then rename) after
// the next test has started; sharing one state dir made that test's cleanup
// fail with ENOTEMPTY and could leak the stale record into its assertions. The
// child's home is fixed by its env at spawn, so a late write lands in the old
// test's directory.
beforeEach((ctx) => {
  home = fs.mkdtempSync(path.join(root, 'h-'));
  caseSignal = ctx.signal;
});

afterAll(() => {
  // Best effort: the last test's push child may still be writing.
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch { /* temp dir, left for the OS */ }
});

function input(fivePct: number): Record<string, unknown> {
  return {
    model: { display_name: 'Opus 4.8' },
    rate_limits: {
      five_hour: { used_percentage: fivePct, resets_at: RESET },
      seven_day: { used_percentage: 20, resets_at: RESET + 86_400 },
    },
  };
}

function scrubbedEnv(socketPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('WMUX_') || k.startsWith('CLAUDE') || k.startsWith('ANTHROPIC')) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    WMUX_DATA_SUFFIX: SUFFIX,
    WMUX_SOCKET_PATH: socketPath,
    WMUX_PTY_ID: 'pty-test',
    ...extra,
  };
}

interface Run { stdout: string; stderr: string; code: number | null; ms: number }

function run(stdin: Record<string, unknown>, socketPath: string, extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [SCRIPT], { env: scrubbedEnv(socketPath, extra), cwd: root });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const kill = setTimeout(() => child.kill(), 10_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(kill);
      resolve({ stdout, stderr, code, ms: Date.now() - started });
    });
    child.stdin.end(JSON.stringify(stdin));
  });
}

function socketPathFor(name: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\wmux${SUFFIX}-${name}-${process.pid}`
    : path.join(root, `${name}.sock`);
}

const stateDir = (): string => path.join(home, `.wmux${SUFFIX}`, 'statusline-push');

function writeToken(): void {
  fs.writeFileSync(path.join(home, `.wmux${SUFFIX}-auth-token`), 'test-token\n');
}

function removeToken(): void {
  fs.rmSync(path.join(home, `.wmux${SUFFIX}-auth-token`), { force: true });
}

function clearState(): void {
  fs.rmSync(stateDir(), { recursive: true, force: true });
}

function readStates(): Array<{ sig: string; ok: boolean; at: number }> {
  if (!fs.existsSync(stateDir())) return [];
  return fs.readdirSync(stateDir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(stateDir(), f), 'utf8')) as { sig: string; ok: boolean; at: number });
}

/**
 * Wait for what the detached push child does (a request reaching the fake
 * main, the state file it writes when done). It has no deadline of its own:
 * the old 3 s cap was shorter than the case's own budget, and on
 * windows-latest a detached `node --push` child (spawn + module load) can
 * take most of that, so the helper threw "timed out waiting" while the child
 * was still on its way. The case timeout is the bound, and it names the case.
 */
async function waitFor(cond: () => boolean): Promise<void> {
  // Taken on entry: a case that timed out stops here, never polls on into the next one.
  const signal = caseSignal;
  while (!cond()) {
    signal?.throwIfAborted();
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * The push child is done writing: after the request it records the outcome and
 * then writes the prune marker, the last file it creates. The fake main has
 * the request before either, so clearing the state dir on the request alone
 * races those writes (rmdir then fails with ENOTEMPTY). The dir is taken when
 * the wait starts, so the poll stays on this case's home.
 */
const pushWritten = (dir: string) => (): boolean => fs.existsSync(path.join(dir, '.pruned'));

/** A fake main pipe answering every request with `result`. */
async function fakeMain(pipe: string, result: unknown): Promise<{ received: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const received: Array<Record<string, unknown>> = [];
  const server = net.createServer((sock) => {
    let buf = '';
    // A push child that hit its own time cap has already hung up; the reply's
    // EPIPE is expected then and must not surface as an unhandled error.
    sock.on('error', () => { /* expected, see above */ });
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      received.push(req);
      sock.end(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
    });
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  return { received, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Give a detached push child time to finish (it caps itself at 300 ms). */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 600));

describe('statusline live-usage push', () => {
  it('a WSL pane\'s statusline (Windows node): its Linux config dir goes as is, with the token of this side\'s home, and names its account', async () => {
    clearState();
    writeToken();
    const folder = 'C:\\Users\\me\\.wmux\\accounts\\claude-b';
    const key = createHash('sha256').update(path.win32.normalize(folder).toLowerCase()).digest('hex').slice(0, 16);
    fs.mkdirSync(path.join(home, '.wmux'), { recursive: true });
    fs.writeFileSync(path.join(home, '.wmux', 'accounts.json'), JSON.stringify({ accounts: [{ id: 'b', name: 'Work', vendor: 'claude', configDir: folder }] }));
    const linuxHome = `/home/me/.wmux/accounts/claude-${key}`;
    const pipe = socketPathFor('wsl');
    const main = await fakeMain(pipe, { ok: true, applied: true });
    try {
      // CLAUDE_CONFIG_DIR is the interop side's own (a Windows folder): ignored for the WSL one.
      const r = await run(input(42), pipe, { WMUX_STATUSLINE_CONFIG_DIR: `d:${linuxHome}`, CLAUDE_CONFIG_DIR: folder });
      expect(r).toMatchObject({ code: 0, stderr: '' });
      expect(r.stdout).toContain('Work');
      await waitFor(() => main.received.length > 0);
      expect(main.received[0]).toMatchObject({ method: 'usage.rateLimits', token: 'test-token', params: { configDir: linuxHome, ptyId: 'pty-test' } });
      await waitFor(pushWritten(stateDir()));
      // Unset in the distro: reported as unset, never as the Windows default.
      clearState();
      await run(input(43), pipe, { WMUX_STATUSLINE_CONFIG_DIR: 'none', CLAUDE_CONFIG_DIR: folder });
      await waitFor(() => main.received.length > 1);
      expect(main.received[1]).toMatchObject({ params: { configDir: null } });
      await waitFor(pushWritten(stateDir()));
      // Anything but an absolute dir is no account home, never the Windows folder.
      clearState();
      await run(input(44), pipe, { WMUX_STATUSLINE_CONFIG_DIR: 'd:.claude-work', CLAUDE_CONFIG_DIR: folder });
      await waitFor(() => main.received.length > 2);
      expect(main.received[2]).toMatchObject({ params: { configDir: null } });
    } finally {
      await main.close();
    }
  });

  it('no token: same stdout, exit 0, silent stderr, nothing written', async () => {
    clearState();
    removeToken();
    const r = await run(input(10), socketPathFor('absent'));
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toContain('5h 10%');
    await settle();
    expect(fs.existsSync(stateDir())).toBe(false);
  });

  it('main down: stdout identical to the no-token run, exit 0, nothing recorded as delivered', async () => {
    clearState();
    removeToken();
    const baseline = await run(input(11), socketPathFor('absent'));
    writeToken();
    const down = await run(input(11), socketPathFor('absent'));
    expect(down).toMatchObject({ code: 0, stderr: '', stdout: baseline.stdout });
    await settle();
    expect(readStates().every((s) => !s.ok)).toBe(true);
  });

  it('delivers one request per changed sample; unchanged is not re-sent', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('live');
    const main = await fakeMain(pipe, { ok: true, applied: true });
    try {
      const first = await run(input(30.5), pipe);
      expect(first).toMatchObject({ code: 0, stderr: '' });
      await waitFor(() => readStates().some((s) => s.ok));
      expect(main.received).toHaveLength(1);
      expect(main.received[0]).toMatchObject({
        method: 'usage.rateLimits',
        token: 'test-token',
        params: {
          configDir: null,
          ptyId: 'pty-test',
          rateLimits: {
            five_hour: { pct: 30.5, resets_at: RESET },
            seven_day: { pct: 20, resets_at: RESET + 86_400 },
          },
        },
      });
      // #1111: an envelope-less push is refused once the grandfather lane
      // closes; this name is what the enforcer's statusline lane recognises.
      expect(main.received[0]).toHaveProperty('clientName', 'wmux-statusline');

      await run(input(30.5), pipe); // unchanged → nothing sent
      await settle();
      expect(main.received).toHaveLength(1);
      await run(input(31), pipe);   // changed → sent
      await waitFor(() => main.received.length === 2);
    } finally {
      await main.close();
    }
  });

  it('prunes a closed pane\'s state after 7 days, at most once an hour', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('prune');
    const main = await fakeMain(pipe, { ok: true, applied: true });
    const plant = (name: string, ageMs: number): string => {
      fs.mkdirSync(stateDir(), { recursive: true });
      const file = path.join(stateDir(), name);
      fs.writeFileSync(file, JSON.stringify({ sig: 'x', ok: true, at: 0 }));
      const t = (Date.now() - ageMs) / 1000;
      fs.utimesSync(file, t, t);
      return file;
    };
    const day = 24 * 60 * 60_000;
    try {
      const stale = plant('stale.json', 8 * day);
      const recent = plant('recent.json', 6 * day);
      await run(input(30.5), pipe);
      await waitFor(() => !fs.existsSync(stale));
      expect(fs.existsSync(recent)).toBe(true);
      // Within the hour, nothing more is pruned.
      const later = plant('later.json', 8 * day);
      await run(input(31), pipe, { WMUX_PTY_ID: 'pty-prune-2' });
      await waitFor(() => main.received.length === 2);
      // The second push's own state is written just before its prune would run.
      await waitFor(() => readStates().some((s) => s.ok && s.sig.includes('"pct":31')));
      await settle();
      expect(fs.existsSync(later)).toBe(true);
    } finally {
      await main.close();
    }
  });

  it('a second pane on the same config dir pushes its own first sample', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('panes');
    const main = await fakeMain(pipe, { ok: true, applied: true });
    try {
      await run(input(30.5), pipe);
      await waitFor(() => readStates().some((s) => s.ok));
      await run(input(30.5), pipe, { WMUX_PTY_ID: 'pty-other' });
      await waitFor(() => main.received.length === 2);
      expect(main.received.map((r) => (r.params as { ptyId?: string }).ptyId)).toEqual(['pty-test', 'pty-other']);
    } finally {
      await main.close();
    }
  });

  it('an accepted sample is re-sent unchanged once the record is 10 minutes old', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('resend');
    const main = await fakeMain(pipe, { ok: true, applied: true });
    try {
      await run(input(44), pipe);
      await waitFor(() => readStates().some((s) => s.ok));
      const [file] = fs.readdirSync(stateDir()).filter((f) => f.endsWith('.json'));
      const rec = JSON.parse(fs.readFileSync(path.join(stateDir(), file), 'utf8')) as { at: number };
      fs.writeFileSync(path.join(stateDir(), file), JSON.stringify({ ...rec, at: Date.now() - 11 * 60_000 }));
      await run(input(44), pipe);
      await waitFor(() => main.received.length === 2);
    } finally {
      await main.close();
    }
  });

  it.each([
    ['not applied', { ok: false, reason: 'not-applied' }],
    ['unknown account', { ok: false, reason: 'unknown-account' }],
    ['legacy bare ok', { ok: true }],
  ])('a %s answer is not recorded as delivered', async (_label, result) => {
    clearState();
    writeToken();
    const pipe = socketPathFor('reject');
    const main = await fakeMain(pipe, result);
    try {
      await run(input(50), pipe);
      await waitFor(() => main.received.length === 1);
      await settle();
      const states = readStates();
      expect(states).toHaveLength(1);
      expect(states[0].ok).toBe(false);
    } finally {
      await main.close();
    }
  });

  it('resolves a relative CLAUDE_CONFIG_DIR and keeps state owner-only', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('abs');
    const main = await fakeMain(pipe, { ok: false, reason: 'unknown-account' });
    try {
      await run(input(51), pipe, { CLAUDE_CONFIG_DIR: 'rel-profile' });
      await waitFor(() => main.received.length === 1);
      const params = main.received[0].params as { configDir: string };
      expect(path.isAbsolute(params.configDir)).toBe(true);
      expect(params.configDir.endsWith('rel-profile')).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(stateDir()).mode & 0o777).toBe(0o700);
      }
    } finally {
      await main.close();
    }
  });

  it('a pipe that never answers does not hold the statusline process', async () => {
    clearState();
    writeToken();
    const pipe = socketPathFor('mute');
    const sockets = new Set<net.Socket>();
    let closed = 0;
    const server = net.createServer((sock) => {
      sockets.add(sock);
      // Flowing, so the child's hang-up is read and 'close' fires.
      sock.resume();
      sock.on('close', () => { closed += 1; });
    });
    await new Promise<void>((r) => server.listen(pipe, r));
    try {
      removeToken();
      const baseline = await run(input(40), socketPathFor('absent'));
      writeToken();
      clearState();
      const r = await run(input(40), pipe);
      expect(r).toMatchObject({ code: 0, stderr: '', stdout: baseline.stdout });
      // The push runs in a detached child that gives up after its 300 ms wait
      // and drops the connection. Had the statusline waited for it, that drop
      // would have landed before the statusline exited. Ordering, not a
      // wall-clock budget: a loaded Windows runner spent 298 ms on the spawn
      // alone, so a timing margin under the 300 ms wait cannot tell the two apart.
      expect(closed).toBe(0);
      await waitFor(() => sockets.size === 1);
      await waitFor(() => closed === 1);
    } finally {
      await settle();
      for (const sk of sockets) sk.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
