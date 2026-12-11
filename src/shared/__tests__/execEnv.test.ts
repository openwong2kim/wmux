import { describe, it, expect, vi, beforeEach } from 'vitest';

// A macOS GUI launch inherits only launchd's minimal PATH and can't find Homebrew
// git — execFile('git', …) seeing only this PATH failed quietly, which was the cause
// of the branch-sync badge not appearing in the workspace sidebar on macOS
// (owner-reported 2026-07-19). This locks that getExecEnv() augments PATH with the
// Homebrew/system paths on mac only.

vi.mock('../platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform')>();
  return { ...actual, isMac: true };
});

describe('getExecEnv', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('macOS: augments PATH with the Homebrew/system paths', async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const { getExecEnv } = await import('../execEnv');
      const env = getExecEnv();
      expect(env.PATH).toContain('/opt/homebrew/bin');
      expect(env.PATH).toContain('/usr/local/bin');
      expect(env.PATH).toContain('/usr/bin'); // preserves the existing PATH
      // ~/.local/bin: per-user CLI installs (the tailscale shim case, 2026-07-27).
      // Substring match, not split(':') — on a Windows CI runner (isMac mocked
      // true) path.join yields C:\Users\..., whose drive colon breaks the split.
      const { default: os } = await import('node:os');
      const { default: path } = await import('node:path');
      expect(env.PATH).toContain(path.join(os.homedir(), '.local', 'bin'));
      expect(env.PATH).toContain(path.join(os.homedir(), '.opencode', 'bin'));
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('macOS: does not add a path that is already in PATH', async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = '/opt/homebrew/bin:/usr/bin';
    try {
      const { getExecEnv } = await import('../execEnv');
      const env = getExecEnv();
      const occurrences = (env.PATH ?? '').split(':').filter((p) => p === '/opt/homebrew/bin').length;
      expect(occurrences).toBe(1);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('getExecEnv on Linux', () => {
  it('appends only the per-user install dirs, not the Homebrew paths', async () => {
    vi.doMock('../platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../platform')>();
      return { ...actual, isMac: false, isLinux: true };
    });
    vi.resetModules();
    const originalPath = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const { getExecEnv } = await import('../execEnv');
      const { default: os } = await import('node:os');
      const { default: path } = await import('node:path');
      const env = getExecEnv();
      expect(env.PATH).toContain(path.join(os.homedir(), '.opencode', 'bin'));
      expect(env.PATH).toContain(path.join(os.homedir(), '.local', 'bin'));
      expect(env.PATH).not.toContain('/opt/homebrew/bin');
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('getExecEnv on Windows', () => {
  it('returns process.env as-is (no recompute)', async () => {
    vi.doMock('../platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../platform')>();
      return { ...actual, isMac: false, isLinux: false };
    });
    vi.resetModules();
    const { getExecEnv } = await import('../execEnv');
    expect(getExecEnv()).toBe(process.env);
  });
});

describe('agentExecEnv in an isolated instance', () => {
  beforeEach(() => {
    vi.resetModules();
    // macOS, whatever an earlier block's doMock left.
    vi.doMock('../platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../platform')>();
      return { ...actual, isMac: true, isLinux: false };
    });
  });

  const withEnv = async (vars: Record<string, string | undefined>, run: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await run(); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };

  it('a data suffix with WMUX_NO_PATH_REFRESH=1 launches agents on the PATH as given, with no fixed agent dirs', async () => {
    await withEnv({ WMUX_DATA_SUFFIX: '-verify-a', WMUX_NO_PATH_REFRESH: '1' }, async () => {
      const { agentExecEnv } = await import('../execEnv');
      const env = await agentExecEnv({ PATH: '/rig/fake-bin:/usr/bin', HOME: '/rig' });
      expect(env.PATH).toBe('/rig/fake-bin:/usr/bin');
    });
  });

  it('the normal app (no suffix), or a suffix without the knob, still adds the fixed agent dirs', async () => {
    for (const vars of [{ WMUX_DATA_SUFFIX: undefined, WMUX_NO_PATH_REFRESH: '1' }, { WMUX_DATA_SUFFIX: '-dev', WMUX_NO_PATH_REFRESH: undefined }]) {
      // A shell that is no login shell: no real shell runs in the test.
      await withEnv({ ...vars, SHELL: '/x/not-a-login-shell' }, async () => {
        const { agentExecEnv } = await import('../execEnv');
        const env = await agentExecEnv({ PATH: '/usr/bin', HOME: '/rig' });
        expect(env.PATH).toContain('/opt/homebrew/bin');
      });
    }
  });
});
