// Whether Claude Code is installed in WSL, for the Bots not-installed copy.

import { describe, expect, it, vi } from 'vitest';
import { cachedProbe, wslClaudeDistro, wslFindClaudeArgs, type WslClaudeProbeDeps } from '../wslClaudeProbe';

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

describe('cachedProbe', () => {
  it('reuses one answer within the TTL, and asks again after it or for another distro', async () => {
    let t = 0;
    const probe = vi.fn(async (d: string | null) => d ?? 'Ubuntu');
    const cached = cachedProbe(probe, () => t, 60_000);
    expect(await cached(null)).toBe('Ubuntu');
    t = 59_000;
    expect(await cached(null)).toBe('Ubuntu');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await cached('Debian')).toBe('Debian');
    expect(probe).toHaveBeenCalledTimes(2);
    t = 200_000;
    await cached('Debian');
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it('callers while one probe runs share it', async () => {
    let release!: (v: string | null) => void;
    const probe = vi.fn(() => new Promise<string | null>((r) => { release = r; }));
    const cached = cachedProbe(probe, () => 0);
    const a = cached(null);
    const b = cached(null);
    release('Ubuntu');
    expect(await Promise.all([a, b])).toEqual(['Ubuntu', 'Ubuntu']);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('wslFindClaudeArgs', () => {
  it('runs sh directly (--exec), with -d only for a chosen distro', () => {
    expect(wslFindClaudeArgs('Debian').slice(0, 4)).toEqual(['-d', 'Debian', '--exec', 'sh']);
    expect(wslFindClaudeArgs(null).slice(0, 3)).toEqual(['--exec', 'sh', '-lc']);
    expect(wslFindClaudeArgs(null)[3]).toContain('command -v claude');
  });
});
