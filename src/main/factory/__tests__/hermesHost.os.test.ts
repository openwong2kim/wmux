import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HermesHost } from '../hermesHost';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { hermesRoot, type HermesRun } from '../hermesEngine';

// The gateway of wmux's Hermes home: a gateway wmux did not see start is
// restarted before a bot attaches; on quit only a gateway wmux started is
// stopped, by Hermes's own stop and then its PID.
describe('HermesHost gateway', () => {
  let dir: string;
  let alive: Set<number>;
  let calls: string[][];
  let killed: number[];
  let stopWorks: boolean;
  let liveCommand: string;
  /** The commit R's dependencies were built for. */
  let prepared: string;
  /** The release of the install behind `hermes`. */
  let version: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-host-'));
    alive = new Set();
    calls = [];
    killed = [];
    stopWorks = true;
    version = '0.22.5';
    prepared = 'c1';
    liveCommand = '/opt/hermes/venv/bin/python -m hermes_cli.main --profile default gateway run --quiet --idle-exit';
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeGateway = (pid: number, argv = ['python', '-m', 'hermes_cli.main', 'gateway', 'run', '--quiet', '--idle-exit'], startTime?: number): void => {
    const root = hermesRoot(dir);
    // R holds the dependencies of INSTALL.
    fs.mkdirSync(path.join(root, 'installs', INSTALL.key), { recursive: true });
    fs.writeFileSync(path.join(root, 'installs', INSTALL.key, 'facts.json'), '{}');
    fs.writeFileSync(path.join(root, '.wmux-prepared.json'), JSON.stringify({ checkout: INSTALL.checkout, commit: prepared, extras: 'acp mcp' }));
    fs.writeFileSync(path.join(root, 'gateway_state.json'), JSON.stringify({ pid, argv, hermes_home: root, platforms: {}, ...(startTime ? { start_time: startTime } : {}) }));
    alive.add(pid);
  };
  const INSTALL = { checkout: '/opt/hermes', commit: 'c1', key: '0123456789abcdef', recordHome: '/opt' };
  const host = (opts: { platform?: NodeJS.Platform; createdAt?: number } = {}): HermesHost => {
    const run: HermesRun = async (_exe, args) => {
      calls.push(args);
      if (args[0] === 'gateway' && args[1] === 'stop' && stopWorks) alive.clear();
      return { code: 0, stdout: '', stderr: '' };
    };
    return new HermesHost({
      wmuxDir: () => dir,
      resolveExe: () => '/bin/hermes',
      readInstall: () => ({ ok: true, install: { ...INSTALL, version } }),
      run,
      pidAlive: (pid) => alive.has(pid),
      // Windows: no environment to read, only the command line and creation time.
      processInfo: async (pid) => (!alive.has(pid) ? null
        : opts.platform === 'win32' ? { command: liveCommand, createdAt: opts.createdAt } : { command: liveCommand, hermesHome: hermesRoot(dir) }),
      ...(opts.platform ? { platform: opts.platform } : {}),
      kill: (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
      log: () => undefined,
    });
  };
  const stops = (): number => calls.filter((a) => a[0] === 'gateway' && a[1] === 'stop').length;

  it('restarts a gateway wmux did not start, or one that will not idle out, and keeps its own', async () => {
    writeGateway(101);
    const h = host();
    await h.ensureOwnGateway();
    expect(stops()).toBe(1);

    writeGateway(102);
    h.markOwned();
    await h.ensureOwnGateway();
    expect(stops()).toBe(1);

    writeGateway(103, ['python', '-m', 'hermes_cli.main', 'gateway', 'run']);
    h.markOwned();
    await h.ensureOwnGateway();
    expect(stops()).toBe(2);

    // One wmux started, still on the release before an update: replaced once no bot uses it.
    writeGateway(105);
    const root = hermesRoot(dir);
    const state = JSON.parse(fs.readFileSync(path.join(root, 'gateway_state.json'), 'utf8')) as object;
    fs.writeFileSync(path.join(root, 'gateway_state.json'), JSON.stringify({ ...state, code_sha: 'c1' }));
    h.markOwned();
    await h.ensureOwnGateway('c1');
    expect(stops()).toBe(2);
    await h.ensureOwnGateway('c2');
    expect(stops()).toBe(3);

    // Bots attached to one on the release before: waited for while one is in a turn, then let go.
    const updated = host();
    let busy = true;
    const released: string[] = [];
    const bot = (name: string, inTurn: () => boolean) => updated.register({ agentLive: () => !released.includes(name), agentBusy: inTurn, releaseAgent: () => { released.push(name); } } as never);
    bot('a', () => busy);
    bot('b', () => false);
    writeGateway(106);
    fs.writeFileSync(path.join(root, 'gateway_state.json'), JSON.stringify({ ...state, pid: 106, code_sha: 'c1' }));
    expect(await updated.ensureOwnGateway('c2')).toBe('in-turn');
    expect([stops(), released]).toEqual([3, []]);
    busy = false;
    expect(await updated.ensureOwnGateway('c2')).toBe('ok');
    expect([stops(), released]).toEqual([4, ['a', 'b']]);

    // One started before the optional packages were added is replaced too.
    const added = host();
    writeGateway(107);
    added.markOwned();
    (added as unknown as { preparer: { optionalAt: number } }).preparer.optionalAt = Date.now() + 1_000;
    await added.ensureOwnGateway();
    expect(stops()).toBe(5);

    // A bot's agent attached: its gateway is in use and kept.
    const other = host();
    other.register({ agentLive: () => true } as never);
    writeGateway(104);
    await other.ensureOwnGateway();
    expect(stops()).toBe(5);
  });

  it('says a stopped gateway is still there until its process is gone, or was another program\'s all along', async () => {
    const h = host() as unknown as { ensureOwnGateway(c?: string): Promise<string>; stopGateway(ms?: number, quit?: boolean): Promise<boolean>; deps: { kill: (pid: number, hard: boolean) => void; processInfo: () => Promise<unknown> } };
    const stop = h.stopGateway.bind(h);
    h.stopGateway = (_ms, quit) => stop(300, quit);
    // It ignores Hermes's stop and the first signal: asked once, and ended the hard way only after 30 s.
    const signals: boolean[] = [];
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    h.deps.kill = (pid, hard) => { signals.push(hard); if (hard) alive.delete(pid); };
    stopWorks = false;
    writeGateway(110);
    expect([await h.ensureOwnGateway(), stops(), signals]).toEqual(['stopping', 1, [false]]);
    // Its state file goes first: it is still remembered.
    fs.rmSync(path.join(hermesRoot(dir), 'gateway_state.json'));
    now += 29_000;
    expect([await h.ensureOwnGateway(), stops(), signals]).toEqual(['stopping', 1, [false]]);
    // Never at quit, however long it takes.
    now += 60_000;
    expect([await stop(300, true), signals]).toEqual([false, [false]]);
    expect([await h.ensureOwnGateway(), stops(), signals]).toEqual(['ok', 1, [false, true]]);
    clock.mockRestore();
    // Not told for certain what runs there: never signalled, and bots wait for a few checks only.
    writeGateway(111);
    h.deps.processInfo = async () => null;
    expect([await h.ensureOwnGateway(), await h.ensureOwnGateway(), await h.ensureOwnGateway(), await h.ensureOwnGateway()]).toEqual(['stopping', 'stopping', 'ok', 'ok']);
    // A gateway that starts later is asked to stop as any other.
    const before = stops();
    writeGateway(113);
    expect([await h.stopGateway(), stops()]).toEqual([false, before + 1]);
    alive.delete(111);
    alive.delete(113);
    // Another program has the PID, also when the state file names another home.
    writeGateway(112);
    h.deps.processInfo = async () => ({ command: '/usr/bin/vim notes' });
    expect(await h.ensureOwnGateway()).toBe('ok');
    const file = path.join(hermesRoot(dir), 'gateway_state.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), hermes_home: '/moved/hermes' }));
    expect(await h.ensureOwnGateway()).toBe('ok');
    expect(signals).toHaveLength(2);
  });

  it('tries the optional packages again when no bot is in a turn, letting waiting agents go first', async () => {
    vi.useFakeTimers();
    try {
      const h = host() as unknown as { register(a: never): void; retryOptionalIn(ms: number): void; readiness: () => Promise<unknown>; preparer: { retryOptional(): void } };
      const checked = vi.spyOn(h, 'readiness').mockResolvedValue({ ready: true });
      const retried = vi.spyOn(h.preparer, 'retryOptional');
      let busy = true;
      let live = true;
      h.register({ agentLive: () => live, agentBusy: () => busy, releaseAgent: () => { live = false; } } as never);
      h.retryOptionalIn(1_000);
      vi.advanceTimersByTime(1_000);
      expect([live, retried.mock.calls.length]).toEqual([true, 0]);
      busy = false;
      vi.advanceTimersByTime(60_000);
      expect([retried.mock.calls.length, checked.mock.calls.length]).toEqual([1, 1]);
      // The install itself lets the waiting agents go.
      (h as unknown as { preparer: { opts: { onStart: () => void } } }).preparer.opts.onStart();
      expect(live).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes old copies of Hermes\'s packages only while no agent and no gateway runs', async () => {
    const h = host() as unknown as { register(x: never): void; removeOldCopies(i: unknown): void };
    writeGateway(109);
    const state = path.join(hermesRoot(dir), 'installs', INSTALL.key);
    const copies = ['a', 'b'].map((n) => path.join(state, 'environments', n.repeat(32)));
    const make = () => copies.forEach((c) => fs.mkdirSync(path.join(c, 'venv'), { recursive: true }));
    make();
    fs.writeFileSync(path.join(state, 'facts.json'), JSON.stringify({ packages: { venv: { environment: path.join(copies[0], 'venv') } } }));
    (h as unknown as { preparer: { built: Set<string> } }).preparer.built.add('b'.repeat(32));
    let live = true;
    let leaving = false;
    h.register({ agentLive: () => live, agentLeaving: () => leaving, agentBusy: () => false } as never);
    alive.delete(109);
    h.removeOldCopies(INSTALL);
    live = false;
    alive.add(109);
    h.removeOldCopies(INSTALL);
    alive.delete(109);
    // One that was let go, still exiting.
    leaving = true;
    h.removeOldCopies(INSTALL);
    leaving = false;
    await deliberateSleep(100, 'a negative check: nothing is removed');
    expect(copies.map((c) => fs.existsSync(c))).toEqual([true, true]);
    h.removeOldCopies(INSTALL);
    await vi.waitFor(() => expect(fs.existsSync(copies[1])).toBe(false), { timeout: 5_000 });
    expect(fs.existsSync(copies[0])).toBe(true);
  });

  it('an install that is due lets the agents that wait for a message go at every look, never one in a turn', () => {
    const h = host() as unknown as { register(x: never): void; checkAgainSoon(): void; stopping: boolean; dueTimer?: NodeJS.Timeout };
    const agent = (busy: boolean) => {
      const a = { live: true, busy, agentLive: () => a.live, agentBusy: () => a.busy, releaseAgent: () => { a.live = false; } };
      h.register(a as never);
      return a;
    };
    const inTurn = agent(true);
    const idle = agent(false);
    h.checkAgainSoon();
    expect([inTurn.live, idle.live]).toEqual([true, false]);
    // The turn ends and another bot's began: the look after that lets this one go.
    inTurn.busy = false;
    h.checkAgainSoon();
    expect(inTurn.live).toBe(false);
    clearTimeout(h.dueTimer);
  });

  it('gives a gateway its 30 seconds from the signal when Hermes\'s own stop hung, and stops a newer one too', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const signals: Array<[number, boolean]> = [];
    const h = host() as unknown as { ensureOwnGateway(): Promise<string>; stopGateway(ms?: number, quit?: boolean): Promise<boolean>; stopCurrentGateway(): Promise<void>; run: HermesRun; deps: { kill: (pid: number, hard: boolean) => void } };
    const stop = h.stopGateway.bind(h);
    h.stopGateway = (_ms, quit) => stop(300, quit);
    h.deps.kill = (pid, hard) => { signals.push([pid, hard]); };
    h.run = async () => { now += 25_000; return { code: 1, stdout: '', stderr: '' }; };
    writeGateway(120);
    expect(await h.ensureOwnGateway()).toBe('stopping');
    now += 10_000;
    expect(await h.ensureOwnGateway()).toBe('stopping');
    expect(signals).toEqual([[120, false]]);
    // A newer one runs while it exits: that one is asked to stop as well.
    writeGateway(121);
    await h.stopCurrentGateway();
    expect(signals).toEqual([[120, false], [121, false]]);
    // Two stops at once: the second sees it gone while the first still waits for Hermes's stop.
    alive.clear();
    writeGateway(122);
    let second: Promise<boolean> | null = null;
    h.run = async () => { alive.delete(122); second = h.stopGateway(); await second; return { code: 0, stdout: '', stderr: '' }; };
    expect(await h.stopGateway()).toBe(true);
    expect(await second).toBe(true);
    clock.mockRestore();
  });

  it('while an install is due, a bot\'s agent is let go when its turn ends, and the install is looked at then', () => {
    const h = host() as unknown as { register(x: never): void; checkAgainSoon(): void; policyFor(b: never): { turnEnded(): void }; readiness: (fresh: boolean) => Promise<unknown>; dueTimer?: NodeJS.Timeout };
    const looked = vi.spyOn(h, 'readiness').mockResolvedValue({ ready: false });
    let busy = true;
    let live = true;
    h.register({ agentLive: () => live, agentBusy: () => busy, releaseAgent: () => { live = false; } } as never);
    const policy = h.policyFor({ botId: 'bot-0000000a' } as never);
    busy = false;
    policy.turnEnded();
    expect([live, looked.mock.calls.length]).toEqual([true, 0]);
    busy = true;
    h.checkAgainSoon();
    busy = false;
    policy.turnEnded();
    expect([live, looked.mock.calls.length, h.dueTimer]).toEqual([false, 1, undefined]);
  });

  it('a gateway state file that cannot be read keeps bots out, before the start and after it', async () => {
    const h = host();
    writeGateway(108);
    fs.writeFileSync(path.join(hermesRoot(dir), 'gateway_state.json'), '{"pid": 10');
    expect(h.policyFor({ botId: 'bot-0000000a' } as never).sessionStarted()).toMatch(/gateway_state\.json/);
  });

  it('on quit stops only a gateway it started, signalling it when Hermes\'s stop does not', async () => {
    writeGateway(201);
    await host().shutdown();
    expect(stops()).toBe(0);
    expect(alive.has(201)).toBe(true);

    stopWorks = false;
    const h = host();
    h.markOwned();
    await h.shutdown();
    expect(stops()).toBe(1);
    expect(killed).toEqual([201]);

    // A stale state file whose PID now belongs to another process: never signalled.
    writeGateway(202);
    liveCommand = '/usr/bin/some-other-tool --serve';
    const stale = host();
    stale.markOwned();
    await stale.shutdown();
    expect(killed).toEqual([201]);
    expect(alive.has(202)).toBe(true);
  });

  it('after Hermes was updated under a live bot, signals its gateway and runs no Hermes command', async () => {
    // To a release wmux does not support, then to one whose dependencies R lacks.
    version = '1.1.0';
    writeGateway(211);
    const newer = host();
    newer.markOwned();
    await newer.shutdown();
    version = '0.22.6';
    prepared = 'c0';
    writeGateway(212);
    await host().stopGateway();
    expect(calls).toEqual([]);
    expect(killed).toEqual([211, 212]);
  });

  it('on Windows signals only the process that is no newer than the gateway\'s start record', async () => {
    stopWorks = false;
    const started = Date.parse('2026-10-25T03:00:00Z');
    // Another Hermes gateway (the owner's) later took the dead gateway's PID.
    writeGateway(301, undefined, started / 10);
    liveCommand = 'C:\\Users\\u\\hermes\\venv\\Scripts\\python.exe -m hermes_cli.main gateway run';
    const reused = host({ platform: 'win32', createdAt: started + 60_000 });
    reused.markOwned();
    await reused.shutdown();
    expect(killed).toEqual([]);
    expect(alive.has(301)).toBe(true);

    // The gateway itself (created when Hermes recorded it) is signalled.
    const genuine = host({ platform: 'win32', createdAt: started + 400 });
    genuine.markOwned();
    await genuine.shutdown();
    expect(killed).toEqual([301]);
  });
});
