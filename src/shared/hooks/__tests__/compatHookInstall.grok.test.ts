// `wmux setup-hooks --agent grok` against a throwaway home: wmux writes its own
// ~/.grok/hooks/wmux.json ($GROK_HOME/hooks when set) in Claude Code's group
// shape, never touches the user's other hook files, and removes only its own.
// Nothing here may touch the real ~/.grok or ~/.wmux.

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
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'StopCancelled', 'Notification', 'SessionEnd'];

let home: string;
let paths: CompatHookPaths;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-grok-hooks-'));
  paths = { ...resolveCompatHookPaths(home, REPO_ROOT, {}), nativeHooks: null };
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const hookFile = () => compatHookConfigPath('grok', paths) as string;
const read = () => JSON.parse(fs.readFileSync(hookFile(), 'utf8'));

describe('grok hook install', () => {
  it('targets ~/.grok/hooks/wmux.json, or $GROK_HOME/hooks/wmux.json', () => {
    expect(hookFile()).toBe(path.join(home, '.grok', 'hooks', 'wmux.json'));
    const elsewhere = path.join(home, 'elsewhere', 'grok');
    const moved = resolveCompatHookPaths(home, REPO_ROOT, { GROK_HOME: elsewhere });
    expect(compatHookConfigPath('grok', moved)).toBe(path.join(elsewhere, 'hooks', 'wmux.json'));
    expect(compatHookConfigPath('grok', resolveCompatHookPaths(home, REPO_ROOT, { GROK_HOME: '' })))
      .toBe(path.join(home, '.grok', 'hooks', 'wmux.json'));
    // Grok takes a non-empty GROK_HOME verbatim, a trailing space included.
    const spaced = `${elsewhere} `;
    expect(compatHookConfigPath('grok', resolveCompatHookPaths(home, REPO_ROOT, { GROK_HOME: spaced })))
      .toBe(path.join(spaced, 'hooks', 'wmux.json'));
    expect(COMPAT_HOOK_FLAVOURS.grok.verified).toBe('docs');
  });

  it('writes one group per event running the shared bridge, timeout in seconds; a second run changes nothing', async () => {
    expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: true, action: 'installed', before: 'absent' });
    const bridge = paths.bridge.destinationPath;
    expect(fs.existsSync(bridge)).toBe(true);
    const file = read();
    expect(Object.keys(file)).toEqual(['hooks']);
    expect(Object.keys(file.hooks)).toEqual(EVENTS);
    for (const event of EVENTS) {
      expect(file.hooks[event]).toEqual([{ hooks: [{ type: 'command', command: `node "${bridge}" grok ${event}`, timeout: 5 }] }]);
    }
    expect(statusCompatHooks('grok', paths).config).toBe('current');
    const text = fs.readFileSync(hookFile(), 'utf8');
    expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: true, action: 'none', before: 'current' });
    expect(fs.readFileSync(hookFile(), 'utf8')).toBe(text);
  });

  it('refreshes its own file when the bridge moved', async () => {
    fs.mkdirSync(path.dirname(hookFile()), { recursive: true });
    fs.writeFileSync(hookFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/old/wmux-hooks-bridge.mjs" grok Stop', timeout: 5 }] }] } }));
    expect(statusCompatHooks('grok', paths).config).toBe('stale');
    expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: true, action: 'refreshed', before: 'stale' });
    expect(statusCompatHooks('grok', paths).config).toBe('current');
  });

  it("never rewrites or removes a wmux.json the user wrote, or touches the user's other hook files", async () => {
    const dir = path.dirname(hookFile());
    fs.mkdirSync(dir, { recursive: true });
    const mine = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/bin/notify', timeout: 5 }] }] } });
    fs.writeFileSync(path.join(dir, 'mine.json'), mine);
    // Same name, but a matcher and a user command: not wmux's.
    const foreign = JSON.stringify({ hooks: { Stop: [{ matcher: 'x', hooks: [{ type: 'command', command: 'node "/x/wmux-hooks-bridge.mjs" grok Stop' }] }] } });
    fs.writeFileSync(hookFile(), foreign);
    expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: false, action: 'none', before: 'foreign' });
    expect(removeCompatHooks('grok', paths)).toMatchObject({ ok: true, removed: false, before: 'foreign' });
    expect(fs.readFileSync(hookFile(), 'utf8')).toBe(foreign);
    // wmux's own leaf with a field the user added, or another timeout: no
    // longer wmux's, so neither a refresh nor remove may lose the change.
    const own = (leaf: Record<string, unknown>) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${paths.bridge.destinationPath}" grok Stop`, timeout: 5, ...leaf }] }] } });
    for (const changed of [own({ env: { A: '1' } }), own({ timeout: 30 })]) {
      fs.writeFileSync(hookFile(), changed);
      expect(statusCompatHooks('grok', paths).config).toBe('foreign');
      expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: false, before: 'foreign' });
      expect(removeCompatHooks('grok', paths)).toMatchObject({ removed: false, before: 'foreign' });
      expect(fs.readFileSync(hookFile(), 'utf8')).toBe(changed);
    }
    fs.writeFileSync(hookFile(), '{ not json');
    expect(await installCompatHooks('grok', paths)).toMatchObject({ ok: false, before: 'malformed' });
    expect(fs.readFileSync(hookFile(), 'utf8')).toBe('{ not json');

    fs.unlinkSync(hookFile());
    await installCompatHooks('grok', paths);
    expect(removeCompatHooks('grok', paths)).toMatchObject({ ok: true, removed: true, before: 'current' });
    expect(fs.existsSync(hookFile())).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'mine.json'), 'utf8')).toBe(mine);
    expect(fs.existsSync(paths.bridge.destinationPath)).toBe(true);
  });

  it('says which grok versions load the hooks', () => {
    expect(COMPAT_HOOK_FLAVOURS.grok.versionNote).toBe('hooks load on grok 1.0.0+; an Esc-cancelled turn reports done only on 1.0.3+');
  });
});
