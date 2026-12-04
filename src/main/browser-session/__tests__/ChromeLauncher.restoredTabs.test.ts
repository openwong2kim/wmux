import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A protected start is refused at `restored-tabs` when a tab Chrome brought
// back cannot be closed. The refusal names which step failed and the pages it
// saw, so a failed start says why. A fake transport stands in for Chrome.

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0' }, autoUpdater: {}, ipcMain: {}, net: {}, shell: {} }));

import { ChromeLauncher, pagesForLog } from '../ChromeLauncher';
import type { ChromeTransport } from '../ChromeTransport';

type Target = { id: string; type: string; url: string };

function fakeTransport(over: Partial<ChromeTransport>): ChromeTransport {
  return {
    kind: 'port',
    port: 9222,
    listTargets: async () => [],
    createTarget: async () => ({ id: 'NEW' }),
    closeTarget: async () => undefined,
    ...over,
  } as ChromeTransport;
}

/** The launcher's restored-tab pass, run against `transport`. */
function closeRestoredTabs(transport: ChromeTransport): Promise<string | null> {
  const launcher = new ChromeLauncher('/tmp/restored-tabs-profile');
  const inner = launcher as unknown as { bound: unknown; closeRestoredTabs: () => Promise<string | null> };
  inner.bound = { transport, ready: true };
  return inner.closeRestoredTabs();
}

/** Runs the pass to its end, its 2 s bounds included. */
async function settled(transport: ChromeTransport): Promise<string | null> {
  const result = closeRestoredTabs(transport);
  await vi.advanceTimersByTimeAsync(10_000);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('closeRestoredTabs: the step that failed', () => {
  it('nothing restored: no refusal', async () => {
    const transport = fakeTransport({ listTargets: async () => [{ id: 'S', type: 'page', url: 'about:blank' }] });
    expect(await settled(transport)).toBeNull();
  });

  it('the page list went unanswered', async () => {
    const transport = fakeTransport({ listTargets: async () => { throw new Error('socket hang up'); } });
    expect(await settled(transport)).toBe('the page list went unanswered (socket hang up)');
  });

  it('no startup tab could be kept open: names the pages', async () => {
    const pages: Target[] = [{ id: 'R', type: 'page', url: 'https://mail.example.com/inbox?token=secret' }];
    const transport = fakeTransport({
      listTargets: async () => pages,
      createTarget: async () => { throw new Error('refused'); },
    });
    expect(await settled(transport)).toBe('no startup tab could be kept open; pages [https://mail.example.com]');
  });

  it('a closed tab was still listed: names the pages', async () => {
    const pages: Target[] = [
      { id: 'S', type: 'page', url: 'about:blank' },
      { id: 'R', type: 'page', url: '' },
    ];
    const closeTarget = vi.fn(async (_id: string) => undefined);
    // The close is asked for, but the tab never leaves the list.
    const transport = fakeTransport({ listTargets: async () => pages, closeTarget });
    expect(await settled(transport)).toBe('a closed tab was still listed after 2000 ms; pages [about:blank, (no url yet)]');
    expect(closeTarget.mock.calls.map(([id]) => id)).toEqual(['R']);
  });

  it('the list stops answering after the close: not reported as a listed tab', async () => {
    const pages: Target[] = [
      { id: 'S', type: 'page', url: 'about:blank' },
      { id: 'R', type: 'page', url: 'chrome://welcome/' },
    ];
    let closed = false;
    const transport = fakeTransport({
      listTargets: async () => { if (closed) throw new Error('no answer'); return pages; },
      closeTarget: async () => { closed = true; },
    });
    expect(await settled(transport)).toBe('the page list went unanswered while confirming the closed tabs were gone; pages [about:blank, chrome://welcome/]');
  });
});

describe('pagesForLog', () => {
  it('shows a web page by its origin and any other page whole, cut short', () => {
    const long = `chrome://${'x'.repeat(100)}`;
    expect(pagesForLog([{ url: 'http://a.test:8080/p?q=1' }, { url: 'chrome://newtab/' }, { url: long }]))
      .toBe(`[http://a.test:8080, chrome://newtab/, ${long.slice(0, 80)}…]`);
  });
});
