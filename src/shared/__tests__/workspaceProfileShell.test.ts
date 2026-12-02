import { describe, expect, it } from 'vitest';
import { normalizeProfileWslDistro, normalizeShell, normalizeWorkspaceProfile } from '../workspaceProfile';
import { WORKSPACE_PROFILE_SHELL_MAX } from '../types';

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WSL = 'C:\\Windows\\System32\\wsl.exe';

describe('normalizeShell', () => {
  it('keeps a trimmed shell path', () => {
    expect(normalizeShell(`  ${PWSH} `)).toBe(PWSH);
    expect(normalizeShell('/bin/zsh')).toBe('/bin/zsh');
  });

  it('drops empty, non-string, over-long or control-character input', () => {
    expect(normalizeShell('')).toBeUndefined();
    expect(normalizeShell('   ')).toBeUndefined();
    expect(normalizeShell(7)).toBeUndefined();
    expect(normalizeShell('x'.repeat(WORKSPACE_PROFILE_SHELL_MAX + 1))).toBeUndefined();
    expect(normalizeShell(`${PWSH}${String.fromCharCode(0)}`)).toBeUndefined();
    expect(normalizeShell(`bash${String.fromCharCode(10)}rm`)).toBeUndefined();
  });
});

describe('normalizeProfileWslDistro', () => {
  it('keeps a valid distribution only beside a WSL shell', () => {
    expect(normalizeProfileWslDistro(WSL, 'Ubuntu-24.04')).toBe('Ubuntu-24.04');
    expect(normalizeProfileWslDistro(PWSH, 'Ubuntu-24.04')).toBeUndefined();
    expect(normalizeProfileWslDistro(undefined, 'Ubuntu-24.04')).toBeUndefined();
  });

  it('drops a name that could carry a flag or a path', () => {
    expect(normalizeProfileWslDistro(WSL, '-d')).toBeUndefined();
    expect(normalizeProfileWslDistro(WSL, 'a/b')).toBeUndefined();
    expect(normalizeProfileWslDistro(WSL, 42)).toBeUndefined();
  });
});

describe('normalizeWorkspaceProfile with a shell', () => {
  it('a shell alone is a profile', () => {
    expect(normalizeWorkspaceProfile({ shell: PWSH })).toEqual({ shell: PWSH });
  });

  it('keeps a WSL shell with its distribution', () => {
    expect(normalizeWorkspaceProfile({ shell: WSL, wslDistro: 'Test' })).toEqual({ shell: WSL, wslDistro: 'Test' });
  });

  it('a distribution without a WSL shell is dropped, and alone is no profile', () => {
    expect(normalizeWorkspaceProfile({ shell: PWSH, wslDistro: 'Test' })).toEqual({ shell: PWSH });
    expect(normalizeWorkspaceProfile({ wslDistro: 'Test' })).toBeUndefined();
  });

  it('an empty shell (the global default) clears it but keeps the rest', () => {
    expect(normalizeWorkspaceProfile({ shell: '', wslDistro: 'Test', defaultPaneCommand: 'go' })).toEqual({ defaultPaneCommand: 'go' });
  });

  it('survives the editor boundary next to the other fields', () => {
    expect(normalizeWorkspaceProfile(
      { env: { A: '1' }, startupCwd: 'C:\\p', shell: WSL, wslDistro: 'Test' },
      { dropSecretKeys: true },
    )).toEqual({ env: { A: '1' }, startupCwd: 'C:\\p', shell: WSL, wslDistro: 'Test' });
  });
});
