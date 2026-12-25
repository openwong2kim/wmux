import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The AppImage's start program, with every program it asks replaced by a stub.
const root = path.join(__dirname, '..', '..', '..');
const forge = fs.readFileSync(path.join(root, 'forge.config.ts'), 'utf8');

describe.skipIf(process.platform === 'win32')('the AppImage says why it cannot start', () => {
  let dir: string;
  let bin: string;
  const stub = (file: string, body: string): void => fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const tool = (name: string, body: string): void => stub(path.join(bin, name), body);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appimage-start-'));
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    // Only these, so that no dialog of the machine opens.
    for (const name of ['sh', 'dirname', 'readlink', 'mktemp', 'cp', 'rm', 'rmdir', 'cat']) {
      const real = ['/bin', '/usr/bin'].map((d) => path.join(d, name)).find((f) => fs.existsSync(f));
      fs.symlinkSync(real!, path.join(bin, name));
    }
    tool('id', 'echo 1000');
    tool('stat', 'echo 1000');
    // As the maker lays it out: AppRun is a link to the start program.
    const app = path.join(dir, 'usr', 'lib', 'wmux');
    fs.mkdirSync(app, { recursive: true });
    fs.copyFileSync(path.join(root, 'assets', 'wmux-appimage.sh'), path.join(app, 'wmux-appimage'));
    fs.chmodSync(path.join(app, 'wmux-appimage'), 0o755);
    stub(path.join(app, 'wmux'), 'printf "started"; for a in "$@"; do printf " [%s]" "$a"; done');
    fs.symlinkSync('usr/lib/wmux/wmux-appimage', path.join(dir, 'AppRun'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = (args: string[] = [], env: Record<string, string> = {}) => {
    const r = spawnSync(path.join(dir, 'AppRun'), args, { env: { PATH: bin, TMPDIR: dir, ...env }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const asked = (): string => fs.readFileSync(path.join(dir, 'asked'), 'utf8');

  it('starts the program where a user namespace works, its arguments untouched', () => {
    tool('unshare', `echo "$0 $*" > '${dir}/asked'`);
    expect(run(['--user-data-dir=/a b', 'https://x.test'])).toEqual({ code: 0, out: 'started [--user-data-dir=/a b] [https://x.test]', err: '' });
    // From a copy, with the namespaces Chromium needs.
    expect(asked()).toMatch(/\/ask --user --map-root-user --pid --net --fork true/);
    expect(asked()).not.toContain(path.join(bin, 'unshare'));
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('tmp'))).toEqual([]);
  });

  it('says it on stderr and in a window where the system refuses one', () => {
    tool('unshare', 'exit 1');
    tool('zenity', `for a in "$@"; do echo "$a"; done > '${dir}/asked'`);
    const r = run([], { DISPLAY: ':9' });
    expect(r).toMatchObject({ code: 1, out: '' });
    expect(r.err).toMatch(/Install the \.deb[\s\S]*releases\/latest[\s\S]*--no-sandbox/);
    expect(asked()).toContain(r.err.trim());
  });

  it('goes on to the next dialog when one cannot open, and to none without a screen', () => {
    tool('unshare', 'exit 1');
    tool('zenity', 'exit 255');
    tool('kdialog', 'exit 254');
    tool('xmessage', 'exit 127');
    tool('notify-send', `echo "$*" > '${dir}/asked'`);
    expect(run().code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'asked'))).toBe(false);
    expect(run([], { WAYLAND_DISPLAY: 'wayland-0' }).code).toBe(1);
    expect(asked()).toContain('Install the .deb');
  });

  it('asks nothing when the person gave --no-sandbox, or when it runs as Node', () => {
    tool('unshare', 'exit 1');
    expect(run(['--x', '--no-sandbox']).out).toBe('started [--x] [--no-sandbox]');
    expect(run([], { ELECTRON_RUN_AS_NODE: '1' }).out).toBe('started');
  });

  it('never adds --no-sandbox, and starts when the question cannot be asked', () => {
    expect(run()).toMatchObject({ code: 0, out: 'started' }); // no unshare at all
    tool('unshare', 'exit 126');
    expect(run()).toMatchObject({ code: 0, out: 'started' });
  });

  it('tells root to start it as a user, not to install the .deb', () => {
    tool('id', 'echo 0');
    const r = run();
    expect(r).toMatchObject({ code: 1, out: '' });
    expect(r.err).toContain('as your own user');
    expect(r.err).not.toContain('.deb');
  });

  it('is what the AppImage maker starts, and lies in the packaged folder', () => {
    expect(forge.slice(forge.indexOf('new MakerAppImage('))).toMatch(/bin: APPIMAGE_START,/);
    expect(forge).toMatch(/copyFileSync\(path\.join\(__dirname, 'assets', 'wmux-appimage\.sh'\), path\.join\(outputPath, APPIMAGE_START\)\)/);
  });
});
