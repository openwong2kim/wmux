import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ComputerError } from '../../../shared/computer/errors';
import { HelperProcess } from '../HelperProcess';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';

const TARGET = { pid: 1, windowId: 'w1' };
const FAKE = path.join(__dirname, 'fixtures', 'fakeHelper.mjs');

const helpers: HelperProcess[] = [];
// The helpers' children. Each log dir (trackedTempDir) is removed after the
// afterEach below has seen every child that may still append to it exit.
const children: ChildProcessWithoutNullStreams[] = [];
/** How long a child ended after its case gets to report its exit. */
const CHILD_EXIT_WAIT_MS = 10_000;

function makeHelper(mode: string, extra: Partial<ConstructorParameters<typeof HelperProcess>[0]> = {}) {
  const logDir = trackedTempDir('wmux-helper-');
  const logFile = path.join(logDir, 'requests.log');
  const spawnChild = extra.spawn ?? ((cmd, args) => spawn(cmd, [...args], { stdio: 'pipe', windowsHide: true }));
  const helper = new HelperProcess({
    command: process.execPath,
    args: [FAKE, mode, logFile],
    helloTimeoutMs: 2_000,
    timeoutFor: () => 1_000,
    ...extra,
    spawn: (cmd, args) => {
      const child = spawnChild(cmd, args);
      children.push(child);
      return child;
    },
  });
  helpers.push(helper);
  // The helper appends while these poll, so a read can land between the
  // append's open (file exists, empty) and its write, or mid-write (Windows
  // AV/fs makes that window wide). Only newline-terminated lines are records;
  // the unterminated tail is dropped.
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1) : []);
  const requests = () => lines(logFile);
  const releases = () => lines(`${logFile}.params`).map((l) => JSON.parse(l) as Record<string, unknown>);
  const configures = () => lines(`${logFile}.configure`).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { helper, requests, releases, configures };
}

async function dispositionOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    return err instanceof ComputerError ? err.disposition : `non-computer error: ${String(err)}`;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (err) {
    return err instanceof ComputerError ? err.code : `non-computer error: ${String(err)}`;
  }
}

async function waitFor(check: () => boolean, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

afterEach(async () => {
  for (const h of helpers.splice(0)) h.dispose();
  // dispose() ends a child only after a grace, and the case is done with them:
  // end any still alive now, and wait (bounded) until each has exited.
  const stuck: string[] = [];
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = new Promise<boolean>((resolve) => { child.once('exit', () => resolve(true)); });
    child.kill();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([exit, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), CHILD_EXIT_WAIT_MS); })]);
    clearTimeout(timer);
    if (!exited) stuck.push(`pid ${child.pid} (${child.spawnargs.join(' ')})`);
  }));
  if (stuck.length > 0) throw new Error(`helper children still running ${CHILD_EXIT_WAIT_MS} ms after their kill: ${stuck.join('; ')}`);
});

describe('HelperProcess', () => {
  it('starts on first request and answers it', async () => {
    const { helper } = makeHelper('ok');
    const caps = await helper.request('capabilities', {});
    expect(caps.actions).toEqual(['click']);
    expect(helper.hello?.helperVersion).toBe('fake');
  });

  it('reads deferForeground from the hello of the helper it starts, without sending a request', async () => {
    const deferring = makeHelper('deferring');
    expect(await deferring.helper.defersForeground()).toBe(true);
    const plain = makeHelper('ok');
    expect(await plain.helper.defersForeground()).toBe(false);
    // No capabilities round trip: the hello alone answers it.
    await deliberateSleep(200, 'negative: no capabilities request reaches either helper');
    expect(deferring.requests()).toEqual([]);
    expect(plain.requests()).toEqual([]);
  });

  it('configures a helper that lists configure right after its hello, before the first request', async () => {
    let overlay = true;
    const { helper, requests, configures } = makeHelper('configurable', { configure: () => ({ overlay }) });
    await helper.request('listApps', {});
    expect(requests()).toEqual(['configure', 'listApps']);
    expect(configures()).toEqual([{ overlay: true }]);
    expect(helper.supports('openApp')).toBe(true);
    // A Settings change reaches the running helper.
    overlay = false;
    await helper.reconfigure();
    expect(configures()).toEqual([{ overlay: true }, { overlay: false }]);
  });

  it('skips configure for a helper whose hello does not list it, and never starts one to configure', async () => {
    const { helper, requests } = makeHelper('ok', { configure: () => ({ overlay: true }) });
    await helper.reconfigure();
    expect(helper.supports('configure')).toBeUndefined();
    expect(requests()).toEqual([]);
    await helper.request('listApps', {});
    await helper.reconfigure();
    expect(requests()).toEqual(['listApps']);
    expect(helper.supports('configure')).toBe(false);
  });

  it('serialises concurrent requests and matches each response', async () => {
    const { helper, requests } = makeHelper('ok');
    const results = await Promise.all([
      helper.request('listApps', {}),
      helper.request('listWindows', {}),
      helper.request('releaseInput', {}),
    ]);
    expect(results.map((r) => (r as unknown as { echo: string }).echo)).toEqual(['listApps', 'listWindows', 'releaseInput']);
    expect(requests()).toEqual(['listApps', 'listWindows', 'releaseInput']);
  });

  it('carries a helper error code through', async () => {
    const { helper } = makeHelper('ok');
    expect(await codeOf(helper.request('fail' as never, {} as never))).toBe('element_stale');
  });

  it('says whether a failed input action may be retried: refused before it was sent, or after', async () => {
    const scroll = (amount: number) => ({ snapshotId: 's', target: TARGET, index: 1, direction: 'down' as const, amount });
    const { helper } = makeHelper('ok');
    expect(await dispositionOf(helper.request('scroll', scroll(1)))).toBe('not_delivered');
    expect(await dispositionOf(helper.request('scroll', scroll(2)))).toBe('delivered_unverified');
    // Observation errors carry none.
    expect(await dispositionOf(helper.request('fail' as never, {} as never))).toBeUndefined();
    // A helper that never started got nothing.
    const refused = makeHelper('ok', {
      verify: async () => { throw new ComputerError('helper_unavailable', 'the computer-use helper failed its code-signature check'); },
    });
    expect(await dispositionOf(refused.helper.request('scroll', scroll(1)))).toBe('not_delivered');
    // One that hung on the request may have sent it. It keeps its timeout
    // code, and it is killed, so it cannot post the input late, after the
    // agent looked and retried.
    const spawned: ChildProcessWithoutNullStreams[] = [];
    const hung = makeHelper('hang', {
      timeoutFor: () => 300,
      spawn: (cmd, args) => {
        const child = spawn(cmd, [...args], { stdio: 'pipe', windowsHide: true });
        spawned.push(child);
        return child;
      },
    });
    const click = hung.helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    const failed = await click.catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ComputerError);
    expect((failed as ComputerError).toPayload()).toMatchObject({ code: 'timeout', disposition: 'delivered_unverified' });
    expect(await waitFor(() => spawned[0].exitCode !== null || spawned[0].signalCode !== null)).toBe(true);
  });

  it('refuses a helper that speaks another protocol version (after one retry)', async () => {
    const { helper } = makeHelper('old');
    expect(await codeOf(helper.request('capabilities', {}))).toBe('helper_incompatible');
  });

  it('gives up on a helper that never says hello', async () => {
    const { helper } = makeHelper('silent', { helloTimeoutMs: 300 });
    expect(await codeOf(helper.request('capabilities', {}))).toBe('helper_unavailable');
  });

  it('verifies the binary before every spawn and never spawns a refused one', async () => {
    const checked: string[] = [];
    let refuse = true;
    const { helper, requests } = makeHelper('ok', {
      verify: async (command) => {
        checked.push(command);
        if (refuse) throw new ComputerError('helper_unavailable', 'the computer-use helper failed its code-signature check');
      },
    });
    expect(await codeOf(helper.request('capabilities', {}))).toBe('helper_unavailable');
    expect(requests()).toEqual([]);
    refuse = false;
    expect(await codeOf(helper.request('capabilities', {}))).toBe('resolved');
    expect(checked).toEqual([process.execPath, process.execPath]);
  });

  it('reports a missing helper binary as unavailable', async () => {
    const helper = new HelperProcess({ command: path.join(os.tmpdir(), 'no-such-helper-binary') });
    helpers.push(helper);
    expect(await codeOf(helper.request('capabilities', {}))).toBe('helper_unavailable');
  });

  it('kills a hung helper on timeout and releases held input at once, without a next request', async () => {
    const { helper, requests } = makeHelper('hang', { timeoutFor: () => 300 });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: ['ctrl'],
    });
    expect(await codeOf(click)).toBe('timeout');
    // A replacement helper is started just to release held input.
    expect(await waitFor(() => requests().length === 2)).toBe(true);
    expect(requests()).toEqual(['click', 'releaseInput']);
    await helper.request('listApps', {});
    expect(requests()).toEqual(['click', 'releaseInput', 'listApps']);
  });

  it('kills a helper that sends garbage', async () => {
    const { helper } = makeHelper('garbage');
    expect(await codeOf(helper.request('listApps', {}))).toBe('internal');
  });

  it('kills a helper that answers a request nobody sent', async () => {
    const { helper } = makeHelper('wrong-id');
    expect(await codeOf(helper.request('listApps', {}))).toBe('internal');
  });

  it('abort fails the in-flight request and the next call starts fresh', async () => {
    const { helper, requests } = makeHelper('hang', { timeoutFor: () => 5_000 });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    // Let the request reach the helper before stopping it.
    expect(await waitFor(() => requests().includes('click'))).toBe(true);
    helper.abort();
    expect(await codeOf(click)).toBe('aborted');
    expect(await waitFor(() => requests().length === 2)).toBe(true);
    expect(requests()).toEqual(['click', 'releaseInput']);
    await helper.request('listApps', {});
    expect(requests()).toEqual(['click', 'releaseInput', 'listApps']);
  });

  it('drops a request queued behind the one in flight when abort runs', async () => {
    const { helper, requests } = makeHelper('hang', { timeoutFor: () => 5_000 });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    const queued = helper.request('type', { snapshotId: 's', target: TARGET, text: 'secret' });
    expect(await waitFor(() => requests().length > 0)).toBe(true);
    helper.abort();
    expect(await codeOf(click)).toBe('aborted');
    expect(await codeOf(queued)).toBe('aborted');
    // The queued type never reaches a helper; only the release does.
    expect(await waitFor(() => requests().length === 2)).toBe(true);
    await deliberateSleep(200, 'negative: the queued type never reaches a helper');
    expect(requests()).toEqual(['click', 'releaseInput']);
  });

  it('asks beforeSend at the request\'s turn in the queue, and never sends one it refuses', async () => {
    const { helper, requests } = makeHelper('ok');
    let allowed = true;
    const first = helper.request('listApps', {});
    const queued = helper.request('type', { snapshotId: 's', target: TARGET, text: 'x' }, () => {
      if (!allowed) throw new ComputerError('front_not_allowed', 'not now');
    });
    allowed = false; // changed while it waits
    await first;
    await expect(queued).rejects.toMatchObject({ code: 'front_not_allowed', disposition: 'not_delivered' });
    await helper.request('listApps', {});
    expect(requests()).toEqual(['listApps', 'listApps']);
  });

  it('decodes a multibyte character split across stdout chunks', async () => {
    const { helper } = makeHelper('split-utf8');
    const { apps } = await helper.request('listApps', {});
    expect(apps[0].name).toBe('메모장');
  });

  it('survives a helper that exits on the first request', async () => {
    const { helper } = makeHelper('exit');
    expect(await codeOf(helper.request('listApps', {}))).toBe('helper_unavailable');
    expect(await codeOf(helper.request('listApps', {}))).toBe('helper_unavailable');
  });

  it('kills an idle helper that ignores stdin EOF', async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const { helper } = makeHelper('deaf', {
      idleExitMs: 50,
      idleKillGraceMs: 50,
      spawn: (cmd, args) => (child = spawn(cmd, [...args], { stdio: 'pipe' })),
    });
    await helper.request('listApps', {});
    const exited = await new Promise<boolean>((resolve) => {
      child?.once('exit', () => resolve(true));
      setTimeout(() => resolve(false), 2_000);
    });
    expect(exited).toBe(true);
  });

  it.each(['win32', 'darwin'] as const)('keeps a helper used while the person was away, and lets it give the front back before it ends (%s)', async (os) => {
    const seen = { sent: [] as number[], killed: false, ended: false };
    const stdout = new PassThrough();
    const say = (o: unknown) => stdout.write(`${JSON.stringify(o)}\n`);
    const helper = new HelperProcess({
      command: 'unused',
      idleExitMs: 20,
      spawn: () => {
        const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stdin = new PassThrough();
        stdin.on('data', (d: Buffer) => { for (const line of String(d).split('\n').filter(Boolean)) seen.sent.push((JSON.parse(line) as { id: number }).id); });
        stdin.on('end', () => { seen.ended = true; });
        Object.assign(emitter, { stdout, stdin, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => { seen.killed = true; return true; } });
        queueMicrotask(() => say({ type: 'hello', protocolVersion: 2, os, helperVersion: 'x', capabilities: { actions: [], modes: [], permissions: {} } }));
        return emitter;
      },
    });
    helpers.push(helper);
    const click = helper.request('click', { snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [], awayMs: 1 });
    expect(await waitFor(() => seen.sent.length === 1)).toBe(true);
    say({ id: seen.sent[0], ok: true, result: { method: 'synthetic', verification: 'unverified' } });
    await click;
    await deliberateSleep(100, 'negative: the idle time passes and the helper stays');
    expect(seen.ended).toBe(false);
    helper.dispose();
    // macOS: the kill is a signal the helper acts on; Windows ends it at once.
    expect(seen.killed).toBe(os === 'darwin');
    expect(await waitFor(() => seen.ended && seen.killed)).toBe(true);
  });

  it('releases held input when a control request gets an invalid or unknown-id reply', async () => {
    for (const mode of ['garbage', 'wrong-id']) {
      const { helper, requests } = makeHelper(mode);
      const click = helper.request('click', {
        snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
      });
      expect(await codeOf(click), mode).toBe('internal');
      expect(await waitFor(() => requests().includes('releaseInput')), mode).toBe(true);
      expect(requests()[0]).toBe('click');
    }
  });

  it('fails input closed while no helper confirms the release, but lets observation through', async () => {
    // The helper says when the background releases are used up. Waiting on
    // that, not on a 3 s poll plus a 200 ms settle, is what makes the count
    // exact: three refused releases each spawn a fresh helper, and on a loaded
    // Windows runner the poll window ran out after the first (expected 1 to be 3).
    let exhausted!: () => void;
    const releasesExhausted = new Promise<void>((resolve) => { exhausted = resolve; });
    const { helper, requests } = makeHelper('hang-norelease', {
      timeoutFor: () => 300,
      log: (message) => { if (message.includes('held input is still not released')) exhausted(); },
    });
    const click = () => helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    expect(await codeOf(click())).toBe('timeout');
    // Background releases are bounded, then the next request retries.
    await releasesExhausted;
    const before = requests().filter((r) => r === 'releaseInput').length;
    expect(before).toBe(3);
    expect(await codeOf(click())).toBe('internal');
    // Two more release attempts, each on a fresh helper, and no second click.
    expect(requests().filter((r) => r === 'releaseInput').length).toBe(before + 2);
    expect(requests().filter((r) => r === 'click')).toHaveLength(1);
    expect(await codeOf(helper.request('listApps', {}))).toBe('resolved');
  });

  it('a second stop during the release kills it and schedules another', async () => {
    const { helper, requests } = makeHelper('hang-releasehang', { timeoutFor: () => 5_000 });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    expect(await waitFor(() => requests().length > 0)).toBe(true);
    helper.abort();
    expect(await codeOf(click)).toBe('aborted');
    expect(await waitFor(() => requests().includes('releaseInput'))).toBe(true);
    helper.abort();
    expect(await waitFor(() => requests().filter((r) => r === 'releaseInput').length === 2)).toBe(true);
  });

  it('dispose mid-input closes stdin first so the helper can release on EOF', async () => {
    const { helper, requests } = makeHelper('eof-release', { timeoutFor: () => 5_000, disposeReleaseGraceMs: 2_000 });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    expect(await waitFor(() => requests().length > 0)).toBe(true);
    helper.dispose();
    expect(await codeOf(click)).toBe('shutting_down');
    expect(await waitFor(() => requests().includes('eof-release'), 2_000)).toBe(true);
    expect(requests()).toEqual(['click', 'eof-release']);
  });

  it('ignores late output from a dead helper: it never touches the replacement\'s request', async () => {
    // Scripted children, so the dead one can still talk after it was replaced.
    const children: Array<{ child: ChildProcessWithoutNullStreams; say: (o: unknown) => void; sent: Array<{ id: number; method: string }>; killed: boolean }> = [];
    const fakeSpawn = () => {
      const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const entry = { child: emitter, say: (o: unknown) => stdout.write(`${JSON.stringify(o)}\n`), sent: [] as Array<{ id: number; method: string }>, killed: false };
      stdin.on('data', (d: Buffer) => { for (const line of String(d).split('\n').filter(Boolean)) entry.sent.push(JSON.parse(line)); });
      Object.assign(emitter, { stdout, stdin, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => { entry.killed = true; return true; } });
      children.push(entry);
      queueMicrotask(() => entry.say({ type: 'hello', protocolVersion: 2, os: 'darwin', helperVersion: 'x', capabilities: { actions: [], modes: [], permissions: {} } }));
      return emitter;
    };
    const helper = new HelperProcess({ command: 'unused', spawn: fakeSpawn, timeoutFor: () => 100 });
    helpers.push(helper);
    const click = helper.request('click', { snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [] });
    expect(await codeOf(click)).toBe('timeout');
    expect(await waitFor(() => children.length === 2 && children[1].sent.length === 1)).toBe(true);
    const [dead, live] = children;
    const release = live.sent[0];
    expect(release.method).toBe('releaseInput');
    // The dead helper answers the live one's id, then sends garbage.
    dead.say({ id: release.id, ok: true, result: { released: true } });
    dead.say({ nonsense: true });
    await deliberateSleep(20, 'negative: the dead helper\'s lines do not kill the live one');
    expect(live.killed).toBe(false);
    live.say({ id: release.id, ok: true, result: { released: true } });
    const apps = helper.request('listApps', {});
    expect(await waitFor(() => live.sent.length === 2)).toBe(true);
    live.say({ id: live.sent[1].id, ok: true, result: { apps: [] } });
    expect(await codeOf(apps)).toBe('resolved');
  });

  it('keeps a dead helper\'s late stderr out of its replacement\'s exit message', async () => {
    const children: Array<{ child: ChildProcessWithoutNullStreams; stderr: PassThrough; say: (o: unknown) => void; sent: Array<{ id: number; method: string }> }> = [];
    const fakeSpawn = () => {
      const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const stderr = new PassThrough();
      const entry = { child: emitter, stderr, say: (o: unknown) => stdout.write(`${JSON.stringify(o)}\n`), sent: [] as Array<{ id: number; method: string }> };
      stdin.on('data', (d: Buffer) => { for (const line of String(d).split('\n').filter(Boolean)) entry.sent.push(JSON.parse(line)); });
      Object.assign(emitter, { stdout, stdin, stderr, exitCode: null, signalCode: null, kill: () => true });
      children.push(entry);
      queueMicrotask(() => entry.say({ type: 'hello', protocolVersion: 2, os: 'darwin', helperVersion: 'x', capabilities: { actions: [], modes: [], permissions: {} } }));
      return emitter;
    };
    const helper = new HelperProcess({ command: 'unused', spawn: fakeSpawn, timeoutFor: () => 100 });
    helpers.push(helper);
    const click = helper.request('click', { snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [] });
    expect(await codeOf(click)).toBe('timeout');
    expect(await waitFor(() => children.length === 2 && children[1].sent.length === 1)).toBe(true);
    const [dead, live] = children;
    live.say({ id: live.sent[0].id, ok: true, result: { released: true } });
    const apps = helper.request('listApps', {});
    expect(await waitFor(() => live.sent.length === 2)).toBe(true);
    // The killed helper writes to stderr after it was replaced.
    dead.stderr.write('stale line from the dead helper\n');
    await deliberateSleep(20, 'negative: stderr from a replaced helper is ignored');
    expect(helper.lastStderr).toBe('');
    (live.child as unknown as EventEmitter).emit('exit', 1, null);
    const err = await apps.catch((e: unknown) => e);
    expect((err as ComputerError).code).toBe('helper_unavailable');
    expect((err as ComputerError).message).not.toContain('stale line');
  });

  it('logs the helper\'s last stderr line on exit but keeps it out of the agent\'s error', async () => {
    const children: Array<{ child: ChildProcessWithoutNullStreams; stderr: PassThrough; say: (o: unknown) => void; sent: Array<{ id: number; method: string }> }> = [];
    const fakeSpawn = () => {
      const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const stderr = new PassThrough();
      const entry = { child: emitter, stderr, say: (o: unknown) => stdout.write(`${JSON.stringify(o)}\n`), sent: [] as Array<{ id: number; method: string }> };
      stdin.on('data', (d: Buffer) => { for (const line of String(d).split('\n').filter(Boolean)) entry.sent.push(JSON.parse(line)); });
      Object.assign(emitter, { stdout, stdin, stderr, exitCode: null, signalCode: null, kill: () => true });
      children.push(entry);
      queueMicrotask(() => entry.say({ type: 'hello', protocolVersion: 2, os: 'darwin', helperVersion: 'x', capabilities: { actions: [], modes: [], permissions: {} } }));
      return emitter;
    };
    const logged: string[] = [];
    const helper = new HelperProcess({ command: 'unused', spawn: fakeSpawn, log: (m) => logged.push(m) });
    helpers.push(helper);
    const apps = helper.request('listApps', {});
    expect(await waitFor(() => children.length === 1 && children[0].sent.length === 1)).toBe(true);
    children[0].stderr.write('fatal: C:\\Users\\me\\secret path\n');
    await deliberateSleep(20, 'not yet converted (#2363): lets the stderr line be read before exit; nothing polled');
    (children[0].child as unknown as EventEmitter).emit('exit', 3, null);
    const err = await apps.catch((e: unknown) => e);
    expect((err as ComputerError).code).toBe('helper_unavailable');
    expect((err as ComputerError).message).toBe('the computer-use helper exited (exit code 3)');
    expect(logged.some((m) => m.includes('secret path'))).toBe(true);
  });

  it('logs the stderr of a helper that dies before its hello', async () => {
    const logged: string[] = [];
    const helper = new HelperProcess({
      command: 'unused',
      log: (m) => logged.push(m),
      spawn: () => {
        const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stderr = new PassThrough();
        Object.assign(emitter, { stdout: new PassThrough(), stdin: new PassThrough(), stderr, exitCode: null, signalCode: null, kill: () => true });
        setTimeout(() => {
          stderr.write('[computer-use] refusing to run elevated\n');
          setTimeout(() => (emitter as unknown as EventEmitter).emit('exit', 72, null), 10);
        }, 0);
        return emitter;
      },
    });
    helpers.push(helper);
    expect(await codeOf(helper.request('listApps', {}))).toBe('helper_unavailable');
    expect(logged.some((m) => m.includes('refusing to run elevated'))).toBe(true);
  });

  it('a request queued while defersForeground() starts the helper waits for its configure', async () => {
    // defersForeground() starts the helper outside the request queue. The
    // helper is `running` from its hello on, but its configure is still in
    // flight: a queued request written then would replace that pending request
    // and leave the start unsettled for good.
    const sent: Array<{ id: number; method: string }> = [];
    let say: (o: unknown) => void = () => undefined;
    const helper = new HelperProcess({
      command: 'unused',
      configure: () => ({ overlay: true }),
      spawn: () => {
        const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stdout = new PassThrough();
        const stdin = new PassThrough();
        stdin.on('data', (d: Buffer) => { for (const line of String(d).split('\n').filter(Boolean)) sent.push(JSON.parse(line)); });
        Object.assign(emitter, { stdout, stdin, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true });
        say = (o) => stdout.write(`${JSON.stringify(o)}\n`);
        queueMicrotask(() => say({ type: 'hello', protocolVersion: 2, os: 'darwin', helperVersion: 'x', capabilities: { actions: ['configure'], modes: [], permissions: {} } }));
        return emitter;
      },
    });
    helpers.push(helper);
    const defers = helper.defersForeground();
    expect(await waitFor(() => sent.length === 1)).toBe(true);
    expect(sent[0].method).toBe('configure');
    const apps = helper.request('listApps', {});
    await deliberateSleep(20, 'proves a negative: nothing else may be written while configure is unanswered');
    expect(sent.map((r) => r.method)).toEqual(['configure']);
    say({ id: sent[0].id, ok: true, result: {} });
    expect(await defers).toBe(false);
    expect(await waitFor(() => sent.length === 2)).toBe(true);
    expect(sent[1].method).toBe('listApps');
    say({ id: sent[1].id, ok: true, result: { apps: [] } });
    expect(await apps).toEqual({ apps: [] });
  });

  it('a dispose during the start-up configure reports shutting_down', async () => {
    let child: { say: (o: unknown) => void } | undefined;
    const helper = new HelperProcess({
      command: 'unused',
      configure: () => ({ overlay: true }),
      spawn: () => {
        const emitter = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stdout = new PassThrough();
        Object.assign(emitter, { stdout, stdin: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => true });
        child = { say: (o) => stdout.write(`${JSON.stringify(o)}\n`) };
        queueMicrotask(() => child?.say({ type: 'hello', protocolVersion: 2, os: 'darwin', helperVersion: 'x', capabilities: { actions: ['configure'], modes: [], permissions: {} } }));
        return emitter;
      },
    });
    helpers.push(helper);
    const apps = helper.request('listApps', {});
    // The configure request is in flight (never answered) when dispose runs.
    await deliberateSleep(20, 'not yet converted (#2363): lets the configure request go out before dispose; nothing polled');
    helper.dispose();
    expect(await codeOf(apps)).toBe('shutting_down');
  });

  it('names exactly what the cut-off request sent in the release, never a blanket key list', async () => {
    const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [];
    const hotkey = makeHelper('hang', { timeoutFor: () => 200 });
    cases.push(['hotkey', () => hotkey.helper.request('hotkey', { snapshotId: 's', target: TARGET, modifiers: ['ctrl', 'shift'], key: 't' }), { keys: ['t'], modifiers: ['ctrl', 'shift'] }]);
    const press = makeHelper('hang', { timeoutFor: () => 200 });
    cases.push(['pressKey', () => press.helper.request('pressKey', { snapshotId: 's', target: TARGET, key: 'Enter', repeat: 1 }), { keys: ['Enter'] }]);
    const click = makeHelper('hang', { timeoutFor: () => 200 });
    cases.push(['click', () => click.helper.request('click', { snapshotId: 's', target: TARGET, index: 1, button: 'right', clickCount: 1, modifiers: ['alt'] }), { modifiers: ['alt'], buttons: ['right'] }]);
    const helpersByCase = [hotkey, press, click];
    for (const [i, [name, run, expected]] of cases.entries()) {
      expect(await codeOf(run()), name).toBe('timeout');
      expect(await waitFor(() => helpersByCase[i].releases().length === 1), name).toBe(true);
      expect(helpersByCase[i].releases()[0], name).toEqual(expected);
    }
  });

  it('a release cut off by a second stop carries the same keys to the next one', async () => {
    const { helper, requests, releases } = makeHelper('hang-releasehang', { timeoutFor: () => 5_000 });
    const hk = helper.request('hotkey', { snapshotId: 's', target: TARGET, modifiers: ['meta'], key: 's' });
    expect(await waitFor(() => requests().length > 0)).toBe(true);
    helper.abort();
    expect(await codeOf(hk)).toBe('aborted');
    expect(await waitFor(() => releases().length === 1)).toBe(true);
    helper.abort();
    expect(await waitFor(() => releases().length === 2)).toBe(true);
    expect(releases()).toEqual([{ keys: ['s'], modifiers: ['meta'] }, { keys: ['s'], modifiers: ['meta'] }]);
  });

  it('starts no helper to release input once disposed', async () => {
    let spawns = 0;
    const { helper, requests } = makeHelper('hang', {
      timeoutFor: () => 5_000,
      spawn: (cmd, args) => { spawns += 1; return spawn(cmd, [...args], { stdio: 'pipe' }); },
    });
    const click = helper.request('click', {
      snapshotId: 's', target: TARGET, index: 1, button: 'left', clickCount: 1, modifiers: [],
    });
    expect(await waitFor(() => requests().length > 0)).toBe(true);
    helper.dispose();
    helper.abort();
    expect(await codeOf(click)).toBe('shutting_down');
    await deliberateSleep(300, 'negative: no respawn after dispose');
    expect(spawns).toBe(1);
    expect(requests()).toEqual(['click']);
  });

  it('kills a helper that was still starting when dispose ran', async () => {
    let child: ChildProcessWithoutNullStreams | undefined;
    // 'silent' never says hello, so the helper is certainly still starting.
    const { helper } = makeHelper('silent', {
      helloTimeoutMs: 10_000,
      spawn: (cmd, args) => (child = spawn(cmd, [...args], { stdio: 'pipe' })),
    });
    const pending = helper.request('listApps', {});
    await waitFor(() => child !== undefined);
    helper.dispose();
    expect(await codeOf(pending)).toBe('shutting_down');
    expect(await waitFor(() => child?.exitCode !== null || child?.signalCode !== null)).toBe(true);
    expect(helper.hello).toBeNull();
  });

  it('refuses work after dispose', async () => {
    const { helper } = makeHelper('ok');
    helper.dispose();
    expect(await codeOf(helper.request('listApps', {}))).toBe('shutting_down');
  });
});
