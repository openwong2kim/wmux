// The Codex entries' native form, end to end through the installer: which
// binary the notify line and the hooks block name, how an existing node
// install is upgraded, and how a downgrade or a missing binary goes back to
// node. Every path is under a throwaway HOME/USERPROFILE.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CODEX_HOOKS_MANAGED_MARKER,
  checkCodexNativePins,
  codexNativeBasename,
  codexNativeCopyInUse,
  installLifecycleIntegrations,
  refreshCodexNativeAtBoot,
  resolveLifecycleIntegrationPaths,
  statusLifecycleIntegrations,
  type LifecycleIntegrationPaths,
} from '../lifecycleIntegrations';
import { findCodexHooksBlock, getNotify, parseConfig, renderCodexHooksBlockToml } from '../configIO';
import { cachedCodexSelfTest, registerCodexNotify } from '../mcpRegistration';
import { getMcpTarget } from '../mcpTargets';
import { getWmuxHomeDir } from '../constants';
import { writeClaudeRuntime } from '../hooks/claudeNativeHook';

const REPO = path.resolve(__dirname, '..', '..', '..');
const BIN = path.join(REPO, 'integrations', 'codex', 'bin');
const VERSION_OK = 'codex-cli 0.151.0';
const isWin = process.platform === 'win32';
const codexTarget = getMcpTarget('codex')!;

let home = '';
let saved: Record<string, string | undefined> = {};

function lfSha(file: string): string {
  const text = fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');
}

// Far above the 300 ms the tests allow, far below a test's own limit: a slow Windows runner waited a hang out after the kill.
const HANG_MS = 5_000;

// On Windows a stand-in binary must be a real executable: a few KB of C#,
// compiled once per run of this file with the compiler Windows carries, plus a
// trailer naming what it does. Not a copy of node.exe: that is about 90 MB,
// every install under test writes it again, and the gigabytes this file wrote
// stalled one write for 30 s and more on a runner whose disk is throttled. On
// POSIX it is a shell script. Windows copies are made once per spec.
const FAKES = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'wmux-codex-fakes-'));
const FAKE_PROGRAM = path.join(FAKES, 'fake.exe');
/** The argument that keeps a Windows stand-in up until it is killed. */
const STAY = 'stay';
const FAKE_SOURCE = String.raw`using System; using System.IO; using System.Text; using System.Threading;
static class Fake {
  static string Field(string s) { return Encoding.UTF8.GetString(Convert.FromBase64String(s)); }
  static void Main(string[] args) {
    if (args.Length > 0 && args[0] == "${STAY}") Thread.Sleep(Timeout.Infinite);
    string self = Encoding.GetEncoding(28591).GetString(File.ReadAllBytes(System.Reflection.Assembly.GetExecutingAssembly().Location));
    string[] spec = self.Substring(self.LastIndexOf("\nWMUXFAKE ") + 10).Split('\n')[0].Split('|');
    string line = Field(spec[0]), touch = Field(spec[1]), hangsWhile = Field(spec[2]);
    if (touch != "") File.WriteAllText(touch, "");
    if (hangsWhile != "" && File.Exists(hangsWhile)) Thread.Sleep(${HANG_MS});
    if (line != "") Console.Out.Write(line + "\n");
  }
}
`;
// The compiler's first start comes from disk: 1.3 s on an idle runner, 5 s on a
// busy disk. A one-time cost with a budget of its own, which only ends a hang.
const COMPILE_TIMEOUT_MS = 60_000;
beforeAll(() => {
  if (!isWin) return;
  const dotnet = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'FrameworkArm64', 'Framework'].map((dir) => path.join(dotnet, dir, 'v4.0.30319', 'csc.exe')).find((file) => fs.existsSync(file));
  if (!csc) throw new Error(`no C# compiler under ${dotnet}`);
  const source = path.join(FAKES, 'fake.cs');
  fs.writeFileSync(source, FAKE_SOURCE);
  execFileSync(csc, ['/nologo', `/out:${FAKE_PROGRAM}`, source], { windowsHide: true, stdio: 'pipe', timeout: COMPILE_TIMEOUT_MS });
}, COMPILE_TIMEOUT_MS + 5_000);
const fakeCache = new Map<string, string>();
afterAll(() => fs.rmSync(FAKES, { recursive: true, force: true }));

/** An executable that, when run, touches `touch` and prints `line`; it hangs
 *  instead while the file `hangsWhile` exists. `owned`
 *  adds the native-hooks ownership marker the real binary carries. */
function fakeExecutable(dir: string, spec: { line?: string; touch?: string; hangsWhile?: string; owned: boolean }): string {
  if (!isWin) {
    const file = path.join(dir, `fake-${Math.random().toString(36).slice(2)}`);
    const body = [
      '#!/bin/sh',
      ...(spec.owned ? ['# wmux-managed: native-hooks'] : []),
      ...(spec.touch ? [`touch "${spec.touch}"`] : []),
      ...(spec.hangsWhile ? [`[ -e "${spec.hangsWhile}" ] && exec sleep ${HANG_MS / 1000}`] : []),
      ...(spec.line ? [`echo "${spec.line}"`] : []),
    ];
    fs.writeFileSync(file, `${body.join('\n')}\n`, { mode: 0o755 });
    return file;
  }
  const key = JSON.stringify(spec);
  let file = fakeCache.get(key);
  if (!file) {
    file = path.join(FAKES, `fake-${fakeCache.size}.exe`);
    const fields = [spec.line, spec.touch, spec.hangsWhile].map((field) => Buffer.from(field ?? '').toString('base64'));
    fs.copyFileSync(FAKE_PROGRAM, file);
    fs.appendFileSync(file, `\n${spec.owned ? '# wmux-managed: native-hooks\n' : ''}WMUXFAKE ${fields.join('|')}\n`);
    fakeCache.set(key, file);
  }
  return file;
}

/** A stand-in for wmux-native: answers the Codex self-test with the given pins
 *  (the shipped bridges' unless told otherwise), carrying the native-hooks
 *  ownership marker as the real binary does. */
function fakeNative(dir: string, pins?: { hooks?: string; notify?: string; thread?: string }, hangsWhile?: string): string {
  const p = {
    hooks: pins?.hooks ?? lfSha(path.join(BIN, 'wmux-codex-hooks-bridge.mjs')),
    notify: pins?.notify ?? lfSha(path.join(BIN, 'wmux-codex-notify.mjs')),
    thread: pins?.thread ?? lfSha(path.join(BIN, 'wmux-codex-thread.mjs')),
  };
  return fakeExecutable(dir, { owned: true, hangsWhile, line: `wmux-codex protocol 1 hooks ${p.hooks} notify ${p.notify} thread ${p.thread}` });
}

/**
 * Delete `file` (or, recursive, a directory) once Windows lets it go. Right
 * after a copy of the stand-in has run, another process on the machine can
 * hold it open without delete sharing for a while (nothing in this suite
 * does): until it closes it, a delete fails with EBUSY, and removing the tree
 * around it with EPERM, and a rename fails as well. Nothing else shows when
 * it closes, so the delete itself is the check, within a bound. Any other
 * error is thrown at once.
 */
async function removeOnceReleased(target: string, opts: { recursive?: boolean } = {}): Promise<void> {
  const until = Date.now() + 15_000;
  for (;;) {
    try {
      if (opts.recursive) fs.rmSync(target, { recursive: true, force: true });
      else fs.unlinkSync(target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!isWin || (code !== 'EBUSY' && code !== 'EPERM') || Date.now() > until) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function writeCodexConfig(text: string): string {
  const p = codexTarget.configPath(home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

const readConfig = (): string => fs.readFileSync(codexTarget.configPath(home), 'utf8');

function pathsWith(nativeSource: string | null): LifecycleIntegrationPaths {
  const paths = resolveLifecycleIntegrationPaths(home, REPO);
  return {
    ...paths,
    codexNative: paths.codexNative && { ...paths.codexNative, sourcePath: nativeSource },
  };
}

function hookBlock(): { path: string | null; native: string | null } {
  const block = findCodexHooksBlock(readConfig());
  if (!block || 'unterminated' in block) throw new Error('no hooks block');
  return { path: block.commandPath, native: block.commandNative };
}

function logFiring(): void {
  const dir = getWmuxHomeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'codex-hooks.log'), `${JSON.stringify({ ts: new Date(Date.now() + 60_000).toISOString(), outcome: 'ok' })}\n`);
}

beforeEach(() => {
  // The long form of the temp path: a short name like RUNNER~1 is not a path
  // the Windows hooks command takes bare, so it would keep node there.
  home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'wmux-codex-native-'));
  saved = {
    USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, WMUX_DATA_SUFFIX: process.env.WMUX_DATA_SUFFIX,
  };
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  delete process.env.WMUX_DATA_SUFFIX;
});

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await removeOnceReleased(home, { recursive: true });
});

describe('installLifecycleIntegrations — the Codex native form', () => {
  it('names its own copy of the binary in both entries when it passes the pin check', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const copy = path.join(home, '.wmux', 'hooks', codexNativeBasename());
    expect(out.codexNative).toMatchObject({ hooks: copy, notify: copy, reason: null });
    // Unix only: Windows has no execute bit.
    if (!isWin) expect(fs.statSync(copy).mode & 0o111).not.toBe(0);
    expect(getNotify(parseConfig(readConfig(), 'toml'))).toEqual([copy, paths.codex.destinationPath]);
    expect(hookBlock()).toEqual({ path: paths.codexHooksBridge.destinationPath, native: copy });
    expect(statusLifecycleIntegrations(paths).codexNotify).toMatchObject({ state: 'wmux', native: copy });
    expect(statusLifecycleIntegrations(paths).codexHooks.state).toBe('written');
  });

  it('reports the hooks block left in place when its registration is skipped', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const copy = path.join(home, '.wmux', 'hooks', codexNativeBasename());
    for (const options of [{}, { codexVersionOutput: null }]) {
      const out = installLifecycleIntegrations(paths, options);
      expect(out.codexHooks?.wrote ?? false).toBe(false);
      expect(hookBlock().native).toBe(copy);
      expect(out.codexNative.hooks).toBe(copy);
    }
  });

  it('reports the runtime each entry was given under a home with a space: Codex on Windows runs that hooks binary through node', () => {
    fs.rmSync(home, { recursive: true, force: true });
    home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'wmux codex native-'));
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const copy = path.join(home, '.wmux', 'hooks', codexNativeBasename());
    expect(out.codexNative.notify).toBe(copy);
    expect(out.codexNative.hooks).toBe(isWin ? null : copy);
    expect(out.codexNative.hooks).toBe(hookBlock().native);
  });

  it('writes the node form, byte-identical to before, without a shipped binary', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(null);
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ hooks: null, notify: null, reason: 'not shipped with this build' });
    const notify = JSON.stringify(paths.codex.destinationPath);
    expect(readConfig()).toBe(`model = "o3"\nnotify = ["node", ${notify}]\n\n${renderCodexHooksBlockToml(paths.codexHooksBridge.destinationPath)}`);
  });

  it('writes the node form for a binary ported from other bridges', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home, { thread: '0'.repeat(64) }));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ hooks: null, notify: null, reason: 'ported from other bridges than the ones installed' });
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
    expect(hookBlock().native).toBeNull();
  });

  it('moves both entries to node when the operator chose node, and back when they choose native', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const hooksDir = path.join(home, '.wmux', 'hooks');
    const copy = path.join(hooksDir, codexNativeBasename());
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    writeClaudeRuntime(hooksDir, 'node');
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ hooks: null, notify: null, runtimeNode: true });
    expect(getNotify(parseConfig(readConfig(), 'toml'))).toEqual(['node', paths.codex.destinationPath]);
    expect(hookBlock().native).toBeNull();
    writeClaudeRuntime(hooksDir, 'native');
    expect(installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK }).codexNative).toMatchObject({ hooks: copy, notify: copy });
  });

  // Codex runs a changed hook only once the operator approved it again.
  it('keeps a hooks block that already fired on the copy when node is chosen, and says so', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const hooksDir = path.join(home, '.wmux', 'hooks');
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    logFiring();
    writeClaudeRuntime(hooksDir, 'node');
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
    expect(out.codexNative).toMatchObject({ notify: null, hooks: path.join(hooksDir, codexNativeBasename()) });
    expect(out.codexNative.reason).toContain('approve');
    // Still in use, so a newer build still replaces it.
    const newer = fakeExecutable(home, { owned: true, line: 'a newer build' });
    installLifecycleIntegrations(pathsWith(newer), { codexVersionOutput: VERSION_OK });
    expect(fs.readFileSync(path.join(hooksDir, codexNativeBasename())).equals(fs.readFileSync(newer))).toBe(true);
    // The way out it prints: without the block, the next run writes the node form.
    const lines = readConfig().split('\n');
    const [from, to] = lines.flatMap((line, i) => (line.includes(CODEX_HOOKS_MANAGED_MARKER) ? [i] : []));
    expect(out.codexNative.reason).toContain(CODEX_HOOKS_MANAGED_MARKER);
    writeCodexConfig([...lines.slice(0, from), ...lines.slice(to + 1)].join('\n'));
    expect(installLifecycleIntegrations(pathsWith(newer), { codexVersionOutput: VERSION_OK }).codexNative.hooks).toBeNull();
    expect(hookBlock().native).toBeNull();
  });

  it('upgrades an existing node install in place, and is idempotent after', async () => {
    writeCodexConfig('# mine\nmodel = "o3"\n');
    installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    const nodeText = readConfig();
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect(out.codexNotify?.wrote).toBe(true);
    expect(out.codexHooks?.wrote).toBe(true);
    const nativeText = readConfig();
    expect(nativeText.startsWith('# mine\nmodel = "o3"\n')).toBe(true);
    expect(hookBlock().native).toBe(out.codexNative.hooks);
    const again = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    expect([again.codexNotify?.wrote, again.codexHooks?.wrote]).toEqual([false, false]);
    expect(readConfig()).toBe(nativeText);
    // A build that ships no binary still uses a copy in place that passes.
    installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    expect(readConfig()).toBe(nativeText);
    // With no copy either, the exact node text comes back.
    await removeOnceReleased(out.codexNative.hooks!);
    installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    expect(readConfig()).toBe(nodeText);
  });

  it('keeps a hooks block Codex already runs on its runtime: a new command would need approving again', () => {
    writeCodexConfig('model = "o3"\n');
    installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    logFiring();
    const out = installLifecycleIntegrations(pathsWith(fakeNative(home)), { codexVersionOutput: VERSION_OK });
    expect(out.codexHooks?.wrote).toBe(false);
    expect(hookBlock().native).toBeNull();
    // Offered the copy, kept on node: the outcome says what was written.
    expect(out.codexNative.hooks).toBeNull();
    // notify has no trust gate: it moves.
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe(out.codexNative.notify);
  });

  it('a downgrade never leaves an entry naming a binary that is gone', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    logFiring();
    await removeOnceReleased(out.codexNative.notify!);
    expect(statusLifecycleIntegrations(paths).codexNotify.state).toBe('stale');
    expect(statusLifecycleIntegrations(paths).codexHooks.state).toBe('stale');
    // An older caller that knows nothing of the native form (the app's boot
    // registration) puts node back rather than keep a dead entry.
    expect(registerCodexNotify(home, paths.codex.destinationPath).wrote).toBe(true);
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
    const again = installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    expect(again.codexHooks?.wrote).toBe(true);
    expect(hookBlock().native).toBeNull();
  });

  it('a caller that does not check drops a native entry its refreshed bridge no longer matches', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    // The app's boot registration refreshed the bridge; the copy is older.
    fs.appendFileSync(paths.codex.destinationPath, '\n// a newer wmux\n');
    expect(registerCodexNotify(home, paths.codex.destinationPath).wrote).toBe(true);
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
  });

  it('a hooks block Codex runs on the native copy stays on it when the pins stop matching: the copy hands runs to node', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    logFiring();
    const again = installLifecycleIntegrations(pathsWith(fakeNative(home, { hooks: '1'.repeat(64) })), { codexVersionOutput: VERSION_OK });
    // Reported as written: the block still names the copy.
    expect(again.codexNative.hooks).toBe(out.codexNative.hooks);
    expect(again.codexHooks?.wrote).toBe(false);
    expect(hookBlock().native).toBe(out.codexNative.hooks);
  });

  it('an install whose self-test times out leaves an entry on the copy, and a first one writes node; each says so', async () => {
    writeCodexConfig('model = "o3"\n');
    const slow = path.join(home, 'slow');
    fs.writeFileSync(slow, '');
    const native = fakeNative(home, undefined, slow);
    const install = (selfTestTimeoutMs?: number) => installLifecycleIntegrations(pathsWith(native), { codexVersionOutput: VERSION_OK, selfTestTimeoutMs });
    const first = install(300);
    expect(first.codexNative).toMatchObject({ hooks: null, notify: null, selfTestTimedOut: true });
    expect(first.codexNative.reason).toBe('self-test gave no answer in 300 ms; notify runs on node until `wmux setup-hooks` runs again');
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
    // It answers: the same command moves both entries to the copy.
    fs.unlinkSync(slow);
    const copy = install().codexNative.notify!;
    expect(copy).toContain('wmux-codex-native');
    const text = readConfig();
    // The next release's build, slow again on its first run.
    fs.writeFileSync(slow, '');
    fs.appendFileSync(native, '\n');
    const again = install(300);
    expect(again.codexNative).toMatchObject({ copy: { action: 'refreshed' }, hooks: copy, notify: copy, selfTestTimedOut: true });
    expect(again.codexNative.reason).toBe('self-test gave no answer in 300 ms; notify stays on the native copy, and the next wmux start tests it again');
    expect(readConfig()).toBe(text);
    fs.unlinkSync(slow);
    expect(await refreshCodexNativeAtBoot(pathsWith(native))).toMatchObject({ native: true, reason: null, notify: { wrote: false } });
  });

  it('an install whose self-test times out says so when notify stays on another native binary', () => {
    writeCodexConfig('model = "o3"\n');
    const slow = path.join(home, 'slow');
    fs.writeFileSync(slow, '');
    const paths = pathsWith(fakeNative(home, undefined, slow));
    // As an older wmux registered it.
    const shared = path.join(home, '.wmux', 'hooks', isWin ? 'wmux-native.exe' : 'wmux-native');
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, 'wmux-managed: native-hooks', { mode: 0o755 });
    registerCodexNotify(home, paths.codex.destinationPath, shared);
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK, selfTestTimeoutMs: 300 });
    const written = getNotify(parseConfig(readConfig(), 'toml'))?.[0];
    expect(written).toContain('wmux-native');
    expect(out.codexNative).toMatchObject({ notify: written, selfTestTimedOut: true, reason: `self-test gave no answer in 300 ms; notify stays on ${written}` });
  });

  it('never runs a destination wmux does not own', () => {
    writeCodexConfig('model = "o3"\n');
    const dest = path.join(home, '.wmux', 'hooks', codexNativeBasename());
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const marker = path.join(home, 'ran');
    fs.copyFileSync(fakeExecutable(home, { owned: false, touch: marker }), dest);
    const out = installLifecycleIntegrations(pathsWith(fakeNative(home)), { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ hooks: null, notify: null });
    expect(out.codexNative.copy?.state).toBe('foreign');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('never runs a destination wmux does not own, even when this build ships no binary', () => {
    writeCodexConfig('model = "o3"\n');
    const dest = path.join(home, '.wmux', 'hooks', codexNativeBasename());
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const marker = path.join(home, 'ran');
    fs.copyFileSync(fakeExecutable(home, { owned: false, touch: marker }), dest);
    const out = installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ hooks: null, notify: null });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a fired hooks block with no install stamp keeps that evidence over repeated runs', () => {
    writeCodexConfig('model = "o3"\n');
    installLifecycleIntegrations(pathsWith(null), { codexVersionOutput: VERSION_OK });
    // A block from before the stamp existed (a manual install) that fires.
    fs.unlinkSync(path.join(getWmuxHomeDir(), 'codex-hooks-install.json'));
    logFiring();
    const paths = pathsWith(fakeNative(home));
    for (let run = 0; run < 2; run++) {
      const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
      expect(out.codexHooks?.wrote, `run ${run}`).toBe(false);
      expect(hookBlock().native, `run ${run}`).toBeNull();
      expect(statusLifecycleIntegrations(paths).codexHooks.state, `run ${run}`).toBe('active');
    }
  });

  it('an isolated instance leaves the entries\' runtime as it is and copies nothing', () => {
    writeCodexConfig('model = "o3"\n');
    process.env.WMUX_DATA_SUFFIX = '-iso';
    const out = installLifecycleIntegrations(pathsWith(fakeNative(home)), { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ copy: null, hooks: undefined, notify: undefined });
    expect(fs.existsSync(path.join(home, '.wmux', 'hooks', codexNativeBasename()))).toBe(false);
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
  });

  it('copies nothing when Codex is not set up', () => {
    const out = installLifecycleIntegrations(pathsWith(fakeNative(home)), { codexVersionOutput: VERSION_OK });
    expect(out.codexNative).toMatchObject({ copy: null, reason: 'Codex is not set up' });
    expect(fs.existsSync(path.join(home, '.wmux', 'hooks', codexNativeBasename()))).toBe(false);
  });

  it('boot refreshes the copy after an upgrade changed a bridge, so notify stays native', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const first = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const copy = first.codexNative.notify!;
    // The upgrade: boot refreshed the notify bridge; the new build's binary
    // was ported from it.
    fs.appendFileSync(paths.codex.destinationPath, '\n// the next release\n');
    const shipped = fakeNative(home, { notify: lfSha(paths.codex.destinationPath) });
    expect(codexNativeCopyInUse(home, copy)).toBe(true);
    const out = await refreshCodexNativeAtBoot(pathsWith(shipped));
    expect(out).toMatchObject({ state: 'checked', reason: null, notify: { wrote: false } });
    expect(fs.readFileSync(copy).equals(fs.readFileSync(shipped))).toBe(true);
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe(copy);
  });

  // Windows refuses to replace a running exe by a rename over it.
  it.runIf(isWin)('boot refreshes the copy while Codex runs it, and sweeps the old one once it has ended', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const copy = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK }).codexNative.notify!;
    fs.appendFileSync(paths.codex.destinationPath, '\n// the next release\n');
    const shipped = fakeNative(home, { notify: lfSha(paths.codex.destinationPath) });
    const running = spawn(copy, [STAY], { stdio: 'ignore', windowsHide: true });
    const ended = new Promise((resolve) => { running.once('exit', resolve); });
    try {
      await new Promise((resolve, reject) => { running.once('spawn', resolve); running.once('error', reject); });
      const out = await refreshCodexNativeAtBoot(pathsWith(shipped));
      expect(out).toMatchObject({ state: 'checked', copy: { action: 'refreshed' }, reason: null });
      expect(running.exitCode).toBeNull();
      expect(fs.readFileSync(copy).equals(fs.readFileSync(shipped))).toBe(true);
      expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe(copy);
    } finally {
      running.kill();
      await ended;
    }
    const asides = () => fs.readdirSync(path.dirname(copy)).filter((f) => f.includes('.previous-'));
    await refreshCodexNativeAtBoot(pathsWith(shipped));
    expect(asides()).toEqual([]);
  });

  it('boot keeps notify on the copy when the refresh fails, and the next start refreshes it', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const copy = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK }).codexNative.notify!;
    // The older copy no longer matches the bridge beside it.
    fs.appendFileSync(paths.codex.destinationPath, '\n// the next release\n');
    const shipped = fakeNative(home, { notify: lfSha(paths.codex.destinationPath) });
    const text = readConfig();
    const unreadable = path.join(home, 'unreadable');
    fs.mkdirSync(unreadable);
    const out = await refreshCodexNativeAtBoot(pathsWith(unreadable));
    expect(out).toMatchObject({ state: 'checked', copy: { state: 'error' }, notify: { wrote: false }, reason: expect.stringContaining('could not refresh the copy') });
    expect(readConfig()).toBe(text);
    expect(await refreshCodexNativeAtBoot(pathsWith(shipped))).toMatchObject({ copy: { action: 'refreshed' }, reason: null });
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe(copy);
  });

  // A new file's first run is when an antivirus scan is slowest.
  it('boot keeps notify on a refreshed copy whose self-test times out, records nothing, and the next start tests it again', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const copy = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK }).codexNative.notify!;
    fs.appendFileSync(paths.codex.destinationPath, '\n// the next release\n');
    const slow = path.join(home, 'slow');
    fs.writeFileSync(slow, '');
    const shipped = fakeNative(home, { notify: lfSha(paths.codex.destinationPath) }, slow);
    const text = readConfig();
    const out = await refreshCodexNativeAtBoot(pathsWith(shipped), 300);
    expect(out).toMatchObject({ state: 'checked', copy: { action: 'refreshed' }, native: true, notify: { wrote: false }, reason: expect.stringContaining('no answer in 300 ms') });
    expect(readConfig()).toBe(text);
    expect(cachedCodexSelfTest(copy)).toBeNull();
    fs.unlinkSync(slow);
    expect(await refreshCodexNativeAtBoot(pathsWith(shipped))).toMatchObject({ copy: { action: 'none' }, notify: { wrote: false }, reason: null });
    expect(cachedCodexSelfTest(copy)).toContain('wmux-codex protocol 1');
  });

  it('boot moves notify to node when the refreshed copy cannot start', async () => {
    writeCodexConfig('model = "o3"\n');
    installLifecycleIntegrations(pathsWith(fakeNative(home)), { codexVersionOutput: VERSION_OK });
    const broken = path.join(home, 'broken');
    // NUL bytes: no shell falls back to reading it as a script.
    fs.writeFileSync(broken, Buffer.from('\0\0wmux-managed: native-hooks\0'));
    const out = await refreshCodexNativeAtBoot(pathsWith(broken));
    expect(out).toMatchObject({ state: 'checked', native: false, notify: { wrote: true }, reason: 'self-test did not run' });
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
  });

  it('boot moves notify to node when the shipped binary does not match the refreshed bridge', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    fs.appendFileSync(paths.codex.destinationPath, '\n// the next release\n');
    const out = await refreshCodexNativeAtBoot(pathsWith(fakeNative(home)));
    expect(out).toMatchObject({ state: 'checked', notify: { wrote: true } });
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
  });

  it('boot installs no copy where no entry runs one, and registers as before', async () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = await refreshCodexNativeAtBoot(paths);
    expect(out.state).toBe('not-in-use');
    expect(out.notify.wrote).toBe(true);
    expect(fs.existsSync(paths.codexNative!.destinationPath)).toBe(false);
    expect(getNotify(parseConfig(readConfig(), 'toml'))?.[0]).toBe('node');
  });

  it('a caller that does not check never runs the binary: it reads the cached self-test or keeps the entry', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    const out = installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const copy = out.codexNative.notify!;
    // Replace the copy with one that records being run, keep its bytes'
    // size and mtime out of the cache, and change the bridge.
    const ran = path.join(home, 'ran');
    fs.copyFileSync(fakeExecutable(home, { owned: true, touch: ran }), copy);
    fs.appendFileSync(paths.codex.destinationPath, '\n// changed\n');
    expect(registerCodexNotify(home, paths.codex.destinationPath).wrote).toBe(false);
    expect(fs.existsSync(ran)).toBe(false);
  });

  it('a caller that does not check keeps a working native entry as it is', () => {
    writeCodexConfig('model = "o3"\n');
    const paths = pathsWith(fakeNative(home));
    installLifecycleIntegrations(paths, { codexVersionOutput: VERSION_OK });
    const text = readConfig();
    expect(registerCodexNotify(home, paths.codex.destinationPath).wrote).toBe(false);
    expect(readConfig()).toBe(text);
  });
});

describe('checkCodexNativePins', () => {
  it('passes nothing for a binary that is missing or answers something else', () => {
    const bridges = {
      hooks: path.join(BIN, 'wmux-codex-hooks-bridge.mjs'),
      notify: path.join(BIN, 'wmux-codex-notify.mjs'),
      thread: path.join(BIN, 'wmux-codex-thread.mjs'),
    };
    expect(checkCodexNativePins(path.join(home, 'nope'), bridges)).toEqual({ hooks: false, notify: false, reason: 'not installed' });
    expect(checkCodexNativePins(process.execPath, bridges).hooks).toBe(false);
  });

  // The real binary, when one is built: its pins are the shipped bridges'.
  const built = [
    path.join(REPO, 'core', 'wmux-native', 'target', 'debug', isWin ? 'wmux-native.exe' : 'wmux-native'),
    path.join(REPO, 'core', 'wmux-native', 'target', 'release', isWin ? 'wmux-native.exe' : 'wmux-native'),
  ].find((p) => fs.existsSync(p));
  it.skipIf(!built)('the built wmux-native passes for the bridges in this checkout', () => {
    const result = checkCodexNativePins(built!, {
      hooks: path.join(BIN, 'wmux-codex-hooks-bridge.mjs'),
      notify: path.join(BIN, 'wmux-codex-notify.mjs'),
      thread: path.join(BIN, 'wmux-codex-thread.mjs'),
    });
    expect(result).toEqual({ hooks: true, notify: true, reason: null });
  });
});
