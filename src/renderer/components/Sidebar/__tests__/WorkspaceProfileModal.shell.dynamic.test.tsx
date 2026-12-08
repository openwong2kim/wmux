// @vitest-environment jsdom
//
// The workspace profile's Shell field: the global default, every detected
// shell and, for WSL, one entry per distribution; a saved choice that is no
// longer detected stays selectable, marked not found; Save stores the choice
// in the same profile as the startup command.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import type { Workspace, WorkspaceProfile } from '../../../../shared/types';
import WorkspaceProfileModal from '../WorkspaceProfileModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WSL = 'C:\\Windows\\System32\\wsl.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

let container: HTMLDivElement;
let root: Root;
const setWorkspaceProfile = vi.fn();
const onClose = vi.fn();
let savedSetter: ReturnType<typeof useStore.getState>['setWorkspaceProfile'];

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

function workspace(profile?: WorkspaceProfile): Workspace {
  return { id: 'ws-1', name: 'Repo', profile } as unknown as Workspace;
}

async function open(profile?: WorkspaceProfile): Promise<HTMLSelectElement> {
  await act(async () => {
    root.render(createElement(WorkspaceProfileModal, { workspace: workspace(profile), onClose }));
  });
  await flush();
  const select = document.querySelector<HTMLSelectElement>('[data-workspace-shell]');
  expect(select).not.toBeNull();
  return select!;
}

function optionLabels(select: HTMLSelectElement): string[] {
  return [...select.options].map((o) => o.textContent ?? '');
}

function save(): void {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save');
  act(() => { button!.click(); });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  setWorkspaceProfile.mockReset();
  onClose.mockReset();
  savedSetter = useStore.getState().setWorkspaceProfile;
  useStore.setState({ setWorkspaceProfile } as never);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    shell: {
      list: vi.fn().mockResolvedValue([
        { name: 'PowerShell 7', path: PWSH },
        { name: 'WSL', path: WSL },
      ]),
      wslDistros: vi.fn().mockResolvedValue(['Test-Distro']),
    },
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useStore.setState({ setWorkspaceProfile: savedSetter } as never);
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('WorkspaceProfileModal — Shell', () => {
  it('offers the global default, each detected shell and each WSL distribution', async () => {
    const select = await open();
    expect(optionLabels(select)).toEqual(['Global default', 'PowerShell 7', 'WSL', 'WSL (Test-Distro)']);
    expect(select.value).toBe('');
  });

  it('saves a WSL distribution choice as wsl.exe + wslDistro in the profile', async () => {
    const select = await open();
    const option = [...select.options].find((o) => o.textContent === 'WSL (Test-Distro)')!;
    act(() => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    save();
    expect(setWorkspaceProfile).toHaveBeenCalledWith('ws-1', expect.objectContaining({ shell: WSL, wslDistro: 'Test-Distro' }));
  });

  it('marks a saved shell that is no longer detected as not found and keeps it on Save', async () => {
    const select = await open({ shell: GIT_BASH });
    expect(optionLabels(select)).toContain('Bash (not found)');
    expect(JSON.parse(select.value)).toEqual([GIT_BASH, '']);
    save();
    expect(setWorkspaceProfile).toHaveBeenCalledWith('ws-1', expect.objectContaining({ shell: GIT_BASH }));
  });

  it('a saved distribution no longer listed is marked not found', async () => {
    const select = await open({ shell: WSL, wslDistro: 'Gone' });
    expect(optionLabels(select)).toContain('WSL (Gone) (not found)');
  });

  it('an empty distro list leaves a saved distribution selected, not judged', async () => {
    const api = (window as unknown as { electronAPI: { shell: { wslDistros: ReturnType<typeof vi.fn> } } }).electronAPI;
    api.shell.wslDistros.mockResolvedValue([]);
    const select = await open({ shell: WSL, wslDistro: 'Test-Distro' });
    expect(optionLabels(select)).toContain('WSL (Test-Distro)');
    expect(optionLabels(select).some((l) => l.includes('not found'))).toBe(false);
    expect(JSON.parse(select.value)).toEqual([WSL, 'Test-Distro']);
  });

  it('a saved path spelled differently from the detected one selects the detected entry', async () => {
    const select = await open({ shell: PWSH.toLowerCase() });
    expect(JSON.parse(select.value)).toEqual([PWSH, '']);
    expect(optionLabels(select).some((l) => l.includes('not found'))).toBe(false);
  });

  it('an empty shell list leaves a saved shell shown as it is, not judged', async () => {
    const api = (window as unknown as { electronAPI: { shell: { list: ReturnType<typeof vi.fn> } } }).electronAPI;
    api.shell.list.mockResolvedValue([]);
    const select = await open({ shell: PWSH });
    expect(optionLabels(select)).toEqual(['Global default', 'PowerShell 7']);
    expect(JSON.parse(select.value)).toEqual([PWSH, '']);
  });

  it('choosing the global default saves no shell', async () => {
    const select = await open({ shell: PWSH });
    expect(JSON.parse(select.value)).toEqual([PWSH, '']);
    act(() => {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    save();
    const saved = setWorkspaceProfile.mock.calls[0][1] as WorkspaceProfile;
    expect(saved.shell).toBeUndefined();
    expect(saved.wslDistro).toBeUndefined();
  });
});
