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

/** The launcher's restored-tab pass, run against `transport`, with the launch's start ceiling `startBy` when given. */
function closeRestoredTabs(transport: ChromeTransport, startBy?: number): Promise<string | null> {
  const launcher = new ChromeLauncher('/tmp/restored-tabs-profile');
  const inner = launcher as unknown as { bound: unknown; closeRestoredTabs: (startBy?: number) => Promise<string | null> };
  inner.bound = { transport, ready: true };
  return inner.closeRestoredTabs(startBy);
}

/** A page list that answers each request after `delays[i]` ms (the last delay repeats), or not at all for Infinity, honouring the abort. */
function slowList(delays: number[], answers: Target[][]) {
  let n = 0;
  return vi.fn((signal?: AbortSignal) => {
    const i = n++;
    const delay = delays[Math.min(i, delays.length - 1)];
    const answer = answers[Math.min(i, answers.length - 1)];
    return new Promise<Target[]>((resolve, reject) => {
      const timer = Number.isFinite(delay) ? setTimeout(() => resolve(answer), delay) : null;
      signal?.addEventListener('abort', () => {
        if (timer) clearTimeout(timer);
        reject(new Error('ChromeLauncher: Target.getTargets aborted'));
      }, { once: true });
    });
  });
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

describe('closeRestoredTabs: a cold start', () => {
  // AbortSignal.timeout runs on real timers; these bounds run on the fake clock.
  beforeEach(() => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const startup: Target[] = [{ id: 'S', type: 'page', url: 'chrome://newtab/' }];

  // A cold Chrome lists no page yet, then answers the next list only once its
  // first window is up, past the 2 s settle window but inside the start ceiling.
  it('waits for a slow first answer up to the start ceiling', async () => {
    const listTargets = slowList([0, 5_000, 0], [[], startup]);
    const result = closeRestoredTabs(fakeTransport({ listTargets }), Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBeNull();
    expect(listTargets.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('closes a restored page that a slow first answer lists', async () => {
    const pages: Target[] = [...startup, { id: 'R', type: 'page', url: 'https://mail.example.com/inbox' }];
    let closed = false;
    const first = slowList([4_000, 0], [pages]);
    const listTargets = vi.fn((signal?: AbortSignal) => (closed ? Promise.resolve(startup) : first(signal)));
    const closeTarget = vi.fn(async () => { closed = true; });
    const result = closeRestoredTabs(fakeTransport({ listTargets, closeTarget }), Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toBeNull();
    expect(closeTarget.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['R']);
  });

  it('still refuses when the list never answers by the start ceiling', async () => {
    const listTargets = slowList([Infinity], [startup]);
    const result = closeRestoredTabs(fakeTransport({ listTargets }), Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(listTargets).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await result).toBe('the page list went unanswered (ChromeLauncher: Target.getTargets aborted)');
  });

  it('keeps the 2 s bound once the list has shown a page', async () => {
    const listTargets = slowList([0, Infinity], [startup]);
    const result = closeRestoredTabs(fakeTransport({ listTargets }), Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toBe('the page list went unanswered (ChromeLauncher: Target.getTargets aborted)');
  });

  it('without a start ceiling, a first answer slower than 2 s is still refused', async () => {
    const listTargets = slowList([5_000], [startup]);
    const result = closeRestoredTabs(fakeTransport({ listTargets }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe('the page list went unanswered (ChromeLauncher: Target.getTargets aborted)');
  });
});

describe('pagesForLog', () => {
  it('shows a web page by its origin and any other page whole, cut short', () => {
    const long = `chrome://${'x'.repeat(100)}`;
    expect(pagesForLog([{ url: 'http://a.test:8080/p?q=1' }, { url: 'chrome://newtab/' }, { url: long }]))
      .toBe(`[http://a.test:8080, chrome://newtab/, ${long.slice(0, 80)}…]`);
  });
});
