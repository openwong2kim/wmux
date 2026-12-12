// The Bots page's WSL lines: the readiness answer carries the WSL distro
// only for "not installed", and workers are said to run in WSL only when
// the default shell on Windows is WSL.

import { describe, expect, it } from 'vitest';
import { readReadiness } from '../botsEngine';
import { wslWorkersDistro } from '../BotsPage';

describe('readReadiness: wslClaudeDistro', () => {
  it('kept for not installed, with a valid distro name', () => {
    expect(readReadiness({ ready: false, reason: 'claude-not-installed', wslClaudeDistro: 'Ubuntu-24.04' }))
      .toEqual({ ready: false, reason: 'claude-not-installed', wslClaudeDistro: 'Ubuntu-24.04' });
  });
  it('dropped for any other reason, or an invalid name', () => {
    expect(readReadiness({ ready: false, reason: 'claude-not-logged-in', wslClaudeDistro: 'Ubuntu' })).not.toHaveProperty('wslClaudeDistro');
    expect(readReadiness({ ready: false, reason: 'claude-not-installed', wslClaudeDistro: '../x y' })).not.toHaveProperty('wslClaudeDistro');
    expect(readReadiness({ ready: false, reason: 'claude-not-installed', wslClaudeDistro: 7 })).not.toHaveProperty('wslClaudeDistro');
  });
});

describe('wslWorkersDistro', () => {
  it('Windows with a WSL default shell: the chosen distro while installed, else "" (the system default)', () => {
    expect(wslWorkersDistro('win32', 'C:\\Windows\\System32\\wsl.exe', 'Ubuntu', ['Debian', 'Ubuntu'])).toBe('Ubuntu');
    expect(wslWorkersDistro('win32', 'wsl.exe', undefined, ['Ubuntu'])).toBe('');
  });
  it('a chosen distro that is no longer installed, or not known yet, is not named', () => {
    expect(wslWorkersDistro('win32', 'wsl.exe', 'Gone', ['Ubuntu'])).toBe('');
    expect(wslWorkersDistro('win32', 'wsl.exe', 'Ubuntu', null)).toBe('');
  });
  it('null for a native shell or off Windows', () => {
    expect(wslWorkersDistro('win32', 'powershell', 'Ubuntu', ['Ubuntu'])).toBeNull();
    expect(wslWorkersDistro('darwin', 'wsl.exe', 'Ubuntu', ['Ubuntu'])).toBeNull();
    expect(wslWorkersDistro(undefined, 'wsl.exe', 'Ubuntu', ['Ubuntu'])).toBeNull();
  });
});
