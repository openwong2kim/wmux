import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePaneShell, type ShellCatalog } from '../ptyCreateOptions';

// Store and i18n stand-ins: withPaneShell's notice is a toast.
const pushToast = vi.fn();
vi.mock('../../stores', () => ({ useStore: { getState: () => ({ pushToast }) } }));
vi.mock('../../i18n', () => ({ t: (key: string, vars?: Record<string, string>) => `${key}:${vars?.shell ?? ''}` }));

import { forgetShellCatalog, readShellCatalog, resetShellCatalogCacheForTest, resetStaleShellNoticesForTest, withPaneShell, withPaneShellFrom, withPaneShellThen } from '../paneShell';

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WINPS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const WSL = 'C:\\Windows\\System32\\wsl.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

const catalog: ShellCatalog = { shells: [PWSH, WINPS, WSL], wslDistros: ['Test-Distro', 'Other'] };

describe('resolvePaneShell: workspace value → global default → platform default', () => {
  it('uses the workspace shell over the global default', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { shell: PWSH }, WINPS, catalog);
    expect(r.source).toBe('workspace');
    expect(r.options.shell).toBe(PWSH);
    expect(r.stale).toBeUndefined();
  });

  it('falls back to the global default when the workspace names no shell', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { startupCwd: 'C:\\p' }, WINPS, catalog);
    expect(r.source).toBe('global');
    expect(r.options.shell).toBe(WINPS);
  });

  it('leaves the shell to main (platform default) when neither is set', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, undefined, '', catalog);
    expect(r.source).toBe('none');
    expect(r.options.shell).toBeUndefined();
  });

  it('a legacy global value withDefaultShell drops stays dropped', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, undefined, 'powershell', catalog);
    expect(r.source).toBe('none');
    expect(r.options.shell).toBeUndefined();
  });

  it('keeps a shell the create names itself over the workspace shell', () => {
    const r = resolvePaneShell({ shell: 'wsl.exe', wslDistro: 'Other' }, { shell: PWSH }, WINPS, catalog);
    expect(r.source).toBe('explicit');
    expect(r.options).toEqual({ shell: 'wsl.exe', wslDistro: 'Other' });
  });

  it('lets a WSL share folder pick its shell, as it did over the global default', () => {
    const cwd = '\\\\wsl.localhost\\Test-Distro\\home\\box';
    const r = resolvePaneShell({ cwd }, { shell: PWSH }, WINPS, catalog);
    expect(r.source).toBe('none');
    expect(r.options.shell).toBeUndefined();
  });

  it('passes a WSL workspace choice as wsl.exe + wslDistro', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { shell: WSL, wslDistro: 'Test-Distro' }, WINPS, catalog);
    expect(r.source).toBe('workspace');
    expect(r.options).toMatchObject({ shell: WSL, wslDistro: 'Test-Distro' });
  });

  it('a WSL workspace shell without a distribution leaves the distro to the WSL setting', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { shell: WSL }, WINPS, catalog);
    expect(r.options.shell).toBe(WSL);
    expect(r.options.wslDistro).toBeUndefined();
  });

  it('ignores a distribution saved with a non-WSL shell', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { shell: PWSH, wslDistro: 'Test-Distro' }, WINPS, catalog);
    expect(r.options.shell).toBe(PWSH);
    expect(r.options.wslDistro).toBeUndefined();
  });

  it('matches Windows paths without case or separator differences', () => {
    const r = resolvePaneShell({}, { shell: 'c:/program files/powershell/7/PWSH.EXE' }, WINPS, catalog);
    expect(r.source).toBe('workspace');
  });

  it('trusts the workspace value when no catalog was read (main still checks the shell)', () => {
    const r = resolvePaneShell({}, { shell: GIT_BASH }, WINPS, null);
    expect(r.source).toBe('workspace');
    expect(r.options.shell).toBe(GIT_BASH);
  });
});

describe('resolvePaneShell: a stale workspace value falls back, never fails the spawn', () => {
  it('a shell no longer detected falls back to the global default and is reported', () => {
    const r = resolvePaneShell({ workspaceId: 'ws' }, { shell: GIT_BASH }, WINPS, catalog);
    expect(r.source).toBe('global');
    expect(r.options.shell).toBe(WINPS);
    expect(r.stale).toEqual({ shell: GIT_BASH, reason: 'shell' });
  });

  it('a removed shell with no global default leaves main its platform default', () => {
    const r = resolvePaneShell({}, { shell: GIT_BASH }, '', catalog);
    expect(r.source).toBe('none');
    expect(r.options.shell).toBeUndefined();
    expect(r.stale).toEqual({ shell: GIT_BASH, reason: 'shell' });
  });

  it('a WSL distribution no longer listed falls back to the global default', () => {
    const r = resolvePaneShell({}, { shell: WSL, wslDistro: 'Gone' }, PWSH, catalog);
    expect(r.options).toEqual({ shell: PWSH });
    expect(r.stale).toEqual({ shell: WSL, wslDistro: 'Gone', reason: 'distro' });
  });

  it('a WSL shell itself gone is reported as the shell, distribution and all', () => {
    const r = resolvePaneShell({}, { shell: WSL, wslDistro: 'Test-Distro' }, PWSH, { shells: [PWSH], wslDistros: ['Test-Distro'] });
    expect(r.stale).toEqual({ shell: WSL, wslDistro: 'Test-Distro', reason: 'shell' });
  });

  it('an empty shell list is unknown: not proof the shell is gone, nor a reason to spawn it', () => {
    const r = resolvePaneShell({}, { shell: GIT_BASH }, WINPS, { shells: [], wslDistros: null });
    expect(r.options.shell).toBe(WINPS);
    expect(r.unchecked).toBe(true);
    expect(r.stale).toBeUndefined();
  });

  it('an empty or unknown distro list neither confirms the distribution nor calls it gone: the default shell starts', () => {
    for (const wslDistros of [[], null]) {
      const r = resolvePaneShell({}, { shell: WSL, wslDistro: 'Test-Distro' }, PWSH, { shells: [WSL], wslDistros });
      expect(r.options).toEqual({ shell: PWSH });
      expect(r.unchecked).toBe(true);
      expect(r.stale).toBeUndefined();
    }
  });

  it('a WSL choice with no distribution needs no distro list', () => {
    const r = resolvePaneShell({}, { shell: WSL }, PWSH, { shells: [WSL], wslDistros: null });
    expect(r.source).toBe('workspace');
  });
});

describe('withPaneShell', () => {
  const list = vi.fn();
  const wslDistros = vi.fn();
  beforeEach(() => {
    resetStaleShellNoticesForTest();
    resetShellCatalogCacheForTest();
    pushToast.mockClear();
    list.mockReset().mockResolvedValue([
      { name: 'PowerShell 7', path: PWSH },
      { name: 'WSL', path: WSL },
    ]);
    wslDistros.mockReset().mockResolvedValue(['Test-Distro']);
    (globalThis as unknown as { window: unknown }).window = { electronAPI: { shell: { list, wslDistros } } };
  });
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  it('asks main for nothing when the workspace names no shell', async () => {
    const out = await withPaneShell({ workspaceId: 'ws' }, { env: { A: '1' } }, WINPS);
    expect(out.shell).toBe(WINPS);
    expect(list).not.toHaveBeenCalled();
    expect(wslDistros).not.toHaveBeenCalled();
  });

  it('asks main for nothing when the create names its own shell', async () => {
    const out = await withPaneShell({ shell: 'cmd.exe' }, { shell: PWSH }, WINPS);
    expect(out.shell).toBe('cmd.exe');
    expect(list).not.toHaveBeenCalled();
  });

  it('starts a detected workspace shell, reading distros only for a WSL choice', async () => {
    expect((await withPaneShell({}, { shell: PWSH }, WINPS)).shell).toBe(PWSH);
    expect(wslDistros).not.toHaveBeenCalled();
    const wsl = await withPaneShell({}, { shell: WSL, wslDistro: 'Test-Distro' }, WINPS);
    expect(wsl).toMatchObject({ shell: WSL, wslDistro: 'Test-Distro' });
    expect(wslDistros).toHaveBeenCalledTimes(1);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('a removed shell falls back to the global default with one visible notice per workspace and choice', async () => {
    const first = await withPaneShell({ workspaceId: 'ws' }, { shell: GIT_BASH }, WINPS);
    expect(first.shell).toBe(WINPS);
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast.mock.calls[0][0]).toMatchObject({ level: 'warn', message: 'workspaceProfile.shellStaleToast:Bash' });
    await withPaneShell({ workspaceId: 'ws' }, { shell: GIT_BASH }, WINPS);
    expect(pushToast).toHaveBeenCalledTimes(1);
    await withPaneShell({ workspaceId: 'ws2' }, { shell: GIT_BASH }, WINPS);
    expect(pushToast).toHaveBeenCalledTimes(2);
  });

  it('a removed distribution is named as the distribution in the notice', async () => {
    const out = await withPaneShell({ workspaceId: 'ws' }, { shell: WSL, wslDistro: 'Gone' }, PWSH);
    expect(out).toEqual({ workspaceId: 'ws', shell: PWSH });
    expect(pushToast.mock.calls[0][0].message).toBe('workspaceProfile.distroStaleToast:');
  });

  it('when main cannot list shells, the unchecked choice is not spawned: the default shell is, with no notice', async () => {
    list.mockRejectedValue(new Error('ipc down'));
    expect((await withPaneShell({}, { shell: GIT_BASH }, WINPS)).shell).toBe(WINPS);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('shares one catalog read for a burst of creates, and does not keep a failed read', async () => {
    await Promise.all([readShellCatalog(false), readShellCatalog(false), readShellCatalog(false)]);
    expect(list).toHaveBeenCalledTimes(1);
    resetShellCatalogCacheForTest();
    list.mockRejectedValueOnce(new Error('ipc down'));
    expect(await readShellCatalog(false)).toBeNull();
    await Promise.resolve();
    expect(await readShellCatalog(false)).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('a read with distributions answers one without them, and a saved profile forgets the cache', async () => {
    await readShellCatalog(true);
    await readShellCatalog(false);
    expect(list).toHaveBeenCalledTimes(1);
    forgetShellCatalog();
    await readShellCatalog(false);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('withPaneShellFrom without a catalog for a workspace shell takes the default shell', () => {
    const out = withPaneShellFrom({ workspaceId: 'ws' }, { shell: PWSH }, WINPS, null);
    expect(out.shell).toBe(WINPS);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('withPaneShellThen creates in the same tick when the workspace names no shell', () => {
    const create = vi.fn(() => Promise.resolve('ok'));
    void withPaneShellThen({ workspaceId: 'ws' }, undefined, WINPS, create);
    expect(create).toHaveBeenCalledWith({ workspaceId: 'ws', shell: WINPS });
    expect(list).not.toHaveBeenCalled();
  });

  it('withPaneShellThen waits for the catalog only for a workspace shell', async () => {
    const create = vi.fn((o: { shell?: string }) => Promise.resolve(o.shell));
    const pending = withPaneShellThen({ workspaceId: 'ws' }, { shell: GIT_BASH }, WINPS, create);
    expect(create).not.toHaveBeenCalled();
    await expect(pending).resolves.toBe(WINPS);
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it('withPaneShellFrom resolves against a catalog read earlier', () => {
    const out = withPaneShellFrom({ workspaceId: 'ws' }, { shell: GIT_BASH }, WINPS, catalog);
    expect(out.shell).toBe(WINPS);
    expect(pushToast).toHaveBeenCalledTimes(1);
  });
});
