// `wmux setup-hooks --agent qwen` against a throwaway home: wmux's entries go
// into the `hooks` key of ~/.qwen/settings.json beside the user's own, and
// only they come out again. Nothing here may touch the real ~/.qwen or ~/.wmux.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  compatHookConfigPath,
  installCompatHooks,
  removeCompatHooks,
  resolveCompatHookPaths,
  statusCompatHooks,
  type CompatHookPaths,
} from '../compatHookInstall';
import { COMPAT_HOOK_FLAVOURS } from '../hookFlavours';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'PermissionRequest'];

let home: string;
let paths: CompatHookPaths;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-qwen-hooks-'));
  paths = { ...resolveCompatHookPaths(home, REPO_ROOT, {}), nativeHooks: null };
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const settingsFile = () => compatHookConfigPath('qwen', paths) as string;
const read = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
const write = (text: string) => {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), text);
};
const wmuxLeaves = (settings: { hooks?: Record<string, Array<{ hooks: Array<{ name?: string }> }>> }, event: string) =>
  (settings.hooks?.[event] ?? []).flatMap((g) => g.hooks).filter((l) => l.name === 'wmux');

describe('qwen hook install', () => {
  it('targets ~/.qwen/settings.json; Gemini CLI stays without an installer', () => {
    expect(settingsFile()).toBe(path.join(home, '.qwen', 'settings.json'));
    expect(compatHookConfigPath('gemini', paths)).toBeNull();
  });

  it('writes one wmux hook per documented event, running the shared bridge, timeout in seconds', async () => {
    const outcome = await installCompatHooks('qwen', paths);
    expect(outcome).toMatchObject({ ok: true, action: 'installed', before: 'absent' });
    const bridge = paths.bridge.destinationPath;
    expect(fs.existsSync(bridge)).toBe(true);
    const settings = read();
    expect(Object.keys(settings.hooks)).toEqual(EVENTS);
    for (const event of EVENTS) {
      expect(settings.hooks[event]).toEqual([{ hooks: [{ type: 'command', command: `node "${bridge}" qwen ${event}`, name: 'wmux', timeout: 5 }] }]);
    }
    expect(COMPAT_HOOK_FLAVOURS.qwen.verified).toBe('docs');
    expect(statusCompatHooks('qwen', paths).config).toBe('current');
  });

  it("keeps the user's keys and hooks, and a second run changes nothing", async () => {
    const mine = { type: 'command', command: '~/bin/notify', name: 'notify' };
    write(JSON.stringify({ model: { name: 'qwen3-coder' }, hooks: { Stop: [{ hooks: [mine] }], PreToolUse: [{ matcher: 'write_file', hooks: [mine] }] } }));
    expect(await installCompatHooks('qwen', paths)).toMatchObject({ ok: true, action: 'installed' });
    const settings = read();
    expect(settings.model).toEqual({ name: 'qwen3-coder' });
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: 'write_file', hooks: [mine] }]);
    expect(settings.hooks.Stop[0]).toEqual({ hooks: [mine] });
    expect(wmuxLeaves(settings, 'Stop')).toHaveLength(1);
    const text = fs.readFileSync(settingsFile(), 'utf8');
    expect(await installCompatHooks('qwen', paths)).toMatchObject({ ok: true, action: 'none', before: 'current' });
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(text);
  });

  it('refreshes its entries when the bridge moved, without duplicating them', async () => {
    write(JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/old/place/wmux-hooks-bridge.mjs" qwen Stop', name: 'wmux', timeout: 5 }] }] } }));
    expect(statusCompatHooks('qwen', paths).config).toBe('stale');
    expect(await installCompatHooks('qwen', paths)).toMatchObject({ ok: true, action: 'refreshed', before: 'stale' });
    expect(wmuxLeaves(read(), 'Stop')).toEqual([expect.objectContaining({ command: `node "${paths.bridge.destinationPath}" qwen Stop` })]);
  });

  it('never claims a user hook that only names the bridge', async () => {
    const lookalike = { type: 'command', command: 'logger wmux-hooks-bridge.mjs', name: 'wmux' };
    write(JSON.stringify({ hooks: { Stop: [{ hooks: [lookalike] }] } }));
    await installCompatHooks('qwen', paths);
    removeCompatHooks('qwen', paths);
    expect(read().hooks.Stop).toEqual([{ hooks: [lookalike] }]);
  });

  it('leaves a file with comments alone and prints the entries to add', async () => {
    const jsonc = '{\n  // my model\n  "model": { "name": "qwen3-coder" }\n}\n';
    write(jsonc);
    const outcome = await installCompatHooks('qwen', paths);
    expect(outcome).toMatchObject({ ok: false, action: 'none' });
    expect(outcome.manualLines).toHaveLength(EVENTS.length);
    expect(outcome.manualLines?.[0]).toContain('"SessionStart"');
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(jsonc);
    // wmux never wrote there: not wmux's to call broken.
    expect(statusCompatHooks('qwen', paths).config).toBe('absent');
    expect(removeCompatHooks('qwen', paths)).toMatchObject({ ok: true, removed: false, before: 'absent' });
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(jsonc);
    // A commented file holding wmux's command is one wmux cannot clean up.
    write('{\n  // mine\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node \\"/x/wmux-hooks-bridge.mjs\\" qwen Stop", "name": "wmux" }] }] }\n}\n');
    expect(statusCompatHooks('qwen', paths).config).toBe('malformed');
  });

  it('removes only its own entries, and the hooks key when nothing else is left', async () => {
    const mine = { type: 'command', command: '~/bin/notify' };
    write(JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [mine] }] } }));
    await installCompatHooks('qwen', paths);
    expect(removeCompatHooks('qwen', paths)).toMatchObject({ ok: true, removed: true, before: 'current' });
    expect(read()).toEqual({ theme: 'dark', hooks: { Stop: [{ hooks: [mine] }] } });
    expect(fs.existsSync(paths.bridge.destinationPath)).toBe(true);
    expect(removeCompatHooks('qwen', paths)).toMatchObject({ ok: true, removed: false, before: 'absent' });

    write(JSON.stringify({ theme: 'dark' }));
    await installCompatHooks('qwen', paths);
    removeCompatHooks('qwen', paths);
    expect(read()).toEqual({ theme: 'dark' });
  });
});
