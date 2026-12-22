// The Claude hook entries in their native form, against a throwaway home and a
// stand-in for wmux-native. Nothing here touches the real ~/.claude or ~/.wmux.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import {
  applyRuntimeFlag,
  claudeHookRuntimeReport,
  hookSetStatus,
  installHooks,
  installHookTargetsWithNative,
  installHooksWithNative,
  isPermissionGateInstalled,
  nativeFromRefusal,
  refreshClaudeNativeAtBoot,
  refreshClaudeNativeAtBootFor,
  removeHooks,
  statusHooks,
  updateHooksWithNative,
  type HookTarget,
  type SetupHooksPaths,
} from '../setupHooks';
import { probeKey, recordProbe, sha256Of } from '../../../shared/probedNative';
// No real `claude --version`: the Interrupt entry is setupHooks.interrupt.test.ts's.
vi.mock('../../../main/claude/resolveClaudeExecutable', async (importOriginal) => ({ ...(await importOriginal<object>()), claudeInstalls: async () => [] }));
import { CLAUDE_RUNTIME_FILE, claudeHookCopyPath, claudeSelfTestLine, writeClaudeRuntime } from '../../../shared/hooks/claudeNativeHook';

let root = '';
let paths: SetupHooksPaths;
let copy = '';

const settings = () => JSON.parse(fs.readFileSync(paths.settingsPath, 'utf8')) as { hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>>; [k: string]: unknown };
const commands = () => Object.values(settings().hooks).flat().flatMap((g) => g.hooks.map((h) => h.command));

/** A stand-in for wmux-native whose --self-test prints `line` after `delay` s. */
function shipNative(line: string | null, delay = 0): void {
  const answer = line === null ? '' : `echo '${line}'`;
  fs.writeFileSync(paths.nativeSource as string, `#!/bin/sh\n# wmux-managed: native-hooks\nif [ "$1" = --self-test ]; then sleep ${delay}; ${answer}; fi\nexit 0\n`, { mode: 0o755 });
}
const goodLine = () => claudeSelfTestLine(paths.bridgeSource) as string;

beforeEach(() => {
  // As the installed app: no data suffix (isolateDataDir sets one for every
  // test; every path here is a temp one already). Cases that need a suffix
  // stub their own.
  vi.stubEnv('WMUX_DATA_SUFFIX', '');
  // A space in the home: every path in a command must stay quoted.
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux claude native-'));
  const resources = path.join(root, 'app', 'Resources');
  fs.mkdirSync(path.join(resources, 'cli-bundle'), { recursive: true });
  fs.mkdirSync(path.join(resources, 'native-hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  const bridgeSource = path.join(resources, 'cli-bundle', 'wmux-bridge.mjs');
  fs.writeFileSync(bridgeSource, '// wmux-bridge.mjs stand-in\n');
  paths = {
    settingsPath: path.join(root, 'home', '.claude', 'settings.json'),
    bridgeDest: path.join(root, 'home', '.wmux', 'hooks', 'wmux-bridge.mjs'),
    bridgeSource,
    nativeSource: path.join(resources, 'native-hooks', 'wmux-native'),
  };
  copy = claudeHookCopyPath(paths.bridgeDest);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * The ownership checks as wmux shipped them before the native form
 * (src/cli/commands/setupHooks.ts on main at 138cb615c: isWmuxLeaf and
 * isWmuxLeafWithTail). An older wmux must keep reading the native entries as
 * its own: status ok, and `setup-hooks` / `--remove` strip them.
 */
const ownedAsShipped = (command: string) => command.includes('wmux-bridge.mjs');
const tailAsShipped = (command: string, tail: string) => ownedAsShipped(command) && command.trim().endsWith(tail);

describe.skipIf(process.platform === 'win32')('the native form', () => {
  it('runs the copy with the bridge as argv[1], quoted, and stays wmux\'s to an older wmux', async () => {
    shipNative(goodLine());
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(outcome).toMatchObject({ ok: true, native: copy, nativeReason: null });
    expect(settings().hooks.Stop[0].hooks[0].command).toBe(`"${copy}" "${paths.bridgeDest}" Stop`);
    const gate = settings().hooks.PreToolUse.find((g) => g.matcher === '');
    expect(gate?.hooks[0].command).toBe(`"${copy}" "${paths.bridgeDest}" PreToolUse --permission-gate`);
    for (const command of commands()) expect(ownedAsShipped(command)).toBe(true);
    expect(tailAsShipped(gate?.hooks[0].command as string, 'PreToolUse --permission-gate')).toBe(true);
    expect(statusHooks(paths)).toMatchObject({ nativeAvailable: true, runtime: 'native', updateAvailable: false });
  });

  it('stays on node when the copy does not pass, and says why', async () => {
    shipNative(`wmux-claude-hook protocol 1 pin ${'0'.repeat(64)}`);
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(outcome.native).toBeNull();
    expect(outcome.nativeReason).toMatch(/self-test failed/);
    for (const command of commands()) expect(command.startsWith('node "')).toBe(true);
    expect(statusHooks(paths)).toMatchObject({ nativeAvailable: false, updateAvailable: false });
  });

  it('writes the node form from an isolated instance, even with a passing copy in place', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: true });
    expect(outcome).toMatchObject({ native: null, nativeReason: 'an isolated instance writes the node form' });
    for (const command of commands()) expect(command.startsWith('node "')).toBe(true);
  });

  it('prepares the copy before settings.json is read: a write made meanwhile is kept', async () => {
    shipNative(goodLine(), 1);
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ model: 'before' }));
    const pending = installHooksWithNative(paths, undefined, { suffixed: false });
    const hooksDir = path.dirname(paths.bridgeDest);
    const deadline = Date.now() + 10_000;
    while (!(fs.existsSync(hooksDir) && fs.readdirSync(hooksDir).some((f) => f.includes('.staged-')))) {
      expect(Date.now()).toBeLessThan(deadline);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Another writer (Claude Code, the user) while the self-test runs.
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ model: 'during', theme: 'dark' }));
    expect((await pending).native).toBe(copy);
    expect(settings()).toMatchObject({ model: 'during', theme: 'dark' });
    expect(settings().hooks.Stop[0].hooks[0].command.startsWith(`"${copy}"`)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('which form is current', () => {
  it('a node install reads as outdated once the copy passes, and Update moves it in place', async () => {
    installHooks(paths);
    fs.writeFileSync(paths.settingsPath, JSON.stringify({ ...settings(), hooks: { ...settings().hooks, Stop: [{ matcher: '', hooks: [{ command: 'echo theirs' }] }, ...settings().hooks.Stop] } }));
    expect(statusHooks(paths).updateAvailable).toBe(false);
    shipNative(goodLine());
    const outcome = await updateHooksWithNative(paths, { suffixed: false });
    expect(outcome.native).toBe(copy);
    expect(outcome.updated).toContain('Stop');
    // The user's group keeps its place; ours is rewritten, not duplicated.
    expect(settings().hooks.Stop.map((g) => g.hooks[0].command)).toEqual(['echo theirs', `"${copy}" "${paths.bridgeDest}" Stop`]);
    expect(statusHooks(paths)).toMatchObject({ nativeAvailable: true, updateAvailable: false });
  });

  it('native entries whose copy is gone read as outdated, and Update puts them back on node', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.unlinkSync(copy);
    fs.unlinkSync(paths.nativeSource as string);
    const status = statusHooks(paths);
    expect(status).toMatchObject({ nativeAvailable: false, updateAvailable: true });
    expect(status.hooks.every((h) => h.state === 'outdated')).toBe(true);
    const outcome = await updateHooksWithNative(paths, { suffixed: false });
    expect(outcome).toMatchObject({ ok: true, native: null });
    for (const command of commands()) expect(command.startsWith('node "')).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('rollback: --runtime node', () => {
  it('moves the entries back to node on the next install and keeps them there; native brings them back', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(applyRuntimeFlag(paths, 'node', false)).toBeNull();
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(outcome.nativeReason).toMatch(/runtime set to node/);
    for (const command of commands()) expect(command.startsWith('node "')).toBe(true);
    // The copy stays on disk; status does not offer an update back to it.
    expect(fs.existsSync(copy)).toBe(true);
    expect(statusHooks(paths)).toMatchObject({ runtime: 'node', nativeAvailable: true, updateAvailable: false });
    expect(applyRuntimeFlag(paths, 'native', false)).toBeNull();
    expect((await installHooksWithNative(paths, undefined, { suffixed: false })).native).toBe(copy);
  });

  it('is written only by an installed wmux\'s CLI, not suffixed', () => {
    const runtimeFile = path.join(path.dirname(paths.bridgeDest), CLAUDE_RUNTIME_FILE);
    expect(applyRuntimeFlag(paths, 'node', true)).toMatch(/ignored: an isolated instance/);
    const checkout = { ...paths, bridgeSource: path.join(root, 'repo', 'integrations', 'claude', 'bin', 'wmux-bridge.mjs') };
    expect(applyRuntimeFlag(checkout, 'node', false)).toMatch(/ignored: a CLI that is not an installed wmux's/);
    expect(fs.existsSync(runtimeFile)).toBe(false);
    writeClaudeRuntime(path.dirname(paths.bridgeDest), 'native');
    expect(applyRuntimeFlag(checkout, 'node', false)).not.toBeNull();
    expect(fs.readFileSync(runtimeFile, 'utf8')).toBe('native\n');
  });
});

// #970's guard for `wmux web --allow-input`: a gate entry that cannot run
// raises no approval, so it must not read as installed.
describe.skipIf(process.platform === 'win32')('isPermissionGateInstalled with the native form', () => {
  it('is true while the copy passes for the bridge beside it, false once it is missing or failed', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(true);
    // The self-test recorded as failing for these bytes.
    recordProbe(path.dirname(copy), probeKey(sha256Of(fs.readFileSync(copy)), goodLine()), 'fail');
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(false);
    fs.unlinkSync(copy);
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(false);
  });

  // A copy never checked against the bridge beside it hands each run to node
  // (its pin differs), where the gate still raises: nothing proves it broken.
  it('stays true when the bridge beside the copy is not one it was checked against', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.writeFileSync(paths.bridgeDest, '// another bridge\n');
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(true);
  });

  // With the bridge gone the install is broken (`wmux setup-hooks` restores
  // it), so the gate is not counted, though the copy would still answer
  // natively.
  it('is false when no bridge is beside a copy that passed', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.unlinkSync(paths.bridgeDest);
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(false);
  });

  // Bytes with no recorded self-test: not known to run, so the guard warns.
  it('is false for a copy with no recorded self-test', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.appendFileSync(copy, '# other bytes\n');
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(false);
  });

  it('is false for a copy that passed but can no longer be executed', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.chmodSync(copy, 0o600);
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(false);
  });
});

// An app update ships a new binary: the copy the entries run follows it at
// boot, as the bridge beside it does, and settings.json is never written.
describe.skipIf(process.platform === 'win32')('refreshClaudeNativeAtBoot', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const settingsSnapshot = () => ({ bytes: fs.readFileSync(paths.settingsPath, 'utf8'), mtime: fs.statSync(paths.settingsPath).mtimeMs });

  it('refreshes an installed copy to the shipped build once it passes, and writes no settings', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const before = settingsSnapshot();
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('up-to-date');
    fs.appendFileSync(paths.nativeSource as string, '# the next release\n');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('refreshed');
    expect(fs.readFileSync(copy).equals(fs.readFileSync(paths.nativeSource as string))).toBe(true);
    expect(settingsSnapshot()).toEqual(before);
  });

  it('keeps the copy in place when the shipped build does not pass', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const working = fs.readFileSync(copy);
    shipNative('wmux-claude-hook protocol 2 pin x');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('kept');
    expect(fs.readFileSync(copy).equals(working)).toBe(true);
  });

  it('installs nothing where there is no copy, or a file wmux did not write', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('not-installed');
    expect(fs.existsSync(copy)).toBe(false);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, 'someone else\'s program');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('not-installed');
    expect(fs.readFileSync(copy, 'utf8')).toBe('someone else\'s program');
  });

  // Every entry fails without it, and nothing else brings it back.
  it('puts back a copy the entries name that is gone, after a fresh pass, and writes no settings', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const before = settingsSnapshot();
    fs.unlinkSync(copy);
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('restored');
    expect(fs.readFileSync(copy).equals(fs.readFileSync(paths.nativeSource as string))).toBe(true);
    expect(settingsSnapshot()).toEqual(before);
    // Nothing names it: a copy that is gone stays gone.
    installHooks(paths);
    fs.unlinkSync(copy);
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('not-installed');
    expect(fs.existsSync(copy)).toBe(false);
  });

  it('says so when a copy the entries name is gone and cannot be put back', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    fs.unlinkSync(copy);
    for (const bridge of ['failed', 'no-source'] as const) expect(await refreshClaudeNativeAtBoot(paths, bridge)).toBe('missing');
    shipNative('wmux-claude-hook protocol 2 pin x');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('missing');
    fs.unlinkSync(paths.nativeSource as string);
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('missing');
    expect(fs.existsSync(copy)).toBe(false);
  });

  // A new copy pins this build's bridge: with that bridge not in place, or
  // no native entry naming the copy, the probe is not run at all.
  it('leaves the copy alone while the bridge is stale or no native entry names it', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const working = fs.readFileSync(copy);
    fs.appendFileSync(paths.nativeSource as string, '# the next release\n');
    for (const bridge of ['failed', 'no-source'] as const) {
      expect(await refreshClaudeNativeAtBoot(paths, bridge)).toBe('stale-bridge');
    }
    installHooks(paths);
    expect(commands().every((c) => c.startsWith('node '))).toBe(true);
    expect(await refreshClaudeNativeAtBoot(paths, 'refreshed')).toBe('not-in-use');
    expect(fs.readFileSync(copy).equals(working)).toBe(true);
  });

  it('touches nothing from an isolated instance', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    const working = fs.readFileSync(copy);
    fs.appendFileSync(paths.nativeSource as string, '# the next release\n');
    vi.stubEnv('WMUX_DATA_SUFFIX', '-dogfood');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('isolated');
    expect(fs.readFileSync(copy).equals(working)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('claudeHookRuntimeReport: the states doctor and --status show', () => {
  const state = (opts: { hasNode?: boolean; platform?: NodeJS.Platform } = {}) =>
    claudeHookRuntimeReport(paths, { hasNode: () => opts.hasNode ?? true, platform: opts.platform });
  const installNative = async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
  };

  it('native, node, runtime node and none', async () => {
    expect(state()).toMatchObject({ state: 'none', severity: 'ok' });
    installHooks(paths);
    expect(state()).toMatchObject({ state: 'node', severity: 'ok', detail: 'node' });
    writeClaudeRuntime(path.dirname(paths.bridgeDest), 'node');
    expect(state()).toMatchObject({ state: 'runtime-node', severity: 'ok' });
    writeClaudeRuntime(path.dirname(paths.bridgeDest), 'native');
    await installNative();
    expect(state()).toMatchObject({ state: 'native', severity: 'ok', detail: `native: ${copy}` });
  });

  it('mixed, a missing copy and a failed one', async () => {
    await installNative();
    const raw = settings();
    raw.hooks.Stop[0].hooks[0].command = `node "${paths.bridgeDest}" Stop`;
    fs.writeFileSync(paths.settingsPath, JSON.stringify(raw));
    expect(state()).toMatchObject({ state: 'mixed', severity: 'warn' });
    await installHooksWithNative(paths, undefined, { suffixed: false });
    recordProbe(path.dirname(copy), probeKey(sha256Of(fs.readFileSync(copy)), goodLine()), 'fail');
    expect(state()).toMatchObject({ state: 'copy-failed', severity: 'fail' });
    fs.unlinkSync(copy);
    expect(state()).toMatchObject({ state: 'copy-missing', severity: 'fail' });
  });

  // A failure recorded for the bridge beside the copy, by bytes that passed
  // for another bridge, is a pin mismatch: each run hands over to node, where
  // the hooks and the gate still work.
  it('a failure for this bridge after a pass for another reads as a pin mismatch, and the gate stays installed', async () => {
    await installNative();
    fs.writeFileSync(paths.bridgeDest, '// a newer bridge\n');
    const besideLine = claudeSelfTestLine(paths.bridgeDest) as string;
    recordProbe(path.dirname(copy), probeKey(sha256Of(fs.readFileSync(copy)), besideLine), 'fail');
    expect(state()).toMatchObject({ state: 'pin-mismatch', severity: 'warn' });
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(true);
  });

  it('no bridge beside a copy that passed: the runs stay native, and nothing can hand them over', async () => {
    await installNative();
    fs.unlinkSync(paths.bridgeDest);
    const report = state();
    expect(report).toMatchObject({ state: 'native', severity: 'warn' });
    expect(report.detail).toMatch(/no bridge beside it/);
    fs.writeFileSync(path.join(path.dirname(copy), 'native-disabled'), '');
    expect(state()).toMatchObject({ state: 'node-missing', severity: 'warn' });
  });

  // New bytes in place with no record (a hand copy, a record cleared): not
  // known to fail, nor to hand over; the self-test checks them.
  it('a copy with no recorded self-test: native, unchecked, and how to check it', async () => {
    await installNative();
    fs.appendFileSync(copy, '# other bytes\n');
    const report = state();
    expect(report).toMatchObject({ state: 'native', severity: 'warn' });
    expect(report.detail).toMatch(/no self-test is recorded/);
    expect(report.detail).toContain('wmux setup-hooks --reprobe');
  });

  it('a bridge the copy does not pin, and the kill switch: a hand-over to node, or native runs with no node', async () => {
    await installNative();
    fs.writeFileSync(paths.bridgeDest, '// an older bridge\n');
    expect(state()).toMatchObject({ state: 'pin-mismatch', severity: 'warn' });
    expect(state({ hasNode: false })).toMatchObject({ state: 'node-missing', severity: 'warn' });
    expect(state({ hasNode: false }).detail).toMatch(/not the one it was made from/);
    fs.copyFileSync(paths.bridgeSource as string, paths.bridgeDest);
    fs.writeFileSync(path.join(path.dirname(copy), 'native-disabled'), '');
    expect(state()).toMatchObject({ state: 'kill-switch', severity: 'ok' });
    expect(state({ hasNode: false })).toMatchObject({ state: 'node-missing', severity: 'warn' });
    expect(state({ hasNode: false }).detail).toMatch(/native-disabled/);
    expect(statusHooks(paths).hookRuntime.state).toMatch(/kill-switch|node-missing/);
  });
});

// An isolated instance writes the node form; its status must expect that
// form too, or its Update offer never clears.
describe.skipIf(process.platform === 'win32')('status in an isolated instance', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('expects the node form it writes, even with a passing copy in place', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: false });
    vi.stubEnv('WMUX_DATA_SUFFIX', '-iso');
    await installHooksWithNative(paths);
    for (const command of commands()) expect(command.startsWith('node "')).toBe(true);
    expect(statusHooks(paths)).toMatchObject({ nativeAvailable: true, updateAvailable: false });
    expect(statusHooks(paths).hooks.every((h) => h.state === 'ok')).toBe(true);
  });
});

// Nothing to write, so nothing to copy or run: a corrupt settings.json, or a
// plugin that owns the hooks (whose hooks.json runs node).
describe.skipIf(process.platform === 'win32')('when no entries will be written', () => {
  it('copies and runs nothing, and reports no native runner', async () => {
    shipNative(goodLine());
    fs.writeFileSync(paths.settingsPath, '{ not json');
    const corrupt = await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(corrupt.ok).toBe(false);
    expect(corrupt.native).toBeUndefined();
    expect(fs.existsSync(copy)).toBe(false);
    expect((await updateHooksWithNative(paths, { suffixed: false })).ok).toBe(false);
    expect(fs.existsSync(copy)).toBe(false);

    fs.writeFileSync(paths.settingsPath, '{}');
    const manifest = path.join(path.dirname(paths.settingsPath), 'plugins', 'installed_plugins.json');
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ plugins: { 'wmux-claude-integration@wmux': [{}] } }));
    const plugin = await installHooksWithNative(paths, undefined, { suffixed: false });
    expect(plugin).toMatchObject({ ok: true, pluginDetected: true });
    expect(plugin.native).toBeUndefined();
    expect(fs.existsSync(copy)).toBe(false);
  });
});

describe('--native-from', () => {
  it('names a file that exists, or the command stops before anything is written', () => {
    expect(nativeFromRefusal(path.join(root, 'core', 'target', 'relase', 'wmux-native'))).toMatch(/no file at/);
    expect(nativeFromRefusal(root)).toMatch(/no file at/);
    fs.writeFileSync(path.join(root, 'wmux-native'), 'x');
    expect(nativeFromRefusal(path.join(root, 'wmux-native'))).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('every Claude folder through the native path (#3221 with #3186)', () => {
  const account = (name: string): HookTarget => {
    const configDir = path.join(root, 'home', name);
    fs.mkdirSync(configDir, { recursive: true });
    const settingsPath = path.join(configDir, 'settings.json');
    return { kind: 'account', label: name, configDir, settingsPath, paths: { ...paths, settingsPath } };
  };
  const primary = (): HookTarget => ({ kind: 'default', label: '~/.claude', configDir: path.dirname(paths.settingsPath), settingsPath: paths.settingsPath, paths });
  const commandsOf = (settingsPath: string) => Object.values((JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }).hooks)
    .flat().flatMap((g) => g.hooks.map((h) => h.command));

  it('every folder\'s entries name the one copy', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    const results = await installHookTargetsWithNative([primary(), account('acct-a'), account('acct-b')], undefined, { suffixed: false });
    expect(results.map((r) => r.outcome)).toEqual(results.map(() => expect.objectContaining({ ok: true, native: copy })));
    for (const { target } of results) {
      expect(commandsOf(target.settingsPath).every((c) => c.startsWith(`"${copy}" "${paths.bridgeDest}" `))).toBe(true);
    }
  });

  it('a folder whose write throws fails only itself; the others still name the copy', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    const broken = account('acct-broken');
    // A read-only folder: settings.json reads as absent, and its write throws.
    fs.chmodSync(path.dirname(broken.settingsPath), 0o555);
    try {
      const results = await installHookTargetsWithNative([primary(), broken, account('acct-ok')], undefined, { suffixed: false });
      expect(results[1].outcome).toMatchObject({ ok: false });
      expect(results[1].outcome.error).toMatch(/EACCES|EPERM|permission/i);
      expect(results[0].outcome).toMatchObject({ ok: true, native: copy });
      expect(results[2].outcome).toMatchObject({ ok: true, native: copy });
    } finally {
      fs.chmodSync(path.dirname(broken.settingsPath), 0o755);
    }
  });

  it('a folder that writes no entries reports no copy', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    const corrupt = account('acct-corrupt');
    fs.writeFileSync(corrupt.settingsPath, '{ not json');
    const results = await installHookTargetsWithNative([primary(), corrupt], undefined, { suffixed: false });
    expect(results[0].outcome).toMatchObject({ ok: true, native: copy });
    expect(results[1].outcome.native).toBeUndefined();
  });

  it('the boot refresh is judged against whichever folder\'s entries name the copy', async () => {
    vi.stubEnv('WMUX_DATA_SUFFIX', '');
    shipNative(goodLine());
    const a = account('acct-a');
    await installHookTargetsWithNative([primary(), a], undefined, { suffixed: false });
    // The primary goes back to node: only the account names the copy now.
    installHooks(paths);
    expect(commands().every((c) => c.startsWith('node '))).toBe(true);
    fs.appendFileSync(paths.nativeSource as string, '# the next release\n');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('not-in-use');
    expect(await refreshClaudeNativeAtBootFor([primary(), a], 'up-to-date')).toBe('refreshed');
    expect(fs.readFileSync(copy).equals(fs.readFileSync(paths.nativeSource as string))).toBe(true);
    // No folder names it: the first target's answer says why nothing ran.
    installHooks(a.paths);
    expect(await refreshClaudeNativeAtBootFor([primary(), a], 'up-to-date')).toBe('not-in-use');
  });
});

type Leaf = { type: string; command: string; args?: string[] };
const leaves = () => Object.values(settings().hooks).flat().flatMap((g) => g.hooks as Leaf[]);
const CURRENT_CLAUDE = async () => ['2.1.340 (Claude Code)'];

// Windows, with the platform injected so the stand-in runs here: the entries
// start the .exe copy in exec form, which no shell parses (#1882).
describe.skipIf(process.platform === 'win32')('Windows entries: exec form', () => {
  const exe = () => claudeHookCopyPath(paths.bridgeDest, 'win32');
  const installWin = (claudeVersions: () => Promise<Array<string | null>> = CURRENT_CLAUDE) => installHooksWithNative(paths, undefined, { suffixed: false, platform: 'win32', claudeVersions });

  it('name wmux-claude-hook.exe as command, with the bridge and the argv tail as args', async () => {
    shipNative(goodLine());
    const outcome = await installWin();
    expect(outcome).toMatchObject({ ok: true, native: exe(), nativeReason: null });
    expect(settings().hooks.Stop[0].hooks[0]).toEqual({ type: 'command', command: exe(), args: [paths.bridgeDest, 'Stop'] });
    const gate = settings().hooks.PreToolUse.find((g) => g.matcher === '');
    expect(gate?.hooks[0]).toEqual({ type: 'command', command: exe(), args: [paths.bridgeDest, 'PreToolUse', '--permission-gate'] });
    // Every path with its space, unquoted: there is no shell to quote for.
    for (const leaf of leaves()) {
      expect(leaf.command).toBe(exe());
      expect(leaf.args?.[0]).toBe(paths.bridgeDest);
      expect(leaf.args?.join('')).not.toContain('"');
    }
    expect(hookSetStatus(settings(), 'native').hooks.every((h) => h.state === 'ok')).toBe(true);
    expect(hookSetStatus(settings(), 'node').hooks.every((h) => h.state === 'outdated')).toBe(true);
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(true);
  });

  it('are wmux\'s own: a node install replaces them, and --remove takes them, leaving the user\'s', async () => {
    shipNative(goodLine());
    await installWin();
    const raw = settings();
    raw.hooks.Stop[0].hooks.push({ command: 'echo theirs' });
    fs.writeFileSync(paths.settingsPath, JSON.stringify(raw));
    const count = leaves().length;
    installHooks(paths);
    expect(leaves().length).toBe(count);
    expect(leaves().filter((l) => l.command !== 'echo theirs').every((l) => l.command.startsWith('node "') && l.args === undefined)).toBe(true);
    await installWin();
    expect(leaves().filter((l) => l.args !== undefined).length).toBe(count - 1);
    expect(removeHooks(paths)).toMatchObject({ ok: true, removed: count - 1 });
    expect(leaves()).toEqual([{ command: 'echo theirs' }]);
  });

  it('stay on node while any Claude Code there predates exec form; an unreadable version does not hold them', async () => {
    shipNative(goodLine());
    const old = await installWin(async () => ['2.1.340 (Claude Code)', '2.1.138 (Claude Code)']);
    expect(old.native).toBeNull();
    // The version alone, not the raw line: "(Claude Code)" once.
    expect(old.nativeReason).toBe('Claude Code 2.1.138 cannot start the native entries without a shell (needs 2.1.139 or later)');
    expect(fs.existsSync(exe())).toBe(false);
    for (const leaf of leaves()) expect(leaf.command.startsWith('node "')).toBe(true);
    expect((await installWin(async () => [null])).native).toBe(exe());
    expect((await installWin(async () => [])).native).toBe(exe());
  });

  // CodeRabbit on #3628: with a passing copy in place, an install that finds
  // an old Claude Code writes node, so status must expect node too, or the
  // Update offer never clears.
  it('after a refusal for an old Claude Code, status expects node until an install finds none', async () => {
    shipNative(goodLine());
    expect((await installWin()).native).toBe(exe());
    const OLD = async () => ['2.1.138 (Claude Code)'];
    expect((await installWin(OLD)).native).toBeNull();
    const status = statusHooks(paths, { platform: 'win32' });
    expect(status).toMatchObject({ nativeAvailable: true, updateAvailable: false });
    expect(status.hooks.every((h) => h.state === 'ok')).toBe(true);
    expect(status.hookRuntime).toMatchObject({ state: 'node', severity: 'ok', detail: expect.stringContaining('2.1.138') });
    const update = await updateHooksWithNative(paths, { suffixed: false, platform: 'win32', claudeVersions: OLD });
    expect(update).toMatchObject({ ok: true, native: null, updated: [] });
    // Claude Code updated: the next install goes native, and status agrees.
    expect((await installWin()).native).toBe(exe());
    expect(statusHooks(paths, { platform: 'win32' })).toMatchObject({ nativeAvailable: true, updateAvailable: false });
    expect(statusHooks(paths, { platform: 'win32' }).hookRuntime).toMatchObject({ state: 'native' });
  });

  it('an isolated instance records no refusal in the shared hooks folder', async () => {
    shipNative(goodLine());
    await installHooksWithNative(paths, undefined, { suffixed: true, platform: 'win32', claudeVersions: async () => ['2.1.138 (Claude Code)'] });
    expect(fs.existsSync(path.join(path.dirname(paths.bridgeDest), 'claude-exec-refused'))).toBe(false);
  });

  it('Update moves node entries to exec form, once', async () => {
    installHooks(paths);
    shipNative(goodLine());
    const outcome = await updateHooksWithNative(paths, { suffixed: false, platform: 'win32', claudeVersions: CURRENT_CLAUDE });
    expect(outcome.native).toBe(exe());
    expect(outcome.updated.length).toBeGreaterThan(0);
    expect(leaves().every((l) => l.command === exe())).toBe(true);
    const again = await updateHooksWithNative(paths, { suffixed: false, platform: 'win32', claudeVersions: CURRENT_CLAUDE });
    expect(again.updated).toEqual([]);
  });

  it('carry the marker in args only, so a wmux older than this one does not read them as its own (a known limit)', () => {
    // Documented limit: an older wmux reads `command` alone, so it does not
    // own these leaves (see the PR); this build reads both shapes.
    installHooks(paths, undefined, { binary: exe(), reason: null, exec: true });
    expect(leaves().every((l) => !ownedAsShipped(l.command) && l.args?.some(ownedAsShipped))).toBe(true);
  });
});

/** A real wmux-native: the native-hooks workflow's Windows build. */
const REAL_NATIVE_WIN = process.env.WMUX_NATIVE_HOOKS_BIN && fs.existsSync(process.env.WMUX_NATIVE_HOOKS_BIN) ? process.env.WMUX_NATIVE_HOOKS_BIN : null;
const REPO_BRIDGE = path.resolve(__dirname, '..', '..', '..', '..', 'integrations', 'claude', 'bin', 'wmux-bridge.mjs');

// The same on a real Windows machine, with the real build: the copy passes its
// self-test, and an entry spawned as Claude Code spawns exec form (no shell)
// runs from a home with a space in it.
describe.runIf(process.platform === 'win32' && !!REAL_NATIVE_WIN)('Windows entries: the real build', () => {
  beforeEach(() => {
    fs.copyFileSync(REAL_NATIVE_WIN as string, `${paths.nativeSource as string}.exe`);
    fs.copyFileSync(REPO_BRIDGE, paths.bridgeSource as string);
    paths = { ...paths, nativeSource: `${paths.nativeSource as string}.exe` };
    copy = claudeHookCopyPath(paths.bridgeDest);
  });

  it('installs wmux-claude-hook.exe, and its entries run without a shell', async () => {
    expect(copy.endsWith('wmux-claude-hook.exe')).toBe(true);
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: false, claudeVersions: CURRENT_CLAUDE });
    expect(outcome).toMatchObject({ ok: true, native: copy, nativeReason: null });
    expect(leaves().every((l) => l.command === copy && l.args?.[0] === paths.bridgeDest)).toBe(true);
    expect(statusHooks(paths)).toMatchObject({ nativeAvailable: true, updateAvailable: false });
    expect(statusHooks(paths).hookRuntime).toMatchObject({ state: 'native', severity: 'ok' });
    expect(isPermissionGateInstalled(paths.settingsPath)).toBe(true);

    const stop = settings().hooks.Stop[0].hooks[0] as Leaf;
    const home = path.join(root, 'home');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith('WMUX_')) delete env[key];
    const payload = JSON.stringify({ session_id: 's1', transcript_path: path.join(home, 'none.jsonl'), cwd: home, hook_event_name: 'Stop' });
    const run = spawnSync(stop.command, stop.args as string[], { input: payload, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
  });

  const runEntry = () => {
    const stop = settings().hooks.Stop[0].hooks[0] as Leaf;
    const home = path.join(root, 'home');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith('WMUX_')) delete env[key];
    const payload = JSON.stringify({ session_id: 's1', transcript_path: path.join(home, 'none.jsonl'), cwd: home, hook_event_name: 'Stop' });
    return spawnSync(stop.command, stop.args as string[], { input: payload, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  };

  it('boot puts back a copy that is gone, and the entries run again', async () => {
    await installHooksWithNative(paths, undefined, { suffixed: false, claudeVersions: CURRENT_CLAUDE });
    const before = fs.readFileSync(paths.settingsPath, 'utf8');
    fs.unlinkSync(copy);
    expect(runEntry().error).toBeDefined();
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('restored');
    expect(runEntry()).toMatchObject({ status: 0 });
    expect(fs.readFileSync(paths.settingsPath, 'utf8')).toBe(before);
    // The shipped build no longer starts: nothing unproven takes the name.
    fs.unlinkSync(copy);
    fs.writeFileSync(paths.nativeSource as string, 'wmux-managed: native-hooks, not a program');
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('missing');
    expect(fs.existsSync(copy)).toBe(false);
  });

  it('boot replaces the copy while it runs, and sweeps the old one once it has ended', async () => {
    await installHooksWithNative(paths, undefined, { suffixed: false, claudeVersions: CURRENT_CLAUDE });
    // Any subcommand that stays up until its stdin closes.
    const running = spawn(copy, ['path-reader'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const ended = new Promise((resolve) => { running.once('exit', resolve); });
    try {
      await new Promise((resolve, reject) => { running.once('spawn', resolve); running.once('error', reject); });
      fs.appendFileSync(paths.nativeSource as string, '\nthe next release\n');
      expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('refreshed');
      expect(running.exitCode).toBeNull();
      expect(runEntry()).toMatchObject({ status: 0 });
    } finally {
      running.kill();
      await ended;
    }
    expect(await refreshClaudeNativeAtBoot(paths, 'up-to-date')).toBe('up-to-date');
    expect(fs.readdirSync(path.dirname(copy)).filter((f) => f.includes('.previous-'))).toEqual([]);
  });

  it('with an older Claude Code installed, stays on node', async () => {
    const outcome = await installHooksWithNative(paths, undefined, { suffixed: false, claudeVersions: async () => ['2.1.100 (Claude Code)'] });
    expect(outcome.native).toBeNull();
    for (const leaf of leaves()) expect(leaf.command.startsWith('node "')).toBe(true);
  });
});
