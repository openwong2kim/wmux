import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installStatusline,
  removeStatusline,
  refreshStatuslineScript,
  refreshStatuslineScriptAtBoot,
  statusStatusline,
  readClaudeAccountTargets,
  classifyStatusLine,
  foreignStatusLineCommand,
  parseStatuslineArgs,
  normalizedTargetKey,
  WMUX_STATUSLINE_MARKER,
  refreshStatuslineNative,
  statuslineNativeOf,
  type SetupStatuslinePaths,
} from '../setupStatusline';
import { createHash } from 'node:crypto';

/** Called with the path of each settings or backup write, just before it. */
const writing = vi.hoisted(() => ({ before: undefined as ((file: string) => void) | undefined }));
vi.mock('../../../shared/settingsFile', async (importActual) => {
  const actual = await importActual<typeof import('../../../shared/settingsFile')>();
  return {
    ...actual,
    writeJsonAtomic: (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      writing.before?.(args[0]);
      actual.writeJsonAtomic(...args);
    },
  };
});

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-setup-statusline-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makePaths(targets: Array<{ label: string; settingsPath: string }>): SetupStatuslinePaths {
  const scriptSource = path.join(tmpDir, 'src', 'wmux-statusline.mjs');
  fs.mkdirSync(path.dirname(scriptSource), { recursive: true });
  fs.writeFileSync(scriptSource, '// statusline stub\n', 'utf8');
  return {
    targets,
    scriptDest: path.join(tmpDir, '.wmux', 'hooks', 'wmux-statusline.mjs'),
    scriptSource,
  };
}

function target(name: string): { label: string; settingsPath: string } {
  return { label: name, settingsPath: path.join(tmpDir, name, 'settings.json') };
}

function readSettings(t: { settingsPath: string }): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(t.settingsPath, 'utf8'));
}

describe('installStatusline', () => {
  it('reads a settings.json saved with a byte order mark and keeps the mark', () => {
    const t = target('acc-bom');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, '\uFEFF{"model":"opus"}', 'utf8');

    const outcome = installStatusline(makePaths([t]));

    expect(outcome.targets[0].outcome).toBe('installed');
    const raw = fs.readFileSync(t.settingsPath, 'utf8');
    expect(raw.charCodeAt(0)).toBe(0xfeff);
    expect(JSON.parse(raw.slice(1)).model).toBe('opus');
  });

  it('copies the script and writes statusLine into a fresh settings.json', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    const outcome = installStatusline(paths);
    expect(outcome.ok).toBe(true);
    expect(fs.existsSync(paths.scriptDest)).toBe(true);
    expect(outcome.targets[0].outcome).toBe('installed');
    const settings = readSettings(t);
    const sl = settings.statusLine as { type: string; command: string };
    expect(sl.type).toBe('command');
    expect(sl.command).toContain(WMUX_STATUSLINE_MARKER);
    expect(sl.command).toContain(paths.scriptDest);
  });

  it('preserves unrelated settings keys', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, JSON.stringify({ model: 'opus', hooks: { Stop: [] } }), 'utf8');
    installStatusline(makePaths([t]));
    const settings = readSettings(t);
    expect(settings.model).toBe('opus');
    expect(settings.hooks).toEqual({ Stop: [] });
    expect(settings.statusLine).toBeDefined();
  });

  it('never clobbers a FOREIGN statusLine', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'node my-own-line.js' } }),
      'utf8',
    );
    const outcome = installStatusline(makePaths([t]));
    expect(outcome.targets[0].outcome).toBe('skipped-foreign');
    const sl = readSettings(t).statusLine as { command: string };
    expect(sl.command).toBe('node my-own-line.js');
  });

  it('replaces a FOREIGN statusLine only when force is asked for (#1102)', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ model: 'opus', statusLine: { type: 'command', command: 'node my-own-line.js' } }),
      'utf8',
    );
    const outcome = installStatusline(makePaths([t]), { force: true });
    expect(outcome.targets[0].outcome).toBe('replaced');
    const settings = readSettings(t);
    expect((settings.statusLine as { command: string }).command).toContain('wmux-statusline.mjs');
    // The overwrite is scoped to statusLine — the rest of the file survives.
    expect(settings.model).toBe('opus');
  });

  it('force never touches a corrupt settings.json', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, '{not json', 'utf8');
    const outcome = installStatusline(makePaths([t]), { force: true });
    expect(outcome.targets[0].outcome).toBe('skipped-corrupt');
    expect(fs.readFileSync(t.settingsPath, 'utf8')).toBe('{not json');
  });

  it('handles multiple targets independently under force', () => {
    const a = target('acc-a');
    const b = target('acc-b');
    fs.mkdirSync(path.dirname(b.settingsPath), { recursive: true });
    fs.writeFileSync(
      b.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'custom' } }),
      'utf8',
    );
    const outcome = installStatusline(makePaths([a, b]), { force: true });
    expect(outcome.targets.map((t) => t.outcome)).toEqual(['installed', 'replaced']);
  });

  it('refreshes an existing wmux statusLine (idempotent re-install)', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths);
    const outcome = installStatusline(paths);
    expect(outcome.targets[0].outcome).toBe('installed');
  });

  it('skips (and does not overwrite) a corrupted settings.json', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, '{not json', 'utf8');
    const outcome = installStatusline(makePaths([t]));
    expect(outcome.targets[0].outcome).toBe('skipped-corrupt');
    expect(fs.readFileSync(t.settingsPath, 'utf8')).toBe('{not json');
  });

  it('fails when the bundled script cannot be located', () => {
    const paths = makePaths([target('acc-a')]);
    const outcome = installStatusline({ ...paths, scriptSource: null });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('wmux-statusline.mjs');
  });

  it('handles multiple targets independently', () => {
    const a = target('acc-a');
    const b = target('acc-b');
    fs.mkdirSync(path.dirname(b.settingsPath), { recursive: true });
    fs.writeFileSync(
      b.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'custom' } }),
      'utf8',
    );
    const outcome = installStatusline(makePaths([a, b]));
    expect(outcome.targets.map((t) => t.outcome)).toEqual(['installed', 'skipped-foreign']);
  });
});

// A forced replace destroys the only copy of the user's own statusLine command.
// The backup is what makes Replace a door you can walk back through (#1102) —
// and the review panel's counterexamples are what shape it.
describe('replaced-entry backups', () => {
  function withForeign(name: string, command = 'node my-own-line.js'): { label: string; settingsPath: string } {
    const t = target(name);
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ model: 'opus', statusLine: { type: 'command', command, padding: 0 } }),
      'utf8',
    );
    return t;
  }

  it('restores the replaced statusLine on remove', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    expect(installStatusline(paths, { force: true }).targets[0].outcome).toBe('replaced');
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
    // Restored verbatim — including keys wmux never writes itself.
    expect(readSettings(t).statusLine).toEqual({ type: 'command', command: 'node my-own-line.js', padding: 0 });
    expect(readSettings(t).model).toBe('opus');
  });

  // Write-ahead: the backup has to be durable BEFORE the only copy is gone.
  it('refuses the overwrite when the backup cannot be saved', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    // A file where the backup directory belongs makes every backup write fail.
    fs.mkdirSync(path.dirname(paths.scriptDest), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(paths.scriptDest), 'statusline-replaced'), 'blocked', 'utf8');

    expect(installStatusline(paths, { force: true }).targets[0].outcome).toBe('skipped-no-backup');
    // Untouched — better no statusline install than an irreversible one.
    expect((readSettings(t).statusLine as { command: string }).command).toBe('node my-own-line.js');
  });

  // Panel counterexample ①: the operator tunes the wmux line by hand. It still
  // carries our marker, so ownership alone would have said "restore".
  it('does not restore over a wmux line the operator edited by hand', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths, { force: true });
    const tuned = `${(readSettings(t).statusLine as { command: string }).command} --compact`;
    fs.writeFileSync(t.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: tuned } }), 'utf8');

    expect(removeStatusline(paths).targets[0].outcome).toBe('removed');
    expect(readSettings(t).statusLine).toBeUndefined();
    // Their edit is gone because they asked for a removal — but the statusline
    // they had already moved on from is NOT put back in its place.
  });

  // Panel counterexample ②: replace, delete by hand, reinstall clean, remove.
  // The stale backup must not resurrect a statusLine they threw away.
  it('does not resurrect a backup after a clean reinstall', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths, { force: true });
    fs.writeFileSync(t.settingsPath, JSON.stringify({}), 'utf8');
    expect(installStatusline(paths).targets[0].outcome).toBe('installed');

    expect(removeStatusline(paths).targets[0].outcome).toBe('removed');
    expect(readSettings(t).statusLine).toBeUndefined();
  });

  it('consumes the backup, so a second cycle has nothing to put back', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths, { force: true });
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
    // Now the original is live again; force once more and it is saved again.
    expect(installStatusline(paths, { force: true }).targets[0].outcome).toBe('replaced');
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
  });

  // An unreadable backup is not the same as no backup: deleting on an I/O
  // error would destroy the very entry we promised to give back.
  it('holds rather than deleting when the backup is unreadable', () => {
    const t = withForeign('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths, { force: true });
    const dir = path.join(path.dirname(paths.scriptDest), 'statusline-replaced');
    const file = fs.readdirSync(dir)[0];
    fs.writeFileSync(path.join(dir, file), '{not json', 'utf8');

    expect(removeStatusline(paths).targets[0].outcome).toBe('skipped-no-backup');
    // The wmux statusLine is still there — nothing was silently thrown away.
    expect((readSettings(t).statusLine as { command: string }).command).toContain(WMUX_STATUSLINE_MARKER);
  });

  // One corrupt file used to be able to wipe every account's backup, because
  // they all shared one map. Per-target files bound the blast radius.
  it('keeps one account\'s damaged backup from touching another\'s', () => {
    const a = withForeign('acc-a', 'line-a.sh');
    const b = withForeign('acc-b', 'line-b.sh');
    const paths = makePaths([a, b]);
    installStatusline(paths, { force: true });
    const dir = path.join(path.dirname(paths.scriptDest), 'statusline-replaced');
    fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'corrupt', 'utf8');

    const outcomes = removeStatusline(paths).targets.map((t) => t.outcome).sort();
    expect(outcomes).toEqual(['restored', 'skipped-no-backup']);
  });

  it('reports a failing target without abandoning the rest', () => {
    const a = target('acc-a');
    const b = target('acc-b');
    // A FILE where the settings directory belongs: the read reports "missing",
    // and the write throws when it tries to create the directory.
    fs.mkdirSync(path.dirname(path.dirname(a.settingsPath)), { recursive: true });
    fs.writeFileSync(path.dirname(a.settingsPath), 'not a directory', 'utf8');
    const outcome = installStatusline(makePaths([a, b]));
    expect(outcome.targets[0].outcome).toBe('failed');
    // The catch swallows the exception so the other targets still run, which
    // means the reason has to travel on the report or `failed` says nothing.
    expect(outcome.targets[0].error).toBeTruthy();
    expect(outcome.targets[1].outcome).toBe('installed');
  });
});

describe('removeStatusline', () => {
  it('removes only a wmux-owned statusLine', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths);
    const outcome = removeStatusline(paths);
    expect(outcome.targets[0].outcome).toBe('removed');
    expect(readSettings(t).statusLine).toBeUndefined();
  });

  it('leaves a foreign statusLine untouched', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'custom' } }),
      'utf8',
    );
    const outcome = removeStatusline(makePaths([t]));
    expect(outcome.targets[0].outcome).toBe('nothing');
    expect((readSettings(t).statusLine as { command: string }).command).toBe('custom');
  });

  it('reports nothing for a missing settings.json', () => {
    const outcome = removeStatusline(makePaths([target('acc-a')]));
    expect(outcome.targets[0].outcome).toBe('nothing');
  });
});

describe('refreshStatuslineScript', () => {
  /** Simulate an app update: the bundled script moved on, the installed copy didn't. */
  function bumpSource(paths: SetupStatuslinePaths): void {
    const source = paths.scriptSource;
    if (!source) throw new Error('test fixture always builds a script source');
    fs.writeFileSync(source, '// statusline stub v2\n', 'utf8');
  }

  it('replaces a stale installed script when a wmux statusLine is set', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths);
    bumpSource(paths);
    expect(refreshStatuslineScript(paths)).toBe('refreshed');
    expect(fs.readFileSync(paths.scriptDest, 'utf8')).toBe('// statusline stub v2\n');
  });

  it('#2104 — the boot entry leaves the production script untouched when WMUX_DATA_SUFFIX is set', () => {
    const paths = makePaths([target('acc-a')]);
    installStatusline(paths);
    const before = fs.readFileSync(paths.scriptDest, 'utf8');
    bumpSource(paths);
    vi.stubEnv('WMUX_DATA_SUFFIX', '-dogfood');
    try {
      expect(refreshStatuslineScriptAtBoot(paths)).toBe('isolated');
      expect(fs.readFileSync(paths.scriptDest, 'utf8')).toBe(before);
      vi.stubEnv('WMUX_DATA_SUFFIX', '');
      expect(refreshStatuslineScriptAtBoot(paths)).toBe('refreshed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never touches settings.json — only the script file', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths);
    const before = fs.readFileSync(t.settingsPath, 'utf8');
    bumpSource(paths);
    refreshStatuslineScript(paths);
    expect(fs.readFileSync(t.settingsPath, 'utf8')).toBe(before);
  });

  it('reports up-to-date without rewriting an identical script', () => {
    const paths = makePaths([target('acc-a')]);
    installStatusline(paths);
    const mtime = fs.statSync(paths.scriptDest).mtimeMs;
    expect(refreshStatuslineScript(paths)).toBe('up-to-date');
    expect(fs.statSync(paths.scriptDest).mtimeMs).toBe(mtime);
  });

  it('does NOT enroll a user who never installed the statusline', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    expect(refreshStatuslineScript(paths)).toBe('not-installed');
    expect(fs.existsSync(paths.scriptDest)).toBe(false);
    expect(fs.existsSync(t.settingsPath)).toBe(false);
  });

  it('restores a referenced script that was deleted, without writing settings', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    installStatusline(paths);
    const settingsBefore = fs.readFileSync(t.settingsPath, 'utf8');
    fs.rmSync(paths.scriptDest); // file gone, but settings still points at it
    expect(refreshStatuslineScript(paths)).toBe('refreshed');
    expect(fs.existsSync(paths.scriptDest)).toBe(true);
    expect(fs.readFileSync(t.settingsPath, 'utf8')).toBe(settingsBefore);
  });

  it('does NOT restore when no target references the script', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    // settings.json exists but with no wmux statusLine; script absent.
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, JSON.stringify({ model: 'opus' }), 'utf8');
    expect(refreshStatuslineScript(paths)).toBe('not-installed');
    expect(fs.existsSync(paths.scriptDest)).toBe(false);
  });

  it('leaves the script alone when every target runs a FOREIGN statusLine', () => {
    const t = target('acc-a');
    const paths = makePaths([t]);
    // Script present (an old install), but the user has since switched to their
    // own statusLine — refreshing wmux's file would be pure surprise.
    fs.mkdirSync(path.dirname(paths.scriptDest), { recursive: true });
    fs.writeFileSync(paths.scriptDest, '// old\n', 'utf8');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'node my-own-line.js' } }),
      'utf8',
    );
    expect(refreshStatuslineScript(paths)).toBe('not-installed');
    expect(fs.readFileSync(paths.scriptDest, 'utf8')).toBe('// old\n');
  });

  it('reports no-source when the bundled script cannot be located', () => {
    const paths = makePaths([target('acc-a')]);
    installStatusline(paths);
    expect(refreshStatuslineScript({ ...paths, scriptSource: null })).toBe('no-source');
  });

  it('degrades to failed instead of throwing when the source is unreadable', () => {
    const paths = makePaths([target('acc-a')]);
    installStatusline(paths);
    expect(refreshStatuslineScript({ ...paths, scriptSource: path.join(tmpDir, 'gone.mjs') })).toBe(
      'failed',
    );
  });
});

describe('statusStatusline', () => {
  it('reports per-target states', () => {
    const a = target('acc-a');
    const b = target('acc-b');
    const c = target('acc-c');
    const paths = makePaths([a, b, c]);
    installStatusline({ ...paths, targets: [a] });
    fs.mkdirSync(path.dirname(b.settingsPath), { recursive: true });
    fs.writeFileSync(b.settingsPath, '{oops', 'utf8');
    const status = statusStatusline(paths);
    expect(status.targets.map((t) => t.state)).toEqual(['wmux', 'corrupt', 'missing']);
    expect(status.scriptExists).toBe(true);
  });
});

describe('readClaudeAccountTargets', () => {
  it('reads claude accounts from accounts.json, skipping codex and malformed rows', () => {
    const wmuxDir = path.join(tmpDir, '.wmux');
    fs.mkdirSync(wmuxDir, { recursive: true });
    fs.writeFileSync(
      path.join(wmuxDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        accounts: [
          { id: '1', name: 'work', vendor: 'claude', configDir: path.join(tmpDir, 'a') },
          { id: '2', name: 'gpt', vendor: 'codex', configDir: path.join(tmpDir, 'b') },
          { id: '3', name: 'broken', vendor: 'claude' },
        ],
        bindings: {},
      }),
      'utf8',
    );
    const targets = readClaudeAccountTargets(wmuxDir);
    expect(targets).toHaveLength(1);
    expect(targets[0].label).toBe('work');
    expect(targets[0].settingsPath).toBe(path.join(tmpDir, 'a', 'settings.json'));
  });

  it('returns empty on missing or corrupt accounts.json', () => {
    expect(readClaudeAccountTargets(path.join(tmpDir, 'nope'))).toEqual([]);
    const wmuxDir = path.join(tmpDir, '.wmux');
    fs.mkdirSync(wmuxDir, { recursive: true });
    fs.writeFileSync(path.join(wmuxDir, 'accounts.json'), 'garbage', 'utf8');
    expect(readClaudeAccountTargets(wmuxDir)).toEqual([]);
  });
});

describe('classifyStatusLine', () => {
  it('classifies none / wmux / foreign', () => {
    expect(classifyStatusLine({})).toBe('none');
    expect(classifyStatusLine({ statusLine: { type: 'command', command: `node "x/${WMUX_STATUSLINE_MARKER}"` } })).toBe('wmux');
    expect(classifyStatusLine({ statusLine: { type: 'command', command: 'other' } })).toBe('foreign');
    expect(classifyStatusLine({ statusLine: 'weird' })).toBe('foreign');
  });
});

describe('parseStatuslineArgs', () => {
  it('defaults to an unforced install', () => {
    expect(parseStatuslineArgs([])).toEqual({ action: 'install', force: false });
    expect(parseStatuslineArgs(['--force'])).toEqual({ action: 'install', force: true });
  });

  it('rejects --force on the read-only and undo actions', () => {
    expect(parseStatuslineArgs(['--force', '--remove']).action).toBe('error');
    expect(parseStatuslineArgs(['--force', '--status']).action).toBe('error');
    expect(parseStatuslineArgs(['--remove', '--status']).action).toBe('error');
  });

  it('rejects unknown flags rather than silently installing', () => {
    const parsed = parseStatuslineArgs(['--forse']);
    expect(parsed.action).toBe('error');
    expect(parsed.action === 'error' && parsed.message).toContain('--forse');
  });

  it('routes help, status, and remove', () => {
    expect(parseStatuslineArgs(['--help'])).toEqual({ action: 'help' });
    expect(parseStatuslineArgs(['--status'])).toEqual({ action: 'status' });
    expect(parseStatuslineArgs(['--remove'])).toEqual({ action: 'remove' });
  });
});

describe('foreignStatusLineCommand', () => {
  it('names the command a forced install would overwrite', () => {
    expect(foreignStatusLineCommand({ statusLine: { type: 'command', command: 'bunx ccusage' } }))
      .toBe('bunx ccusage');
  });

  it('is null for our own entry, for none, and for an unreadable shape', () => {
    expect(foreignStatusLineCommand({})).toBeNull();
    expect(foreignStatusLineCommand({ statusLine: { command: `node ${WMUX_STATUSLINE_MARKER}` } })).toBeNull();
    // Foreign but with no string command: still foreign, just nothing to show.
    expect(foreignStatusLineCommand({ statusLine: { type: 'command' } })).toBeNull();
  });

  it('rides along on the status probe so the UI can show it', () => {
    const t = target('acc-a');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(
      t.settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: 'bunx ccusage' } }),
      'utf8',
    );
    const status = statusStatusline(makePaths([t]));
    expect(status.targets[0]).toMatchObject({ state: 'foreign', foreignCommand: 'bunx ccusage' });
  });
});

describe('normalizedTargetKey', () => {
  it('resolves a symlinked config dir to one identity', () => {
    const real = path.join(tmpDir, 'real-claude');
    const link = path.join(tmpDir, 'linked-claude');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    expect(normalizedTargetKey(path.join(link, 'settings.json')))
      .toBe(normalizedTargetKey(path.join(real, 'settings.json')));
  });

  it('folds case on the case-insensitive platforms', () => {
    const a = normalizedTargetKey('/Users/x/.claude/settings.json');
    const b = normalizedTargetKey('/Users/x/.Claude/settings.json');
    // darwin and win32 treat those as one file; a case-sensitive FS does not.
    if (process.platform === 'darwin' || process.platform === 'win32') expect(a).toBe(b);
    else expect(a).not.toBe(b);
  });
});

// The native form runs the statusline's own wmux-native copy:
// `"<…/wmux-statusline-native>" "<…/wmux-statusline.mjs>"`. A stand-in binary
// (a shell script carrying the ownership marker) answers the self-test.
describe.skipIf(process.platform === 'win32')('the native statusline runtime', () => {
  const STUB = '// statusline stub\n';
  const stubPin = createHash('sha256').update(STUB).digest('hex');

  function nativePaths(targets: Array<{ label: string; settingsPath: string }>, pin = stubPin): SetupStatuslinePaths {
    const nativeSource = path.join(tmpDir, 'build', 'wmux-native');
    fs.mkdirSync(path.dirname(nativeSource), { recursive: true });
    fs.writeFileSync(nativeSource, `#!/bin/sh\n# wmux-managed: native-hooks\necho "wmux-statusline protocol 1 ${pin}"\n`, { mode: 0o755 });
    return { ...makePaths(targets), nativeSource, nativeDest: path.join(tmpDir, '.wmux', 'hooks', 'wmux-statusline-native') };
  }
  const commandOf = (t: { settingsPath: string }): string => (readSettings(t).statusLine as { command: string }).command;
  // The suite runs as the isolated instance `-vitest`; these cases are the installed wmux's.
  beforeEach(() => { vi.stubEnv('WMUX_DATA_SUFFIX', ''); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('runs the native copy when its pin is the installed script\'s; still a wmux entry', () => {
    const t = target('acc');
    const paths = nativePaths([t]);
    installStatusline(paths);
    expect(commandOf(t)).toBe(`"${paths.nativeDest}" "${paths.scriptDest}"`);
    expect(statuslineNativeOf(commandOf(t))).toBe(paths.nativeDest);
    expect(fs.statSync(paths.nativeDest!).mode & 0o777).toBe(0o755);
    expect(classifyStatusLine(readSettings(t))).toBe('wmux');
  });

  it('a copy ported from another script, or no shipped build: node', () => {
    const a = target('a');
    installStatusline(nativePaths([a], 'f'.repeat(64)));
    expect(commandOf(a)).toMatch(/^node "/);
    const b = target('b');
    installStatusline(makePaths([b]));
    expect(commandOf(b)).toMatch(/^node "/);
  });

  it('a forced install\'s backup follows the entry to the native form, so remove still restores', () => {
    const t = target('acc');
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: 'bunx ccusage' } }));
    installStatusline(makePaths([t]), { force: true });
    expect(commandOf(t)).toMatch(/^node "/);
    installStatusline(nativePaths([t]));
    expect(statuslineNativeOf(commandOf(t))).not.toBeNull();
    expect(removeStatusline(nativePaths([t])).targets[0].outcome).toBe('restored');
    expect(commandOf(t)).toBe('bunx ccusage');
  });

  // CodeRabbit on #3646: backup and entry must never disagree, or a later
  // remove drops the line it promised to put back.
  function forcedOverForeign(t: { label: string; settingsPath: string }): void {
    fs.mkdirSync(path.dirname(t.settingsPath), { recursive: true });
    fs.writeFileSync(t.settingsPath, JSON.stringify({ statusLine: { type: 'command', command: 'bunx ccusage' } }));
    installStatusline(makePaths([t]), { force: true });
  }
  const backupDir = (paths: SetupStatuslinePaths): string => path.join(path.dirname(paths.scriptDest), 'statusline-replaced');

  it.skipIf(process.getuid?.() === 0)('a backup that cannot follow the entry leaves the entry on its old form', () => {
    const t = target('acc');
    forcedOverForeign(t);
    const before = commandOf(t);
    const paths = nativePaths([t]);
    const dir = backupDir(paths);
    fs.chmodSync(dir, 0o500);
    try {
      expect(installStatusline(paths).targets[0].outcome).toBe('skipped-no-backup');
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(commandOf(t)).toBe(before);
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
    expect(commandOf(t)).toBe('bunx ccusage');
  });

  it.skipIf(process.getuid?.() === 0)('a settings write that fails puts the carried backup back', () => {
    const t = target('acc');
    forcedOverForeign(t);
    const paths = nativePaths([t]);
    fs.chmodSync(path.dirname(t.settingsPath), 0o500);
    try {
      expect(installStatusline(paths).targets[0].outcome).toBe('failed');
    } finally {
      fs.chmodSync(path.dirname(t.settingsPath), 0o700);
    }
    expect(commandOf(t)).toMatch(/^node "/);
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
    expect(commandOf(t)).toBe('bunx ccusage');
  });

  it('a crash between the backup write and the settings write loses nothing: remove still restores', () => {
    const t = target('acc');
    forcedOverForeign(t);
    const before = fs.readFileSync(t.settingsPath, 'utf8');
    const paths = nativePaths([t]);
    const backup = path.join(backupDir(paths), fs.readdirSync(backupDir(paths))[0]);
    let halfway = '';
    writing.before = (file) => { if (file === t.settingsPath) halfway = fs.readFileSync(backup, 'utf8'); };
    try {
      installStatusline(paths);
    } finally {
      writing.before = undefined;
    }
    expect(commandOf(t)).not.toBe(JSON.parse(before).statusLine.command);
    expect(JSON.parse(fs.readFileSync(backup, 'utf8'))).not.toHaveProperty('previousCommand');
    // What a crash between the two writes leaves.
    fs.writeFileSync(t.settingsPath, before);
    fs.writeFileSync(backup, halfway);
    expect(removeStatusline(paths).targets[0].outcome).toBe('restored');
    expect(commandOf(t)).toBe('bunx ccusage');
  });

  it('once the entry has changed form, its old command is no longer one to restore over', () => {
    const t = target('acc');
    forcedOverForeign(t);
    const before = fs.readFileSync(t.settingsPath, 'utf8');
    const paths = nativePaths([t]);
    installStatusline(paths);
    fs.writeFileSync(t.settingsPath, before);
    expect(removeStatusline(paths).targets[0].outcome).toBe('removed');
  });

  it('at boot, an entry whose native copy is gone goes back to node', () => {
    const t = target('acc');
    const paths = nativePaths([t]);
    installStatusline(paths);
    fs.rmSync(paths.nativeDest!);
    refreshStatuslineNative({ ...paths, nativeSource: null });
    expect(commandOf(t)).toBe(`node "${paths.scriptDest}"`);
  });

  it('at boot, a native entry\'s copy is refreshed from the shipped build', () => {
    const t = target('acc');
    const paths = nativePaths([t]);
    installStatusline(paths);
    fs.rmSync(paths.nativeDest!);
    refreshStatuslineNative(paths);
    expect(fs.existsSync(paths.nativeDest!)).toBe(true);
    expect(statuslineNativeOf(commandOf(t))).toBe(paths.nativeDest);
  });

  it('an isolated instance leaves the form of a wmux entry as it is', () => {
    const t = target('acc');
    const paths = nativePaths([t]);
    installStatusline(paths);
    const before = commandOf(t);
    vi.stubEnv('WMUX_DATA_SUFFIX', '-iso');
    installStatusline(makePaths([t]));
    expect(commandOf(t)).toBe(before);
  });
});
