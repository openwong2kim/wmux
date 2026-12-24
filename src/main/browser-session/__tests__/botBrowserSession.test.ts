import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sessions, all, fromPartition } = vi.hoisted(() => {
  const made = new Map<string, unknown>();
  return { sessions: made, all: [] as unknown[], fromPartition: vi.fn((p: string) => made.get(p)) };
});
vi.mock('electron', () => ({
  app: { on: vi.fn(), isReady: () => false, getPath: () => '/nonexistent-wmux-test' },
  session: { fromPartition },
  webContents: { getAllWebContents: () => all },
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearBotBrowserData, clearDeletedBotBrowsers, guardBotBrowserPartition, runsInPartition, setBotBrowserClearer } from '../botBrowserSession';

const PARTITION = 'persist:wmux-bot-0000beef';
let order: string[];
let ses: ReturnType<typeof fake>;
function fake() {
  return {
    on: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    clearStorageData: vi.fn(async () => { order.push('storage'); }),
    clearCache: vi.fn(async () => { order.push('cache'); }),
    clearAuthCache: vi.fn(async () => { order.push('auth'); }),
  };
}

beforeEach(() => {
  order = [];
  ses = fake();
  sessions.clear();
  sessions.set(PARTITION, ses);
  sessions.set('persist:wmux-default', fake());
  all.length = 0;
});

describe('a bot\'s browser session', () => {
  it('refuses downloads, the clipboard, location, notifications and media, and is set up once', () => {
    guardBotBrowserPartition(PARTITION);
    guardBotBrowserPartition(PARTITION);
    guardBotBrowserPartition('persist:wmux-default');
    guardBotBrowserPartition(undefined);
    expect(ses.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect((sessions.get('persist:wmux-default') as typeof ses).setPermissionRequestHandler).not.toHaveBeenCalled();
    const request = ses.setPermissionRequestHandler.mock.calls[0][0] as (wc: null, p: string, cb: (ok: boolean) => void) => void;
    const check = ses.setPermissionCheckHandler.mock.calls[0][0] as (wc: null, p: string) => boolean;
    for (const p of ['clipboard-read', 'clipboard-sanitized-write', 'deprecated-sync-clipboard-read', 'geolocation', 'geolocation-approximate', 'notifications', 'media', 'display-capture', 'openExternal', 'fullscreen', 'pointerLock', 'keyboardLock']) {
      const answer = vi.fn();
      request(null, p, answer);
      expect(answer, p).toHaveBeenCalledWith(false);
      expect(check(null, p), p).toBe(false);
    }
    expect(check(null, 'sensors')).toBe(true);
    const [event, onDownload] = ses.on.mock.calls[0] as [string, (e: { preventDefault: () => void }) => void];
    const preventDefault = vi.fn();
    onDownload({ preventDefault });
    expect([event, preventDefault.mock.calls.length]).toEqual(['will-download', 1]);
  });

  it('knows a tab by the session its page runs in', () => {
    const wc = { session: ses, isDestroyed: () => false } as never;
    expect(runsInPartition(wc, PARTITION)).toBe(true);
    expect(runsInPartition(wc, 'persist:wmux-default')).toBe(false);
    expect(runsInPartition(null, PARTITION)).toBe(false);
  });

  it('closes the tabs before it clears storage, caches and saved sign-ins', async () => {
    const page = { session: ses, isDestroyed: () => false, close: vi.fn() };
    all.push(page, { session: sessions.get('persist:wmux-default'), isDestroyed: () => false, close: vi.fn() });
    await clearBotBrowserData('bot-0000beef', async (p) => {
      expect([p, order]).toEqual([PARTITION, []]);
      order.push('tabs');
      all.splice(0, 1);
    });
    expect(order[0]).toBe('tabs');
    expect(order.slice(1).sort()).toEqual(['auth', 'cache', 'storage']);
    expect(page.close).not.toHaveBeenCalled();
    expect((sessions.get('persist:wmux-default') as typeof ses).clearStorageData).not.toHaveBeenCalled();
  });

  it('closes a page the window did not, and still clears', async () => {
    const page = { session: ses, isDestroyed: () => false, close: vi.fn(() => { order.push('page'); setTimeout(() => { order.push('gone'); all.length = 0; }, 200); }) };
    all.push(page);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      const done = clearBotBrowserData('bot-0000beef', async () => { throw new Error('no window'); });
      await vi.advanceTimersByTimeAsync(4000);
      await done;
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
    // The clear waits for the closed page to be gone.
    expect(order.slice(0, 2)).toEqual(['page', 'gone']);
    expect(order).toHaveLength(5);
  });

  it('makes no profile to clear for a bot that never browsed, and still closes a tab left of it', async () => {
    const closeTabs = vi.fn(async () => undefined);
    fromPartition.mockClear();
    await clearBotBrowserData('bot-00000099', closeTabs);
    expect(closeTabs).toHaveBeenCalledWith('persist:wmux-bot-00000099');
    expect(fromPartition).not.toHaveBeenCalled();
  });

  it('a restored tab of a deleted bot never opens its profile again, and closes', () => {
    const cleared: string[] = [];
    setBotBrowserClearer(async (id) => { cleared.push(id); }, (id) => id === 'bot-00000077');
    try {
      fromPartition.mockClear();
      expect(guardBotBrowserPartition('persist:wmux-bot-00000077')).toBe(false);
      expect(fromPartition).not.toHaveBeenCalled();
      expect(cleared).toEqual(['bot-00000077']);
      expect([PARTITION, 'persist:wmux-default', undefined].map(guardBotBrowserPartition)).toEqual([true, true, true]);
    } finally {
      setBotBrowserClearer(null);
    }
  });

  it('the window asks before it makes a page, and makes none when refused', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'window', 'createWindow.ts'), 'utf8');
    const handler = src.slice(src.indexOf("'will-attach-webview'"), src.indexOf("'will-navigate'"));
    expect(handler).toMatch(/const rules = guestPreferences\(params\.partition\);\s*if \(!rules \|\| botOfBrowserPartition\(params\.partition \?\? ''\)\) \{\s*event\.preventDefault\(\);\s*return;/);
  });

  it('at start, removes what bots recorded as deleted left, and no other bot\'s', async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-botbrowser-'));
    const folder = (id: string) => path.join(userData, 'Partitions', `wmux-${id}`);
    const cleared: string[] = [];
    setBotBrowserClearer(async (id) => { cleared.push(id); });
    try {
      // 0000beef's session is open in this run; it is cleared, not pulled out from under it.
      guardBotBrowserPartition(PARTITION);
      for (const id of ['bot-0000beef', 'bot-0000dead', 'bot-0000cafe']) fs.mkdirSync(folder(id), { recursive: true });
      await clearDeletedBotBrowsers(userData, [{ id: 'bot-0000beef' }, { id: 'bot-0000dead' }, { id: 'bot-00000001' }]);
      expect(cleared).toEqual(['bot-0000beef']);
      expect(['bot-0000beef', 'bot-0000dead', 'bot-0000cafe'].map((id) => fs.existsSync(folder(id)))).toEqual([true, false, true]);
    } finally {
      setBotBrowserClearer(null);
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
