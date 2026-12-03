// Claude Code's `Interrupt` hook entry (2.1.335+), written only for a Claude
// Code that knows the event. Against a throwaway home; the version is
// injected, so no real `claude` runs and the real ~/.claude is never touched.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claudeHasInterruptHook,
  detectProfile,
  installHooks,
  installHooksWithNative,
  statusHooks,
  updateHooksWithNative,
  type SetupHooksPaths,
} from '../setupHooks';

type Settings = { hooks?: Record<string, Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>> };

let root = '';
let paths: SetupHooksPaths;
const read = (): Settings => JSON.parse(fs.readFileSync(paths.settingsPath, 'utf8')) as Settings;
const interruptCommands = (): string[] => (read().hooks?.Interrupt ?? []).flatMap((g) => g.hooks.map((h) => h.command));
const version = (...v: Array<string | null>) => ({ claudeVersions: async () => v, suffixed: false });

beforeEach(() => {
  vi.stubEnv('WMUX_DATA_SUFFIX', '');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-interrupt-hook-'));
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  const bridgeSource = path.join(root, 'src', 'wmux-bridge.mjs');
  fs.mkdirSync(path.dirname(bridgeSource), { recursive: true });
  fs.writeFileSync(bridgeSource, '// wmux-bridge.mjs stand-in\n');
  paths = {
    settingsPath: path.join(root, 'home', '.claude', 'settings.json'),
    bridgeDest: path.join(root, 'home', '.wmux', 'hooks', 'wmux-bridge.mjs'),
    bridgeSource,
    nativeSource: null,
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('claudeHasInterruptHook', () => {
  it('reads `claude --version` against 2.1.335', () => {
    expect(claudeHasInterruptHook('2.1.335 (Claude Code)')).toBe(true);
    expect(claudeHasInterruptHook('2.1.340 (Claude Code)')).toBe(true);
    expect(claudeHasInterruptHook('2.2.0 (Claude Code)')).toBe(true);
    expect(claudeHasInterruptHook('2.1.334 (Claude Code)')).toBe(false);
    expect(claudeHasInterruptHook('2.0.999')).toBe(false);
    expect(claudeHasInterruptHook('1.9.400')).toBe(false);
  });

  it('is unknown when the answer holds no version', () => {
    expect(claudeHasInterruptHook(null)).toBeNull();
    expect(claudeHasInterruptHook('')).toBeNull();
    expect(claudeHasInterruptHook('claude: command not found')).toBeNull();
  });
});

describe('the Interrupt entry', () => {
  it('is registered for a Claude Code that has the event', async () => {
    const outcome = await installHooksWithNative(paths, undefined, version('2.1.335 (Claude Code)'));
    expect(outcome.ok).toBe(true);
    expect(outcome.events).toContain('Interrupt');
    const [command] = interruptCommands();
    expect(command).toContain('wmux-bridge.mjs');
    expect(command.trim().endsWith('Interrupt')).toBe(true);
  });

  it('is not registered below 2.1.335: that Claude Code warns about an unknown event at every start', async () => {
    const outcome = await installHooksWithNative(paths, undefined, version('2.1.334 (Claude Code)'));
    expect(outcome.ok).toBe(true);
    expect(outcome.events).not.toContain('Interrupt');
    expect(read().hooks?.Interrupt).toBeUndefined();
    expect(read().hooks?.Stop).toHaveLength(1);
  });

  it('is kept as it is when the version is unknown, and removed after a downgrade', async () => {
    await installHooksWithNative(paths, undefined, version('2.1.335'));
    await installHooksWithNative(paths, undefined, version(null));
    expect(interruptCommands()).toHaveLength(1);
    // The sync install (no version known) keeps it too.
    expect(installHooks(paths).events).toContain('Interrupt');
    expect(interruptCommands()).toHaveLength(1);

    await installHooksWithNative(paths, undefined, version('2.1.334'));
    expect(read().hooks?.Interrupt).toBeUndefined();
  });

  it('is written only when every Claude Code a shell could run has the event', async () => {
    await installHooksWithNative(paths, undefined, version('2.1.340', '2.1.300'));
    expect(read().hooks?.Interrupt).toBeUndefined();
    await installHooksWithNative(paths, undefined, version('2.1.340', '2.1.335'));
    expect(interruptCommands()).toHaveLength(1);
    // No install found, or one that does not answer: unknown, kept as it is.
    await installHooksWithNative(paths, undefined, version());
    await installHooksWithNative(paths, undefined, version('2.1.340', null));
    expect(interruptCommands()).toHaveLength(1);
  });

  it('changes neither the profile nor the status rows', async () => {
    await installHooksWithNative(paths, 'signals-only', version('2.1.335'));
    expect(detectProfile(read() as Record<string, unknown>)).toBe('signals-only');
    const status = statusHooks(paths);
    expect(status.profile).toBe('signals-only');
    await installHooksWithNative(paths, undefined, version('2.1.334'));
    expect(statusHooks(paths)).toEqual(status);
  });

  it('is added by an update once Claude Code has the event, and leaves a user\'s own Interrupt hook alone', async () => {
    await installHooksWithNative(paths, undefined, version('2.1.334'));
    const before = read();
    before.hooks!.Interrupt = [{ matcher: '', hooks: [{ type: 'command', command: 'my-own-script' }] }];
    fs.writeFileSync(paths.settingsPath, JSON.stringify(before));

    const added = await updateHooksWithNative(paths, version('2.1.335'));
    expect(added.updated).toEqual(['Interrupt']);
    expect(interruptCommands()).toEqual(['my-own-script', expect.stringContaining('wmux-bridge.mjs')]);
    // Up to date: nothing more to write.
    expect((await updateHooksWithNative(paths, version('2.1.335'))).updated).toEqual([]);

    const removed = await updateHooksWithNative(paths, version('2.1.334'));
    expect(removed.updated).toEqual(['Interrupt']);
    expect(interruptCommands()).toEqual(['my-own-script']);
  });
});
