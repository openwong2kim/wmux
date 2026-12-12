// Whether Claude Code is installed in WSL, for the Bots not-installed copy.

import { describe, expect, it, vi } from 'vitest';
import { wslClaudeDistro, type WslClaudeProbeDeps } from '../wslClaudeProbe';

const deps = (over: Partial<WslClaudeProbeDeps> = {}): WslClaudeProbeDeps => ({
  platform: 'win32',
  chosenDistro: () => null,
  listDistros: async () => ['Ubuntu', 'Debian'],
  findsClaude: async () => true,
  ...over,
});

describe('wslClaudeDistro', () => {
  it('off Windows: never asks WSL', async () => {
    const findsClaude = vi.fn(async () => true);
    expect(await wslClaudeDistro(deps({ platform: 'darwin', findsClaude }))).toBeNull();
    expect(findsClaude).not.toHaveBeenCalled();
  });

  it('asks the distro chosen in Settings, else the system default (listed first)', async () => {
    const findsClaude = vi.fn(async () => true);
    expect(await wslClaudeDistro(deps({ chosenDistro: () => 'Debian', findsClaude }))).toBe('Debian');
    expect(findsClaude).toHaveBeenLastCalledWith('Debian');
    expect(await wslClaudeDistro(deps({ findsClaude }))).toBe('Ubuntu');
    expect(findsClaude).toHaveBeenLastCalledWith('Ubuntu');
  });

  it('null when claude is not found there, no distro is installed, or WSL fails', async () => {
    expect(await wslClaudeDistro(deps({ findsClaude: async () => false }))).toBeNull();
    expect(await wslClaudeDistro(deps({ listDistros: async () => [] }))).toBeNull();
    expect(await wslClaudeDistro(deps({ listDistros: async () => { throw new Error('no wsl.exe'); } }))).toBeNull();
    expect(await wslClaudeDistro(deps({ findsClaude: async () => { throw new Error('timeout'); } }))).toBeNull();
  });

  it('never passes an invalid distro name to wsl.exe', async () => {
    const findsClaude = vi.fn(async () => true);
    expect(await wslClaudeDistro(deps({ chosenDistro: () => '-d evil', findsClaude }))).toBeNull();
    expect(findsClaude).not.toHaveBeenCalled();
  });
});
