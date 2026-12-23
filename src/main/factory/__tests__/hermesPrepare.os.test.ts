// wmux's own Hermes home: which install it accepts (Hermes's install stamp),
// the setting that is in place before any Hermes process, and the one build of
// its dependencies.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { HermesHost } from '../hermesHost';
import { HERMES_NOT_YET_LEAD } from '../engineError';
import { launcherPython, readHermesInstall, throughLink } from '../hermesInstall';
import { HERMES_EXTRAS_OPTIONAL, HERMES_OPTIONAL_RETRY_MS, HERMES_OPTIONAL_TIMEOUT_MS, HERMES_PREPARE_RETRY_MS, HermesPreparer, hermesRoot, seedHermesHome, type HermesRun } from '../hermesEngine';

const COMMIT = 'bf0203a794a07aac3ff764972ab9087baa4e4f4e';
// What the official installer wrote for the v0.22.5 release.
const STAMP = {
  schemaVersion: 2, commit: COMMIT, commitDate: 1792722267, branch: null, builtAt: '2026-12-22T22:34:52.970121+00:00', dirty: false, source: 'git',
  distribution: null, updateMechanism: 'self', baseVersion: '0.22.5', displayVersion: '0.22.5', distance: 0, payload: 'bootstrap', tag: null,
};

let dir = '';
beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-prep-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
};
const keyOf = (checkout: string): string => crypto.createHash('sha256').update(checkout).digest('hex').slice(0, 16);

type Layout = 'posix' | 'windows';
const HERE: Layout = process.platform === 'win32' ? 'windows' : 'posix';

/** The checkout's own launcher, naming `python`: a shell script, or on
 *  Windows a loader with the Python in the line behind it (hermes_cli/_launchers.py). */
function writeLauncher(checkout: string, python: string, layout: Layout): string {
  const file = path.join(checkout, '.hermes', 'bin', layout === 'windows' ? 'hermes.exe' : 'hermes');
  write(file, layout === 'windows' ? `MZ${'\0'.repeat(180_000)}#!${python} -I\r\nPK\nexec bad -I\n` : `#!/bin/sh\nexec '${python}' -I -c 'import sys' "$@"\n`);
  return file;
}

/** An install in `<dir>/home/.hermes` as Hermes's installer for the platform
 *  leaves it, and its command: `~/.local/bin/hermes`, or on Windows
 *  `<HERMES_HOME>\\bin\\hermes.exe` (scripts/install.sh, install.ps1). */
function install(over: { stamp?: Record<string, unknown> | null; head?: string; git?: boolean; facts?: boolean; layout?: Layout } = {}): string {
  const layout = over.layout ?? HERE;
  const home = path.join(dir, 'home', '.hermes');
  const checkout = path.join(home, 'hermes-agent');
  // 0.22.5 computes its version when it is asked for: no literal to read.
  write(path.join(checkout, 'hermes_cli', '__init__.py'), 'def __getattr__(name):\n    ...\n');
  if (over.stamp !== null) write(path.join(checkout, 'install-stamp.json'), JSON.stringify({ ...STAMP, ...over.stamp }));
  if (over.git !== false) write(path.join(checkout, '.git', 'HEAD'), `${over.head ?? COMMIT}\n`);
  if (over.facts !== false) write(path.join(home, 'installs', keyOf(checkout), 'facts.json'), '{}');
  const python = layout === 'windows' ? path.join(home, 'tools', 'python', 'python.exe') : path.join(home, 'tools', 'python', 'bin', 'python3');
  write(python, '');
  const launcher = writeLauncher(checkout, python, layout);
  if (layout === 'windows') {
    const exe = path.join(home, 'bin', 'hermes.exe');
    write(exe, fs.readFileSync(launcher, 'utf8'));
    return exe;
  }
  const exe = path.join(dir, 'home', '.local', 'bin', 'hermes');
  write(exe, `#!/bin/sh\nexec '${launcher}' "$@"\n`);
  return exe;
}
const read = (exe: string) => readHermesInstall(exe, path.join(dir, 'home', '.hermes'));

describe('readHermesInstall', () => {
  it('reads the release from the stamp of the checkout behind the command', () => {
    const checkout = path.join(dir, 'home', '.hermes', 'hermes-agent');
    const answer = { ok: true, install: { checkout, version: '0.22.5', commit: COMMIT, key: keyOf(checkout), recordHome: path.dirname(checkout) } };
    expect(read(install())).toEqual(answer);
    // The Windows layout is only files: read the same everywhere.
    fs.rmSync(path.join(dir, 'home'), { recursive: true });
    expect(read(install({ layout: 'windows' }))).toEqual(answer);
  });

  it('follows a branch to its commit, loose or packed', () => {
    const exe = install({ head: 'ref: refs/heads/stable' });
    const git = path.join(dir, 'home', '.hermes', 'hermes-agent', '.git');
    expect(read(exe)).toMatchObject({ ok: false, why: 'install-unclear' });
    write(path.join(git, 'packed-refs'), `# pack-refs with: peeled\n${COMMIT} refs/heads/stable\n`);
    expect(read(exe)).toMatchObject({ ok: true });
    write(path.join(git, 'refs', 'heads', 'stable'), `${'a'.repeat(40)}\n`);
    expect(read(exe)).toMatchObject({ ok: false, why: 'install-unclear' });
  });

  it('refuses no stamp, a stale one, a main-branch checkout, the desktop app and an unfinished install', () => {
    expect(read(install({ stamp: null }))).toMatchObject({ ok: false, why: 'unreadable' });
    expect(read(install({ stamp: { baseVersion: '0.22.5-dev' } }))).toMatchObject({ ok: false, why: 'unreadable' });
    expect(read(install({ head: 'b'.repeat(40) }))).toMatchObject({ ok: false, why: 'install-unclear', version: '0.22.5' });
    expect(read(install({ stamp: { distance: 12 } }))).toMatchObject({ ok: false, why: 'main-branch' });
    expect(read(install({ stamp: { distance: null } }))).toMatchObject({ ok: false, why: 'main-branch' });
    expect(read(install({ stamp: { updateMechanism: 'external' } }))).toMatchObject({ ok: false, why: 'desktop-app' });
    fs.rmSync(path.join(dir, 'home'), { recursive: true });
    expect(read(install({ git: false }))).toMatchObject({ ok: false, why: 'desktop-app' });
    fs.rmSync(path.join(dir, 'home'), { recursive: true });
    expect(read(install({ facts: false }))).toMatchObject({ ok: false, why: 'install-unclear' });
  });

  it('an update that is running is waited for, whatever the stamp says; one that died is not', () => {
    const exe = install({ head: 'b'.repeat(40) });
    const marker = path.join(dir, 'home', '.hermes', '.hermes-update-in-progress');
    const at = (alive: boolean, startedAgoMs: number) => {
      write(marker, `4242\n${Math.floor((1e12 - startedAgoMs) / 1000)}\nct:1.000\n`);
      return readHermesInstall(exe, path.join(dir, 'home', '.hermes'), { pidAlive: (pid) => alive && pid === 4242, now: () => 1e12 });
    };
    expect(at(true, 60_000)).toMatchObject({ ok: false, why: 'updating' });
    expect(at(false, 60_000)).toMatchObject({ ok: false, why: 'install-unclear' });
    expect(at(true, 24 * 3_600_000)).toMatchObject({ ok: false, why: 'install-unclear' });
  });

  it('refuses an install whose launcher names its Python through a link', () => {
    const exe = install();
    // A junction on Windows, which needs no rights; a symlink elsewhere.
    fs.symlinkSync(path.join(dir, 'home'), path.join(dir, 'link'), 'junction');
    writeLauncher(path.join(dir, 'home', '.hermes', 'hermes-agent'), path.join(dir, 'link', '.hermes', 'tools', 'python', 'python3'), HERE);
    expect(read(exe)).toMatchObject({ ok: false, why: 'linked-path' });
  });

  it('a git worktree is an unclear install, not the desktop app', () => {
    const exe = install({ git: false });
    write(path.join(dir, 'home', '.hermes', 'hermes-agent', '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    expect(read(exe)).toMatchObject({ ok: false, why: 'install-unclear' });
  });

  it('on Windows another spelling of a folder is no link; a link on the way is', () => {
    const links = new Set(['C:\\Users\\me\\link']);
    const isLink = (p: string) => links.has(p);
    const real = () => 'C:\\Users\\Me\\Program Files\\h';
    expect(throughLink('c:\\users\\me\\PROGRA~1\\h', { platform: 'win32', isLink, real })).toBe(false);
    expect(throughLink('C:\\Users\\me\\link\\h', { platform: 'win32', isLink, real })).toBe(true);
    expect(throughLink('/tmp/h', { platform: 'darwin', real: () => '/private/tmp/h' })).toBe(true);
  });

  it('reads a launcher\'s Python in each form Hermes writes', () => {
    expect(launcherPython("#!/bin/sh\nexec '/a b/python3' -I -c 'x' \"$@\"\n")).toBe('/a b/python3');
    expect(launcherPython('MZ\0\0#!C:\\h x\\python.exe -I\r\nPK')).toBe('C:\\h x\\python.exe');
    expect(launcherPython('@echo off\r\n"C:\\h x\\python.exe" -I -c "x" %*\r\n')).toBe('C:\\h x\\python.exe');
    expect(launcherPython('#!/bin/sh\necho hi\n')).toBeNull();
  });
});

describe('seedHermesHome', () => {
  const file = () => path.join(dir, 'config.yaml');
  it('writes the setting, keeps the rest of a file, and refuses one it cannot read', () => {
    expect(seedHermesHome(dir)).toBeNull();
    expect(parse(fs.readFileSync(file(), 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, security: { allow_lazy_installs: false } });
    // A home seeded before the second setting gets it too.
    fs.writeFileSync(file(), 'auth:\n  adopt_external_logins: false\n');
    expect(seedHermesHome(dir)).toBeNull();
    expect(parse(fs.readFileSync(file(), 'utf8')).security).toEqual({ allow_lazy_installs: false });
    fs.writeFileSync(file(), '# mine\nmodel:\n  default: m1\nauth:\n  adopt_external_logins: true\n  other: 1\n');
    expect(seedHermesHome(dir)).toBeNull();
    const text = fs.readFileSync(file(), 'utf8');
    expect(text).toContain('# mine');
    expect(parse(text)).toEqual({ model: { default: 'm1' }, auth: { adopt_external_logins: false, other: 1 }, security: { allow_lazy_installs: false } });
    // A section left without its keys.
    fs.writeFileSync(file(), 'auth:\n  adopt_external_logins: false\nsecurity:\nmodel: m1\n');
    expect(seedHermesHome(dir)).toBeNull();
    expect(parse(fs.readFileSync(file(), 'utf8'))).toEqual({ auth: { adopt_external_logins: false }, security: { allow_lazy_installs: false }, model: 'm1' });
    for (const bad of ['a: [1', '- a\n- b\n', 'auth: yes please\n']) {
      fs.writeFileSync(file(), bad);
      expect(seedHermesHome(dir)).toMatch(/config\.yaml/);
      expect(fs.readFileSync(file(), 'utf8')).toBe(bad);
    }
  });
});

describe('HermesPreparer', () => {
  const inst = { checkout: '/c', version: '0.22.5', commit: COMMIT, key: 'k', recordHome: '/' };
  const facts = (): void => write(path.join(dir, 'installs', 'k', 'facts.json'), '{}');
  const ok = { code: 0, stdout: '', stderr: '' };

  it('installs what every bot needs once, in one process, and again only when the commit changes', async () => {
    const run = vi.fn<HermesRun>(async () => { facts(); return ok; });
    const p = new HermesPreparer(run);
    const first = p.ensure(dir, inst, 'hermes', {});
    expect(first.state).toBe('preparing');
    expect(p.ensure(dir, inst, 'hermes', {}).state).toBe('preparing');
    await (first as { done: Promise<void> }).done;
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toEqual(['pm', 'install', '--extra', 'acp', '--extra', 'mcp']);
    expect(p.ensure(dir, inst, 'hermes', {}).state).toBe('ready');
    expect(new HermesPreparer(run).ensure(dir, inst, 'hermes', {}).state).toBe('ready');
    expect(p.ensure(dir, { ...inst, commit: 'c'.repeat(40) }, 'hermes', {}).state).toBe('preparing');
  });

  it('adds the optional packages while bots run; a failure leaves them running and is tried again later', async () => {
    let now = 1;
    let online = false;
    const optional = (args: string[]): boolean => args.includes('anthropic');
    const run = vi.fn<HermesRun>(async (_exe, args) => {
      if (optional(args) && !online) return { code: 1, stdout: '', stderr: 'no network' };
      facts();
      return ok;
    });
    const p = new HermesPreparer(run, { now: () => now, sleep: async () => undefined });
    const ask = () => p.ensure(dir, inst, 'hermes', {});
    const start = () => p.startOptional(dir, inst, 'hermes', {});
    expect(start()).toBe(false);
    await (ask() as { done: Promise<void> }).done;
    expect(ask()).toEqual({ state: 'ready' });
    // Only one runs, also when asked twice.
    expect([start(), start()]).toEqual([true, true]);
    expect(ask()).toEqual({ state: 'ready', optional: 'building' });
    await vi.waitFor(() => expect(ask()).toEqual({ state: 'ready', optional: 'failed' }), { timeout: 5_000 });
    expect(start()).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][2].timeoutMs).toBe(HERMES_OPTIONAL_TIMEOUT_MS);
    expect(p.optionalAt).toBe(0);
    online = true;
    now += HERMES_OPTIONAL_RETRY_MS + 1;
    expect(start()).toBe(true);
    await vi.waitFor(() => expect(p.busy).toBe(false), { timeout: 5_000 });
    expect(ask()).toEqual({ state: 'ready' });
    expect(run.mock.calls[2][1]).toEqual(['pm', 'install', ...['acp', 'mcp', ...HERMES_EXTRAS_OPTIONAL].flatMap((e) => ['--extra', e])]);
    expect(p.optionalAt).toBe(now);
    // Kept over a restart.
    expect(new HermesPreparer(run).ensure(dir, inst, 'hermes', {})).toEqual({ state: 'ready' });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('a new release waits for a running optional step, then installs what it needs', async () => {
    let finish: () => void = () => undefined;
    let running = 0;
    let most = 0;
    const run = vi.fn<HermesRun>(async (_exe, args) => {
      most = Math.max(most, ++running);
      if (args.includes('anthropic')) await new Promise<void>((r) => { finish = r; });
      running--;
      facts();
      return ok;
    });
    const p = new HermesPreparer(run);
    await (p.ensure(dir, inst, 'hermes', {}) as { done: Promise<void> }).done;
    expect(p.startOptional(dir, inst, 'hermes', {})).toBe(true);
    const next = p.ensure(dir, { ...inst, commit: 'c'.repeat(40) }, 'hermes', {});
    expect(next.state).toBe('preparing');
    finish();
    await (next as { done: Promise<void> }).done;
    expect(run).toHaveBeenCalledTimes(3);
    expect(most).toBe(1);
  });

  it('a build another Hermes process holds is waited for; one that fails is tried again only after a while', async () => {
    let now = 0;
    const answers = [{ code: 1, stdout: '', stderr: 'another Hermes process is installing dependencies (waited 60s)' }, { code: 1, stdout: '', stderr: 'no network' }];
    const run = vi.fn<HermesRun>(async () => answers.shift() ?? ok);
    const p = new HermesPreparer(run, { now: () => now, sleep: async () => undefined });
    await (p.ensure(dir, inst, 'hermes', {}) as { done: Promise<void> }).done;
    expect(run).toHaveBeenCalledTimes(2);
    expect(p.ensure(dir, inst, 'hermes', {})).toMatchObject({ state: 'failed', detail: 'no network' });
    now = HERMES_PREPARE_RETRY_MS + 1;
    expect(p.ensure(dir, inst, 'hermes', {}).state).toBe('preparing');
  });

  it('an exit 0 that left no record of the dependencies is a failure', async () => {
    const p = new HermesPreparer(async () => ok);
    await (p.ensure(dir, inst, 'hermes', {}) as { done: Promise<void> }).done;
    expect(p.ensure(dir, inst, 'hermes', {}).state).toBe('failed');
  });
});

describe('HermesHost before R is ready', () => {
  it('no Hermes process starts before the setting is in place, and only the build does until it ends', async () => {
    const exe = install();
    const wmuxDir = path.join(dir, 'data');
    const root = hermesRoot(wmuxDir);
    const checkout = path.join(dir, 'home', '.hermes', 'hermes-agent');
    const calls: string[] = [];
    const seeded: unknown[] = [];
    let finish: () => void = () => undefined;
    const run: HermesRun = async (_exe, args, opts) => {
      calls.push(args.join(' '));
      seeded.push(parse(fs.readFileSync(path.join(root, 'config.yaml'), 'utf8'))?.auth?.adopt_external_logins);
      expect(opts.env.HERMES_GATEWAY_LOCK_DIR).toBe(path.join(fs.realpathSync.native(root), 'locks'));
      if (args[0] !== 'pm') return { code: 1, stdout: '', stderr: 'Config key not set' };
      await new Promise<void>((r) => { finish = r; });
      write(path.join(root, 'installs', keyOf(checkout), 'facts.json'), '{}');
      return { code: 0, stdout: '', stderr: '' };
    };
    const host = new HermesHost({ wmuxDir: () => wmuxDir, resolveExe: () => exe, readInstall: read, run, log: () => undefined });
    const first = await host.readiness();
    expect(first).toMatchObject({ ready: false, reason: 'preparing', place: root });
    expect(await host.hasModel()).toBe(false);
    expect(host.setupBlocked()).toMatch(/preparing/);
    expect((await host.readiness(true)).reason).toBe('preparing');
    // A bot that wakes meanwhile is told to come back, not that it is broken.
    const spawn = await host.policyFor({ botId: 'bot-0000000a' } as never).prepare();
    expect(spawn).toMatchObject({ ok: false });
    expect((spawn as { message: string }).message.startsWith(HERMES_NOT_YET_LEAD)).toBe(true);
    expect(calls).toEqual(['pm install --extra acp --extra mcp']);
    finish();
    await vi.waitFor(() => expect(host.setupBlocked()).toBeNull(), { timeout: 5_000 });
    await host.readiness(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(seeded.every((v) => v === false)).toBe(true);
  });

  it('adds the optional packages after a session is up, never before a spawn; a bot that wakes meanwhile comes back', async () => {
    const exe = install();
    const root = hermesRoot(path.join(dir, 'data'));
    const checkout = path.join(dir, 'home', '.hermes', 'hermes-agent');
    write(path.join(root, 'installs', keyOf(checkout), 'facts.json'), '{}');
    write(path.join(root, '.wmux-prepared.json'), JSON.stringify({ checkout, commit: COMMIT, extras: 'acp mcp' }));
    const set = new Map<string, unknown>([['model', 'm1']]);
    let finish: () => void = () => undefined;
    const installs: string[][] = [];
    const commands: string[][] = [];
    const run: HermesRun = async (_exe, args) => {
      if (args[0] === 'pm') {
        installs.push(args);
        await new Promise<void>((r) => { finish = r; });
        return { code: 0, stdout: '', stderr: '' };
      }
      commands.push(args);
      const key = args[args.length - 1];
      if (args[1] === 'get') return set.has(key) ? { code: 0, stdout: JSON.stringify(set.get(key)), stderr: '' } : { code: 1, stdout: '', stderr: 'Config key not set' };
      if (args[1] === 'set') set.set(args[2], parse(args[3]));
      return { code: 0, stdout: '', stderr: '' };
    };
    const host = new HermesHost({ wmuxDir: () => path.join(dir, 'data'), resolveExe: () => exe, readInstall: read, run, probe: async () => ({ ok: true }), log: () => undefined });
    const policy = host.policyFor({ botId: 'bot-0000000a' } as never);
    expect(await policy.prepare()).toMatchObject({ ok: true });
    expect(installs).toEqual([]);
    expect(policy.sessionStarted()).toBeNull();
    expect(installs).toHaveLength(1);
    const asked = commands.length;
    const other = await policy.prepare();
    expect((other as { message: string }).message.startsWith(HERMES_NOT_YET_LEAD)).toBe(true);
    // The screens keep the answer from before; no Hermes command waits for the install.
    expect(await host.readiness(true)).toEqual({ ready: true, version: '0.22.5', optional: 'building' });
    expect(host.setupBlocked()).toMatch(/adding/);
    expect(commands).toHaveLength(asked);
    finish();
    await vi.waitFor(() => expect(host.setupBlocked()).toBeNull(), { timeout: 5_000 });
    expect(await policy.prepare()).toMatchObject({ ok: true });
    expect(await host.readiness(true)).toEqual({ ready: true, version: '0.22.5' });
    expect(installs).toHaveLength(1);
  });

  it('a wake after a build that failed is tried again, and builds again once the wait is over', async () => {
    const exe = install();
    const run = vi.fn<HermesRun>(async () => ({ code: 1, stdout: '', stderr: 'no network' }));
    const host = new HermesHost({ wmuxDir: () => path.join(dir, 'data'), resolveExe: () => exe, readInstall: read, run, log: () => undefined });
    expect((await host.readiness()).reason).toBe('preparing');
    await vi.waitFor(async () => expect(await host.readiness(true)).toMatchObject({ reason: 'prepare-failed', message: expect.stringContaining('no network') }), { timeout: 5_000 });
    const spawn = await host.policyFor({ botId: 'bot-0000000a' } as never).prepare();
    expect((spawn as { message: string }).message.startsWith(HERMES_NOT_YET_LEAD)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('an install wmux does not support, or a config it cannot read, starts nothing', async () => {
    const run = vi.fn<HermesRun>(async () => ({ code: 0, stdout: '', stderr: '' }));
    const wmuxDir = path.join(dir, 'data');
    const hostOf = (exe: string) => new HermesHost({ wmuxDir: () => wmuxDir, resolveExe: () => exe, readInstall: read, run, log: () => undefined });
    expect(await hostOf(install({ stamp: { baseVersion: '1.1.0' } })).readiness()).toMatchObject({ reason: 'unsupported', version: '1.1.0' });
    expect(await hostOf(install({ stamp: { baseVersion: '1.0.5' } })).readiness()).toMatchObject({ reason: 'outdated', message: expect.stringContaining('1.0.6') });
    expect(await hostOf(install({ stamp: { baseVersion: '0.21.9' } })).readiness()).toMatchObject({ reason: 'outdated' });
    // No stamp: told to update; a release from before it says its version in the module.
    fs.rmSync(path.join(dir, 'home', '.hermes', 'hermes-agent', 'install-stamp.json'));
    const old = install({ stamp: null });
    expect(await hostOf(old).readiness()).toMatchObject({ reason: 'no-release', command: 'hermes update' });
    write(path.join(dir, 'home', '.hermes', 'hermes-agent', 'hermes_cli', '__init__.py'), '__version__ = "0.19.0"\n');
    expect(await hostOf(old).readiness()).toMatchObject({ reason: 'outdated', version: '0.19.0' });
    expect(await hostOf(install({ stamp: { distance: 3 } })).readiness()).toMatchObject({ reason: 'main-branch', command: 'hermes update --set-channel stable; hermes update' });
    const plugin = path.join(hermesRoot(wmuxDir), 'plugins', 'x', 'plugin.yaml');
    write(plugin, '');
    expect(await hostOf(install({ stamp: { baseVersion: '1.0.8' } })).readiness()).toMatchObject({ reason: 'plugins', version: '1.0.8', place: path.join(hermesRoot(wmuxDir), 'plugins') });
    // What Finder leaves behind is no plugin.
    fs.rmSync(path.join(hermesRoot(wmuxDir), 'plugins', 'x'), { recursive: true });
    write(path.join(hermesRoot(wmuxDir), 'plugins', '.DS_Store'), '');
    run.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await hostOf(install({ stamp: { baseVersion: '1.0.8' } })).readiness()).toMatchObject({ reason: 'preparing' });
    run.mockClear();
    write(path.join(hermesRoot(wmuxDir), 'config.yaml'), 'a: [1');
    const host = hostOf(install());
    expect(await host.readiness()).toMatchObject({ reason: 'unknown' });
    expect(host.setupLine('darwin', undefined)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});
