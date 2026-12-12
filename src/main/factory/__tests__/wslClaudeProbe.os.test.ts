// Whether Claude Code is installed in WSL, for the Bots not-installed copy.

import { describe, expect, it, vi } from 'vitest';
import { wslClaudeDistro, type WslClaudeProbeDeps } from '../wslClaudeProbe';

const deps = (over: Partial<WslClaudeProbeDeps> = {}): WslClaudeProbeDeps => ({
  platform: 'win32',
  chosenDistro: () => null,
  findClaude: async (distro) => distro ?? 'Ubuntu',
  ...over,
});

describe('wslClaudeDistro', () => {
  it('off Windows: never asks WSL', async () => {
    const findClaude = vi.fn(async () => 'Ubuntu');
    expect(await wslClaudeDistro(deps({ platform: 'darwin', findClaude }))).toBeNull();
    expect(findClaude).not.toHaveBeenCalled();
  });

  it('asks the distro chosen in Settings by name', async () => {
    const findClaude = vi.fn(async (d: string | null) => d);
    expect(await wslClaudeDistro(deps({ chosenDistro: () => 'Debian', findClaude }))).toBe('Debian');
    expect(findClaude).toHaveBeenLastCalledWith('Debian');
  });

  it('with no choice, asks the system default (no -d) and names the distro that answered', async () => {
    // Debian sorts first in `wsl --list`, but Ubuntu is the system default.
    const findClaude = vi.fn(async (d: string | null) => (d === null ? 'Ubuntu' : d));
    expect(await wslClaudeDistro(deps({ findClaude }))).toBe('Ubuntu');
    expect(findClaude).toHaveBeenLastCalledWith(null);
  });

  it('null when claude is not found there, or WSL fails', async () => {
    expect(await wslClaudeDistro(deps({ findClaude: async () => null }))).toBeNull();
    expect(await wslClaudeDistro(deps({ findClaude: async () => { throw new Error('timeout'); } }))).toBeNull();
  });

  it('never passes an invalid distro name to wsl.exe, nor reports one', async () => {
    const findClaude = vi.fn(async () => 'Ubuntu');
    expect(await wslClaudeDistro(deps({ chosenDistro: () => '-d evil', findClaude }))).toBeNull();
    expect(findClaude).not.toHaveBeenCalled();
    expect(await wslClaudeDistro(deps({ findClaude: async () => 'a b/../c' }))).toBeNull();
  });
});
