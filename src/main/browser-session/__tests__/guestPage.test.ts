// What every page of the in-app browser is held to, however it was made.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const windows = vi.hoisted(() => new Map<unknown, unknown>());
vi.mock('electron', () => ({
  app: { getPath: () => '' },
  BrowserWindow: { fromWebContents: (host: unknown) => windows.get(host) ?? null },
  session: { fromPartition: () => ({ on: () => undefined, setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined }) },
  webContents: {},
}));
vi.mock('../../spellcheckSetting', () => ({ spellcheckEnabled: () => true }));

const ours = vi.hoisted(() => ({ key: false }));
vi.mock('../pageTyping', () => ({ isPageKey: () => ours.key }));

import type { WebContents } from 'electron';
import { setBotBrowserClearer } from '../botBrowserSession';
import { applyGuestRules, guestPreferences, hostWindowOf } from '../guestPage';

afterEach(() => setBotBrowserClearer(null));

describe('guestPreferences', () => {
  it('isolates and sandboxes every page, and names no preload', () => {
    for (const partition of ['persist:wmux-default', 'persist:wmux-bot-0000beef', undefined]) {
      expect(guestPreferences(partition), String(partition)).toEqual({
        nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: true,
      });
    }
  });

  it('keeps the dialogs of a previewed page away, and makes no page for a deleted bot', () => {
    expect(guestPreferences('preview-html-offline')).toMatchObject({ disableDialogs: true, sandbox: true });
    setBotBrowserClearer(async () => undefined, (id) => id === 'bot-00000077');
    expect(guestPreferences('persist:wmux-bot-00000077')).toBeNull();
  });

  it('is what an attached <webview> gets: over its own preferences, with any preload taken out', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'window', 'createWindow.ts'), 'utf8');
    const handler = src.slice(src.indexOf("'will-attach-webview'"), src.indexOf("'will-navigate'"));
    expect(handler).toContain('delete webPreferences.preload;');
    expect(handler).toContain('Object.assign(webPreferences, rules);');
  });
});

describe('applyGuestRules', () => {
  function page() {
    let open: (details: { url: string }) => { action: string } = () => ({ action: 'allow' });
    let key: (event: { preventDefault: () => void }, input: Record<string, unknown>) => void = () => undefined;
    const contents = {
      loadURL: vi.fn(async () => undefined),
      setWindowOpenHandler: (fn: typeof open) => { open = fn; },
      on: (_name: string, fn: typeof key) => { key = fn; },
      getZoomFactor: () => 1,
      setZoomFactor: vi.fn(),
    };
    applyGuestRules(contents as unknown as WebContents);
    return { contents, open: (url: string) => open({ url }), press: (input: Record<string, unknown>) => { const preventDefault = vi.fn(); key({ preventDefault }, input); return preventDefault.mock.calls.length; } };
  }

  it('opens no window: a web link goes on in the same page, anything else nowhere', () => {
    const p = page();
    expect([p.open('https://example.com/'), p.open('file:///etc/hosts'), p.open('javascript:1')]).toEqual([{ action: 'deny' }, { action: 'deny' }, { action: 'deny' }]);
    expect(p.contents.loadURL.mock.calls).toEqual([['https://example.com/']]);
  });

  it('zooms on the zoom keys and leaves every other key to the page', () => {
    const p = page();
    const mod = process.platform === 'darwin' ? { meta: true, control: false } : { meta: false, control: true };
    const input = (key: string, code: string) => ({ type: 'keyDown', key, code, alt: false, shift: false, ...mod });
    expect(p.press(input('a', 'KeyA'))).toBe(0);
    expect(p.contents.setZoomFactor).not.toHaveBeenCalled();
    expect(p.press(input('=', 'Equal'))).toBe(1);
    expect(p.contents.setZoomFactor.mock.calls[0][0]).toBeGreaterThan(1);
    // One wmux gives the page itself is the page's.
    ours.key = true;
    expect(p.press(input('=', 'Equal'))).toBe(0);
    ours.key = false;
    expect(p.contents.setZoomFactor).toHaveBeenCalledOnce();
  });
});

describe('hostWindowOf', () => {
  it('is the window a page is shown in, and null once that has gone', () => {
    const host = { isDestroyed: () => false };
    const win = {};
    windows.set(host, win);
    const of = (hostWebContents: unknown) => hostWindowOf({ hostWebContents } as WebContents);
    expect(of(host)).toBe(win);
    expect([of(null), of({ isDestroyed: () => true })]).toEqual([null, null]);
  });
});
