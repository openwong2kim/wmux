// The native form of wmux's Codex entries: the hooks block and the notify
// line naming core/wmux-native in front of the bridge script, and the quoting
// that keeps each hook command line one literal argv in the shell that runs it.

import { beforeAll, describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as path from 'path';
import {
  parseConfig,
  codexHookCommands,
  codexHookRunsNative,
  parseCodexHookCommand,
  renderCodexHooksBlockToml,
  upsertCodexHooksToml,
  findCodexHooksBlock,
  isWmuxOwnedNotify,
  codexNotifyNativeBinary,
  getNotify,
  upsertNotifyToml,
  removeNotifyToml,
} from '../configIO';

// CommandLineToArgvW's rules, as the Codex bridges read a Windows command line.
// Loaded by a computed path: the bridge-side .mjs ships no type declarations.
let tokenizeCommandLine: (cmdline: string) => string[];
beforeAll(async () => {
  const modulePath = path.join(__dirname, '..', '..', '..', 'integrations', 'codex', 'bin', 'wmux-codex-thread.mjs');
  ({ tokenizeCommandLine } = await import(modulePath));
});

const POSIX_BRIDGE = '/home/u/.wmux/hooks/wmux-codex-hooks-bridge.mjs';
const POSIX_NATIVE = '/home/u/.wmux/hooks/wmux-native';
const WIN_BRIDGE = 'C:\\Users\\u\\.wmux\\hooks\\wmux-codex-hooks-bridge.mjs';
const WIN_NATIVE = 'C:\\Users\\u\\.wmux\\hooks\\wmux-native.exe';
const SPACED_BRIDGE = 'C:\\Users\\Jane Doe\\.wmux\\hooks\\wmux-codex-hooks-bridge.mjs';
const SPACED_NATIVE = 'C:\\Users\\Jane Doe\\.wmux\\hooks\\wmux-native.exe';

type HookTable = Record<string, Array<{ hooks: Array<{ command: string; commandWindows: string }> }>>;

function handlers(toml: string): Array<{ command: string; commandWindows: string }> {
  const hooks = parseConfig(toml, 'toml').hooks as HookTable;
  return Object.values(hooks).map((groups) => groups[0].hooks[0]);
}

/** The argv a POSIX shell makes of a command line. */
function shArgv(command: string): string[] {
  const out = execFileSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\0' "$@"`], { encoding: 'utf8' });
  return out.split('\0').slice(0, -1);
}

describe('codexHookCommands', () => {
  it('keeps the node form without a native binary', () => {
    expect(codexHookCommands(POSIX_BRIDGE)).toEqual({
      command: `node "${POSIX_BRIDGE}"`,
      commandWindows: `node "${POSIX_BRIDGE}"`,
    });
    expect(renderCodexHooksBlockToml(POSIX_BRIDGE, null)).toBe(renderCodexHooksBlockToml(POSIX_BRIDGE));
  });

  it('puts the native binary in front of the bridge, quoted on POSIX, bare on Windows', () => {
    expect(codexHookCommands(POSIX_BRIDGE, POSIX_NATIVE)).toEqual({
      command: `"${POSIX_NATIVE}" "${POSIX_BRIDGE}"`,
      commandWindows: `${POSIX_NATIVE} "${POSIX_BRIDGE}"`,
    });
    expect(codexHookCommands(WIN_BRIDGE, WIN_NATIVE)).toEqual({
      command: `"${WIN_NATIVE}" "${WIN_BRIDGE}"`,
      commandWindows: `${WIN_NATIVE} "${WIN_BRIDGE}"`,
    });
  });

  it('a Windows command line is exactly [binary, bridge] under CommandLineToArgvW', () => {
    for (const [bridge, native] of [[WIN_BRIDGE, WIN_NATIVE], [SPACED_BRIDGE, WIN_NATIVE]]) {
      const { commandWindows } = codexHookCommands(bridge, native);
      expect(tokenizeCommandLine(commandWindows)).toEqual([native, bridge]);
    }
  });

  it.skipIf(process.platform === 'win32')('a POSIX command line is exactly [binary, bridge] under sh', () => {
    for (const native of [POSIX_NATIVE, '/home/Jane Doe/.wmux/hooks/wmux-native']) {
      const bridge = '/home/Jane Doe/.wmux/hooks/wmux-codex-hooks-bridge.mjs';
      expect(shArgv(codexHookCommands(bridge, native).command)).toEqual([native, bridge]);
    }
  });

  it('keeps node on Windows for a binary path PowerShell would not run bare (spaces)', () => {
    // PowerShell reads a line that starts with a quoted token as a string (#1882).
    expect(codexHookCommands(SPACED_BRIDGE, SPACED_NATIVE)).toEqual({
      command: `"${SPACED_NATIVE}" "${SPACED_BRIDGE}"`,
      commandWindows: `node "${SPACED_BRIDGE}"`,
    });
  });

  it('keeps node everywhere for a binary path no double quote keeps literal', () => {
    for (const native of ['/h/$HOME/wmux-native', 'C:\\%USERPROFILE%\\wmux-native.exe', '/h/a"b/wmux-native', '/h/`x`/wmux-native']) {
      expect(codexHookCommands(POSIX_BRIDGE, native)).toEqual({
        command: `node "${POSIX_BRIDGE}"`,
        commandWindows: `node "${POSIX_BRIDGE}"`,
      });
    }
  });
});

describe('parseCodexHookCommand', () => {
  it('reads back every form codexHookCommands writes', () => {
    for (const [bridge, native] of [[POSIX_BRIDGE, POSIX_NATIVE], [WIN_BRIDGE, WIN_NATIVE], [SPACED_BRIDGE, SPACED_NATIVE]]) {
      const { command, commandWindows } = codexHookCommands(bridge, native);
      expect(parseCodexHookCommand(command)).toEqual({ bridge, native });
      const windows = parseCodexHookCommand(commandWindows);
      expect(windows?.bridge).toBe(bridge);
    }
    expect(parseCodexHookCommand(`node "${WIN_BRIDGE}"`)).toEqual({ bridge: WIN_BRIDGE, native: null });
  });

  it('is null for a command that is not wmux\'s', () => {
    expect(parseCodexHookCommand('python3 "/x/hook.py"')).toBeNull();
    expect(parseCodexHookCommand('"/x/wmux-nativex" "/b.mjs"')).toBeNull();
    expect(parseCodexHookCommand('/x/notify.sh')).toBeNull();
  });
});

describe('the native hooks block in config.toml', () => {
  it('renders valid TOML whose commands round-trip, Windows backslashes included', () => {
    for (const [bridge, native] of [[POSIX_BRIDGE, POSIX_NATIVE], [WIN_BRIDGE, WIN_NATIVE], [SPACED_BRIDGE, SPACED_NATIVE]]) {
      const expected = codexHookCommands(bridge, native);
      const rendered = handlers(renderCodexHooksBlockToml(bridge, native));
      expect(rendered).toHaveLength(4);
      for (const h of rendered) expect(h).toMatchObject(expected);
    }
  });

  it('is found as ours, with the bridge path and the binary that runs it', () => {
    const text = upsertCodexHooksToml('model = "o3"\n', WIN_BRIDGE, WIN_NATIVE);
    const block = findCodexHooksBlock(text);
    expect(block && !('unterminated' in block) && { path: block.commandPath, native: block.commandNative })
      .toEqual({ path: WIN_BRIDGE, native: WIN_NATIVE });
  });

  it('switches between the node and the native form in place, keeping the rest of the file', () => {
    const base = '# mine\nmodel = "o3"\n\n[projects."C:\\\\w"]\ntrust_level = "trusted"\n';
    const nodeForm = upsertCodexHooksToml(base, POSIX_BRIDGE);
    const nativeForm = upsertCodexHooksToml(nodeForm, POSIX_BRIDGE, POSIX_NATIVE);
    expect(nativeForm.startsWith(base)).toBe(true);
    const block = findCodexHooksBlock(nativeForm);
    expect(block && !('unterminated' in block) && block.commandNative).toBe(POSIX_NATIVE);
    expect(upsertCodexHooksToml(nativeForm, POSIX_BRIDGE)).toBe(nodeForm);
  });
});

describe('what a block runs on each platform', () => {
  it('reads commandWindows on Windows, where a spaced path keeps node', () => {
    const spaced = upsertCodexHooksToml('', SPACED_BRIDGE, SPACED_NATIVE);
    const on = (text: string, platform: NodeJS.Platform) => {
      const block = findCodexHooksBlock(text, platform);
      return block && !('unterminated' in block) ? block.commandNative : 'none';
    };
    expect(on(spaced, 'win32')).toBeNull();
    expect(on(spaced, 'darwin')).toBe(SPACED_NATIVE);
    const plain = upsertCodexHooksToml('', WIN_BRIDGE, WIN_NATIVE);
    expect(on(plain, 'win32')).toBe(WIN_NATIVE);
    expect(codexHookRunsNative(SPACED_BRIDGE, SPACED_NATIVE, 'win32')).toBeNull();
    expect(codexHookRunsNative(SPACED_BRIDGE, SPACED_NATIVE, 'linux')).toBe(SPACED_NATIVE);
    expect(codexHookRunsNative(WIN_BRIDGE, WIN_NATIVE, 'win32')).toBe(WIN_NATIVE);
    expect(codexHookRunsNative(WIN_BRIDGE, null, 'win32')).toBeNull();
  });
});

describe('the native notify line', () => {
  const script = 'C:\\Users\\u\\.wmux\\hooks\\wmux-codex-notify.mjs';

  it('replaces and removes a notify array a formatter spread over several lines', () => {
    const spread = `model = "o3"\nnotify = [\n  ${JSON.stringify(WIN_NATIVE)}, # the bridge ]\n  ${JSON.stringify(script)},\n]\n\n[projects."C:\\\\w"]\ntrust_level = "trusted"\n`;
    const back = upsertNotifyToml(spread, script);
    expect(back).toBe(`model = "o3"\nnotify = ["node", ${JSON.stringify(script)}]\n\n[projects."C:\\\\w"]\ntrust_level = "trusted"\n`);
    expect(removeNotifyToml(spread)).toBe('model = "o3"\n\n[projects."C:\\\\w"]\ntrust_level = "trusted"\n');
  });

  it('writes [binary, script], owned by wmux, and removable', () => {
    const text = upsertNotifyToml('model = "o3"\n', script, WIN_NATIVE);
    const notify = getNotify(parseConfig(text, 'toml'));
    expect(notify).toEqual([WIN_NATIVE, script]);
    expect(isWmuxOwnedNotify(notify)).toBe(true);
    expect(codexNotifyNativeBinary(notify)).toBe(WIN_NATIVE);
    expect(removeNotifyToml(text)).toBe('model = "o3"\n');
    // Back to node in place.
    expect(getNotify(parseConfig(upsertNotifyToml(text, script), 'toml'))).toEqual(['node', script]);
  });

  it('owns only the native bridge and the node form, never another program', () => {
    expect(codexNotifyNativeBinary(['node', script])).toBeNull();
    expect(isWmuxOwnedNotify(['/usr/bin/wmux-nativex', script])).toBe(false);
    expect(isWmuxOwnedNotify(['/usr/bin/notify-send', script])).toBe(false);
    expect(isWmuxOwnedNotify([POSIX_NATIVE, '/x/other.mjs'])).toBe(false);
    expect(codexNotifyNativeBinary([POSIX_NATIVE, '/x/other.mjs'])).toBeNull();
    // The native form dispatches on the exact basename.
    expect(isWmuxOwnedNotify([POSIX_NATIVE, '/tools/custom-wmux-codex-notify.mjs'])).toBe(false);
    expect(isWmuxOwnedNotify([POSIX_NATIVE, 'C:\\h\\wmux-codex-notify.mjs'])).toBe(true);
    // A hand-written array with a non-string script is the user's, not a crash.
    expect(isWmuxOwnedNotify([POSIX_NATIVE, 1] as unknown as string[])).toBe(false);
  });
});
