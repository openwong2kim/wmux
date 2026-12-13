// `wmux setup-hooks --agent gemini` against a throwaway home: wmux's entries go
// into the `hooks` key of ~/.gemini/settings.json beside the user's own (and
// beside wmux's own MCP entry), and only they come out again. Nothing here may
// touch the real ~/.gemini or ~/.wmux.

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
const EVENTS = ['SessionStart', 'BeforeAgent', 'AfterAgent', 'Notification', 'SessionEnd'];

let home: string;
let paths: CompatHookPaths;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-gemini-hooks-'));
  paths = { ...resolveCompatHookPaths(home, REPO_ROOT, {}), nativeHooks: null };
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const settingsFile = () => compatHookConfigPath('gemini', paths) as string;
const read = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
const write = (text: string) => {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), text);
};
const wmuxLeaves = (settings: { hooks?: Record<string, unknown> }, event: string) =>
  ((settings.hooks?.[event] ?? []) as Array<{ hooks: Array<{ name?: string }> }>).flatMap((g) => g.hooks).filter((l) => l.name === 'wmux');

describe('gemini hook install', () => {
  it('targets ~/.gemini/settings.json and stays a docs-only row', () => {
    expect(settingsFile()).toBe(path.join(home, '.gemini', 'settings.json'));
    expect(COMPAT_HOOK_FLAVOURS.gemini.verified).toBe('docs');
  });

  it('writes nothing when Gemini CLI never ran here (no ~/.gemini)', async () => {
    const outcome = await installCompatHooks('gemini', paths);
    expect(outcome).toMatchObject({ ok: false, action: 'none' });
    expect(outcome.error).toMatch(/not found/);
    expect(fs.existsSync(path.join(home, '.gemini'))).toBe(false);
    expect(fs.existsSync(paths.bridge.destinationPath)).toBe(false);
  });

  it('writes one wmux hook per event, running the shared bridge, timeout in milliseconds', async () => {
    fs.mkdirSync(path.join(home, '.gemini'));
    expect(await installCompatHooks('gemini', paths)).toMatchObject({ ok: true, action: 'installed', before: 'absent' });
    const bridge = paths.bridge.destinationPath;
    const settings = read();
    expect(Object.keys(settings.hooks)).toEqual(EVENTS);
    for (const event of EVENTS) {
      expect(settings.hooks[event]).toEqual([{ hooks: [{ type: 'command', command: `node "${bridge}" gemini ${event}`, name: 'wmux', timeout: 5000 }] }]);
    }
    expect(statusCompatHooks('gemini', paths).config).toBe('current');
  });

  it("keeps the user's keys, hooks and wmux's MCP entry, and a second run changes nothing", async () => {
    const mine = { type: 'command', command: '~/bin/notify', name: 'notify' };
    const mcpServers = { wmux: { command: 'node', args: ['/x/mcp-bundle/index.js'] }, mine: { command: 'uvx', args: ['mine'] } };
    write(JSON.stringify({ theme: 'dark', mcpServers, hooks: { AfterAgent: [{ hooks: [mine] }], BeforeTool: [{ matcher: 'write_file|replace', hooks: [mine] }] } }));
    expect(await installCompatHooks('gemini', paths)).toMatchObject({ ok: true, action: 'installed' });
    const settings = read();
    expect(settings.theme).toBe('dark');
    expect(settings.mcpServers).toEqual(mcpServers);
    expect(settings.hooks.BeforeTool).toEqual([{ matcher: 'write_file|replace', hooks: [mine] }]);
    expect(settings.hooks.AfterAgent[0]).toEqual({ hooks: [mine] });
    expect(wmuxLeaves(settings, 'AfterAgent')).toHaveLength(1);
    const text = fs.readFileSync(settingsFile(), 'utf8');
    expect(await installCompatHooks('gemini', paths)).toMatchObject({ ok: true, action: 'none', before: 'current' });
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(text);

    expect(removeCompatHooks('gemini', paths)).toMatchObject({ ok: true, removed: true, before: 'current' });
    expect(read()).toEqual({ theme: 'dark', mcpServers, hooks: { AfterAgent: [{ hooks: [mine] }], BeforeTool: [{ matcher: 'write_file|replace', hooks: [mine] }] } });
  });

  it("installs beside the pre-0.26 switches inside `hooks` and keeps them on remove", async () => {
    const legacy = { enabled: true, disabled: ['~/bin/old-hook'], notifications: false };
    write(JSON.stringify({ tools: { enableHooks: true }, hooks: legacy }));
    expect(await installCompatHooks('gemini', paths)).toMatchObject({ ok: true, action: 'installed', before: 'absent' });
    const settings = read();
    expect(settings.hooks).toMatchObject(legacy);
    for (const event of EVENTS) expect(wmuxLeaves(settings, event)).toHaveLength(1);
    expect(statusCompatHooks('gemini', paths).config).toBe('current');
    expect(removeCompatHooks('gemini', paths)).toMatchObject({ ok: true, removed: true });
    expect(read()).toEqual({ tools: { enableHooks: true }, hooks: legacy });
  });

  it("reports Gemini's own off switch and never flips it", async () => {
    write(JSON.stringify({ hooksConfig: { enabled: false } }));
    const outcome = await installCompatHooks('gemini', paths);
    expect(outcome).toMatchObject({ ok: true, action: 'installed', hooksOff: 'hooksConfig.enabled' });
    expect(read().hooksConfig).toEqual({ enabled: false });
    expect(statusCompatHooks('gemini', paths).hooksOff).toBe('hooksConfig.enabled');

    write(JSON.stringify({ hooks: { enabled: false } }));
    expect(statusCompatHooks('gemini', paths).hooksOff).toBe('hooks.enabled');
    write(JSON.stringify({ hooksConfig: { enabled: true } }));
    expect(statusCompatHooks('gemini', paths).hooksOff).toBeUndefined();
  });

  it('leaves a file with comments alone, prints the entries to add, and copies the bridge they run', async () => {
    const jsonc = '{\n  // mine\n  "theme": "dark",\n  /* off for now */ "hooksConfig": { "enabled": false, },\n  "url": "http://x//y"\n}\n';
    write(jsonc);
    const outcome = await installCompatHooks('gemini', paths);
    expect(outcome).toMatchObject({ ok: false, action: 'none', hooksOff: 'hooksConfig.enabled' });
    expect(outcome.manualLines).toHaveLength(EVENTS.length);
    // Each line is a JSON entry to paste, so a Windows path is escaped in it:
    // read it back as JSON before comparing the path.
    const entry = JSON.parse(`{${outcome.manualLines?.[0]}}`) as { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    expect(entry.SessionStart[0].hooks[0].command).toBe(`node "${paths.bridge.destinationPath}" gemini SessionStart`);
    expect(fs.existsSync(paths.bridge.destinationPath)).toBe(true);
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(jsonc);
    expect(statusCompatHooks('gemini', paths)).toMatchObject({ config: 'absent', hooksOff: 'hooksConfig.enabled' });
  });

  it('never claims a user hook that only names the bridge, or one for another flavour', async () => {
    const lookalike = { type: 'command', command: 'logger wmux-hooks-bridge.mjs', name: 'wmux' };
    const qwenLeaf = { type: 'command', command: 'node "/x/wmux-hooks-bridge.mjs" qwen Stop', name: 'wmux' };
    write(JSON.stringify({ hooks: { AfterAgent: [{ hooks: [lookalike, qwenLeaf] }] } }));
    await installCompatHooks('gemini', paths);
    removeCompatHooks('gemini', paths);
    expect(read().hooks.AfterAgent).toEqual([{ hooks: [lookalike, qwenLeaf] }]);
  });
});
