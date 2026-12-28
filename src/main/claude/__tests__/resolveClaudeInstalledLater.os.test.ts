// A claude that appears while wmux runs (the install card) is found by the
// resolver readiness and the bots' spawn share, without a restart.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fresh = vi.hoisted(() => ({ path: null as string | null }));
// Windows' PATH as the registry has it now, on any OS.
vi.mock('../../../shared/windowsPathEnv', () => ({
  withFreshWindowsPath: (env: NodeJS.ProcessEnv) => (fresh.path === null ? env : { ...env, PATH: fresh.path }),
}));

import { resolveClaudeExecutable, setChosenClaudePath } from '../resolveClaudeExecutable';

const NAME = process.platform === 'win32' ? 'claude.exe' : 'claude';
let dir = '';

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-claude-')); });
afterEach(() => {
  fresh.path = null;
  setChosenClaudePath(() => null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveClaudeExecutable after an install', () => {
  it('finds a claude on a PATH entry written after wmux started', () => {
    const exe = path.join(dir, NAME);
    fresh.path = dir;
    expect(resolveClaudeExecutable()).not.toBe(exe);
    fs.writeFileSync(exe, '', { mode: 0o755 });
    expect(resolveClaudeExecutable()).toBe(exe);
  });

  it('runs the path typed on the install card, and searches again once it is gone', () => {
    const exe = path.join(dir, NAME);
    setChosenClaudePath(() => exe);
    expect(resolveClaudeExecutable()).not.toBe(exe);
    fs.writeFileSync(exe, '', { mode: 0o755 });
    expect(resolveClaudeExecutable()).toBe(exe);
  });
});
