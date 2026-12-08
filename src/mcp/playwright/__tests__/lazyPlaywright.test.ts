import { describe, expect, it, vi } from 'vitest';

// B0 regression: the seam must NOT initialize playwright-core at import time
// — the whole point of the lazy chunk is that the idle MCP child never pays
// for the library. In the vitest layout there is no playwright-chunk.js next
// to the transpiled module, so loadPlaywright() exercises the node_modules
// fallback path.
describe('lazyPlaywright', () => {
  it('loads playwright-core on first call, not at import', async () => {
    vi.resetModules();
    const seam = await import('../lazyPlaywright');
    expect(seam.__isPlaywrightLoaded()).toBe(false);

    const pw = seam.loadPlaywright();
    expect(seam.__isPlaywrightLoaded()).toBe(true);
    expect(typeof pw.chromium.connectOverCDP).toBe('function');
    expect(pw.devices).toBeTruthy();

    // Second call returns the cached module.
    expect(seam.loadPlaywright()).toBe(pw);
  });

  it('refuses a Node older than playwright-core accepts, instead of loading it', async () => {
    const { playwrightNodeRefusal } = await import('../lazyPlaywright');
    expect(playwrightNodeRefusal('18.20.4')).toBe('The browser tools need Node.js 20 or later; this MCP server runs on Node.js 18.20.4.');
    expect(playwrightNodeRefusal('20.0.0')).toBeNull();
    expect(playwrightNodeRefusal('24.11.1')).toBeNull();
  });

  it('throws the refusal from loadPlaywright on an older Node and loads nothing', async () => {
    vi.resetModules();
    const seam = await import('../lazyPlaywright');
    const real = process.versions.node;
    Object.defineProperty(process.versions, 'node', { value: '18.20.4', configurable: true });
    try {
      expect(() => seam.loadPlaywright()).toThrow('need Node.js 20 or later');
      expect(seam.__isPlaywrightLoaded()).toBe(false);
    } finally {
      Object.defineProperty(process.versions, 'node', { value: real, configurable: true });
    }
  });
});
