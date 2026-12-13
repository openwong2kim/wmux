import { beforeEach, describe, expect, it, vi } from 'vitest';
import { wslShareToLinux } from '../../../shared/wslPaths';
import { resolveRespawnCwd, resolveStartupCwd, shouldHealSurfaceCwd, withDefaultShell, withWorkspaceProfile, withRoleBinding, type PtyCreateOptions } from '../ptyCreateOptions';

describe('withRoleBinding (D2)', () => {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  beforeEach(() => logSpy.mockClear());

  it('enforces the bound model on a bound pane\'s initialCommand', () => {
    const out = withRoleBinding(
      { workspaceId: 'ws', initialCommand: 'claude' },
      { agent: 'claude', model: 'haiku' },
    );
    expect(out.initialCommand).toBe('claude --model haiku');
  });

  it('is a no-op when there is no binding', () => {
    const options = { workspaceId: 'ws', initialCommand: 'claude' };
    expect(withRoleBinding(options, undefined)).toBe(options);
  });

  // P2-C — a wmux.json leaf can declare a role next to `restart`, which makes
  // the funnel pick the exec branch. Skipping exec would have made that exact
  // combination a silent no-op.
  it("enforces the bound model on a supervised leaf's exec unit", () => {
    const out = withRoleBinding(
      { workspaceId: 'ws', exec: 'claude /loop' },
      { agent: 'claude', model: 'haiku' },
    );
    expect(out.exec).toBe('claude --model haiku /loop');
  });

  it('leaves a non-agent exec unit untouched', () => {
    const options = { workspaceId: 'ws', exec: 'npm run dev' };
    expect(withRoleBinding(options, { agent: 'claude', model: 'haiku' })).toBe(options);
  });

  it('is a no-op when there is no command of either shape', () => {
    const options = { workspaceId: 'ws' };
    expect(withRoleBinding(options, { agent: 'claude', model: 'haiku' })).toBe(options);
  });

  it('does not override an explicit --model already in the seed command', () => {
    const options = { workspaceId: 'ws', initialCommand: 'claude --model opus' };
    expect(withRoleBinding(options, { agent: 'claude', model: 'haiku' })).toBe(options);
  });

  // P1-1 — a seeded project command is usually NOT an agent launch.
  it('leaves a non-agent seed command untouched even with args bound', () => {
    const options = { workspaceId: 'ws', initialCommand: 'npm run dev' };
    expect(withRoleBinding(options, { args: '--dangerously-skip-permissions' })).toBe(options);
  });

  // P2-7 — this path alters what runs with no response to carry a note.
  it('logs an audit line with the role and before/after when it rewrites', () => {
    withRoleBinding(
      { workspaceId: 'ws', initialCommand: 'claude' },
      { agent: 'claude', model: 'haiku' },
      'Builder',
    );
    expect(logSpy).toHaveBeenCalledWith(
      '[wmux:role-binding] seed command rewritten',
      expect.objectContaining({
        role: 'Builder',
        field: 'initialCommand',
        before: 'claude',
        after: 'claude --model haiku',
      }),
    );
  });

  it('names the exec field in the audit line so the two paths are distinguishable', () => {
    withRoleBinding({ workspaceId: 'ws', exec: 'claude' }, { agent: 'claude', model: 'haiku' }, 'Tester');
    expect(logSpy).toHaveBeenCalledWith(
      '[wmux:role-binding] seed command rewritten',
      expect.objectContaining({ role: 'Tester', field: 'exec' }),
    );
  });

  it('logs nothing when the seed command is unchanged', () => {
    withRoleBinding({ workspaceId: 'ws', initialCommand: 'npm run dev' }, { args: '--foo' }, 'Builder');
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe('withRoleBinding and custom agents', () => {
  it('a line built for a custom agent carries the definition it was built from', () => {
    const tern = { name: 'Tern', command: 'tern', args: 'chat', modelFlag: '--model' };
    const out = withRoleBinding<PtyCreateOptions>({ initialCommand: 'tern chat' }, { agent: 'tern', model: 'm1' }, 'Builder', undefined, [tern]);
    expect(out.initialCommand).toBe('tern chat --model m1');
    expect(out.customAgent).toEqual(tern);
    // A line that already starts it (a picker's) carries it too.
    const picked = withRoleBinding<PtyCreateOptions>({ initialCommand: 'tern chat' }, { agent: 'tern' }, undefined, undefined, [tern]);
    expect(picked.initialCommand).toBe('tern chat');
    expect(picked.customAgent).toEqual(tern);
    // A registry agent's line carries none.
    expect(withRoleBinding<PtyCreateOptions>({ initialCommand: 'claude' }, { agent: 'claude', model: 'opus' }, 'Builder', undefined, [tern]).customAgent).toBeUndefined();
  });
});

describe('withDefaultShell', () => {
  it('leaves a WSL share folder without the default shell, so the folder picks WSL; a named shell stays', () => {
    const share = '\\\\wsl.localhost\\Ubuntu\\home\\me';
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    expect(withDefaultShell({ workspaceId: 'ws-1', cwd: share }, pwsh)).toEqual({ workspaceId: 'ws-1', cwd: share });
    expect(withDefaultShell({ workspaceId: 'ws-1', cwd: share, shell: pwsh }, 'C:\\x\\cmd.exe')).toMatchObject({ shell: pwsh });
    expect(withDefaultShell({ workspaceId: 'ws-1', cwd: 'C:\\code' }, pwsh)).toMatchObject({ shell: pwsh });
  });

  it('uses the stored detected shell path when no shell is specified', () => {
    expect(withDefaultShell({ workspaceId: 'ws-1' }, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toEqual({
      workspaceId: 'ws-1',
      shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    });
  });

  it('keeps an explicitly requested shell', () => {
    expect(withDefaultShell({ shell: 'cmd.exe' }, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toEqual({
      shell: 'cmd.exe',
    });
  });

  it('does not pass legacy setting aliases as executable shell values', () => {
    expect(withDefaultShell({ workspaceId: 'ws-1' }, 'powershell')).toEqual({
      workspaceId: 'ws-1',
    });
  });
});

describe('withWorkspaceProfile', () => {
  it('returns the original options unchanged when there is no profile', () => {
    const opts = { workspaceId: 'ws-1' };
    expect(withWorkspaceProfile(opts, undefined)).toBe(opts);
  });

  it('overlays profile env and startup command', () => {
    expect(
      withWorkspaceProfile(
        { workspaceId: 'ws-1' },
        { env: { CLAUDE_CONFIG_DIR: 'C:/a' }, defaultPaneCommand: 'claude' },
      ),
    ).toEqual({
      workspaceId: 'ws-1',
      env: { CLAUDE_CONFIG_DIR: 'C:/a' },
      initialCommand: 'claude',
    });
  });

  it('lets a caller-supplied pane env override the workspace env', () => {
    const result = withWorkspaceProfile(
      { workspaceId: 'ws-1', env: { FOO: 'pane' } },
      { env: { FOO: 'workspace', BAR: 'workspace' } },
    );
    expect(result.env).toEqual({ FOO: 'pane', BAR: 'workspace' });
  });

  it('does not overwrite an explicit initialCommand', () => {
    const result = withWorkspaceProfile(
      { workspaceId: 'ws-1', initialCommand: 'explicit' },
      { defaultPaneCommand: 'profile' },
    );
    expect(result.initialCommand).toBe('explicit');
  });

  it('leaves env/initialCommand absent for an empty profile', () => {
    expect(withWorkspaceProfile({ workspaceId: 'ws-1' }, {})).toEqual({ workspaceId: 'ws-1' });
  });
});

// Issues #173/#174/#175: priority chain for a new terminal's starting directory.
describe('resolveStartupCwd', () => {
  it('prefers the split seed when the toggle is on', () => {
    expect(resolveStartupCwd({
      splitSeed: 'D:\\proj',
      splitInheritsCwd: true,
      profile: { startupCwd: 'C:\\ws' },
      startupDirectory: 'C:\\global',
    })).toBe('D:\\proj');
  });

  it('ignores the split seed when the toggle is off (#174)', () => {
    expect(resolveStartupCwd({
      splitSeed: 'D:\\proj',
      splitInheritsCwd: false,
      profile: { startupCwd: 'C:\\ws' },
      startupDirectory: 'C:\\global',
    })).toBe('C:\\ws');
  });

  it('falls back profile → global → undefined', () => {
    expect(resolveStartupCwd({
      splitInheritsCwd: true,
      profile: { startupCwd: 'C:\\ws' },
      startupDirectory: 'C:\\global',
    })).toBe('C:\\ws');
    expect(resolveStartupCwd({
      splitInheritsCwd: true,
      startupDirectory: 'C:\\global',
    })).toBe('C:\\global');
    expect(resolveStartupCwd({ splitInheritsCwd: true })).toBeUndefined();
  });

  describe('split seed that is a Linux path (WSL share workspace)', () => {
    const share = '\\\\wsl.localhost\\Debian\\home\\me';

    it('does not inherit a seed with a literal backslash; falls back to the profile cwd', () => {
      const out = resolveStartupCwd({
        splitSeed: '/home/me/a\\b',
        splitInheritsCwd: true,
        profile: { startupCwd: share } as never,
      });
      expect(out).toBe(share);
    });

    it('rebases a Linux seed into the profile WSL share so main converts it', () => {
      const out = resolveStartupCwd({
        splitSeed: '/home/me/repo',
        splitInheritsCwd: true,
        profile: { startupCwd: share },
      });
      expect(out).toBe('\\\\wsl.localhost\\Debian\\home\\me\\repo');
      expect(wslShareToLinux(out!)).toEqual({ distro: 'Debian', linuxPath: '/home/me/repo' });
    });

    it('rebases the Linux root', () => {
      const out = resolveStartupCwd({ splitSeed: '/', splitInheritsCwd: true, profile: { startupCwd: share } });
      expect(wslShareToLinux(out!)).toEqual({ distro: 'Debian', linuxPath: '/' });
    });

    it('leaves a Linux seed alone when the profile startupCwd is not a share', () => {
      expect(resolveStartupCwd({ splitSeed: '/home/me/repo', splitInheritsCwd: true, profile: { startupCwd: 'C:\\ws' } })).toBe('/home/me/repo');
      expect(resolveStartupCwd({ splitSeed: '/home/me/repo', splitInheritsCwd: true })).toBe('/home/me/repo');
    });

    it('leaves a non-Linux seed alone', () => {
      expect(resolveStartupCwd({ splitSeed: 'D:\\proj', splitInheritsCwd: true, profile: { startupCwd: share } })).toBe('D:\\proj');
      expect(resolveStartupCwd({ splitSeed: '//host/x', splitInheritsCwd: true, profile: { startupCwd: share } })).toBe('//host/x');
    });

    it('ignores the seed entirely when splitInheritsCwd is false', () => {
      expect(resolveStartupCwd({ splitSeed: '/home/me/repo', splitInheritsCwd: false, profile: { startupCwd: share } })).toBe(share);
    });
  });

  it('ignores an empty-string split seed and falls to profile.startupCwd (#515 healthy path)', () => {
    // A split from a parent whose tracked cwd is empty must not seed '' — it
    // falls through to the profile default, not home.
    expect(resolveStartupCwd({
      splitSeed: '',
      splitInheritsCwd: true,
      profile: { startupCwd: 'C:\\ws' },
      startupDirectory: 'C:\\global',
    })).toBe('C:\\ws');
  });

  it('treats an empty/whitespace global setting as unset', () => {
    expect(resolveStartupCwd({ splitInheritsCwd: true, startupDirectory: '   ' })).toBeUndefined();
    expect(resolveStartupCwd({ splitInheritsCwd: true, startupDirectory: '' })).toBeUndefined();
  });

  it('skips a profile whose startupCwd is unset', () => {
    expect(resolveStartupCwd({
      splitInheritsCwd: true,
      profile: { env: { FOO: 'bar' } },
      startupDirectory: 'C:\\global',
    })).toBe('C:\\global');
  });
});

// Issue #515: an ordinary blank-slate self-create is a NEW shell, so the
// workspace default OUTRANKS the surface's tracked cwd — the inverse of
// resolveStartupCwd's split-seed-first semantics. Known dead-session recovery
// bypasses this helper through #650's main-validated recoveryCwds path.
describe('resolveRespawnCwd', () => {
  it('prefers profile.startupCwd over a non-empty (contaminated) surface cwd', () => {
    // This is the core #515 heal: the surface tracks home, the profile is
    // configured — the respawn must land in the profile dir, not home.
    expect(resolveRespawnCwd({
      surfaceCwd: 'C:\\Users\\rizz',
      profile: { startupCwd: 'D:\\proj' },
      startupDirectory: 'C:\\global',
    })).toBe('D:\\proj');
  });

  it('honors a non-empty surface cwd when there is no profile.startupCwd', () => {
    expect(resolveRespawnCwd({
      surfaceCwd: 'D:\\live',
      profile: { env: { FOO: 'bar' } },
      startupDirectory: 'C:\\global',
    })).toBe('D:\\live');
  });

  it('falls back surface → global → undefined', () => {
    expect(resolveRespawnCwd({ surfaceCwd: '', startupDirectory: 'C:\\global' })).toBe('C:\\global');
    expect(resolveRespawnCwd({ startupDirectory: 'C:\\global' })).toBe('C:\\global');
    expect(resolveRespawnCwd({})).toBeUndefined();
  });

  it('treats an empty/whitespace surface cwd and global as unset', () => {
    expect(resolveRespawnCwd({ surfaceCwd: '   ', startupDirectory: '  ' })).toBeUndefined();
    expect(resolveRespawnCwd({ surfaceCwd: '' })).toBeUndefined();
  });
});

describe('shouldHealSurfaceCwd', () => {
  it('keeps ordinary #515 behavior for explicit and implicit cwd requests', () => {
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'C:\\repo', requestedCwd: 'c:\\repo\\' })).toBe(true);
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'C:\\Users\\me', requestedCwd: 'C:\\missing' })).toBe(false);
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'C:\\Users\\me' })).toBe(true);
  });

  it('accepts either validated dead-session recovery candidate', () => {
    const recoveryCwds = { spawnCwd: 'D:\\project', cwd: 'D:\\project\\subdir' };
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'd:\\project\\', recoveryCwds })).toBe(true);
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'D:\\project\\subdir', recoveryCwds })).toBe(true);
  });

  it('does not engrave a recovery home fallback onto the surface', () => {
    expect(shouldHealSurfaceCwd({
      spawnedCwd: 'C:\\Users\\me',
      recoveryCwds: { spawnCwd: 'D:\\missing', cwd: 'D:\\also-missing' },
    })).toBe(false);
    expect(shouldHealSurfaceCwd({ spawnedCwd: 'C:\\Users\\me', recoveryCwds: {} })).toBe(false);
  });

  it('preserves POSIX case sensitivity while normalizing separators', () => {
    expect(shouldHealSurfaceCwd({
      spawnedCwd: '/Users/Foo/project/',
      recoveryCwds: { spawnCwd: '/Users/Foo/project' },
    })).toBe(true);
    expect(shouldHealSurfaceCwd({
      spawnedCwd: '/users/foo/project',
      recoveryCwds: { spawnCwd: '/Users/Foo/project' },
    })).toBe(false);
  });
});
