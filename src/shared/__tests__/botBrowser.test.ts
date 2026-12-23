import { describe, expect, it } from 'vitest';
import { ALL_RPC_METHODS } from '../rpc';
import { BROWSER_WORKER_REFUSED_RPC, BROWSER_WORKER_RPC, botBrowserPartition, botOfBrowserPartition, sanitizeBotBrowser } from '../botBrowser';
import { browserTabKind, PRIVATE_BROWSER_PARTITION } from '../privateBrowser';

const BOT = 'bot-0000beef';

describe('the browser worker\'s methods', () => {
  it('every browser method is listed once: given or refused (a new one fails here until it is)', () => {
    const all = ALL_RPC_METHODS.filter((m) => m.startsWith('browser.'));
    expect([...BROWSER_WORKER_RPC, ...BROWSER_WORKER_REFUSED_RPC].sort()).toEqual([...all].sort());
  });

  it('cookies, network, page secrets, files and profile switches are not given', () => {
    for (const m of ['browser.cookies', 'browser.network.get', 'browser.responseBody.get', 'browser.console.get', 'browser.upload.cdp', 'browser.session.start', 'browser.session.stop', 'browser.cdp.grant', 'browser.cdp.target']) {
      expect(BROWSER_WORKER_RPC.has(m), m).toBe(false);
    }
  });
});

describe('a bot\'s own profile', () => {
  it('has one partition per bot, and only a bot id makes one', () => {
    expect(botBrowserPartition(BOT)).toBe('persist:wmux-bot-0000beef');
    expect(botOfBrowserPartition(botBrowserPartition(BOT))).toBe(BOT);
    expect(() => botBrowserPartition('default')).toThrow();
    for (const p of [undefined, '', 'persist:wmux-default', 'wmux-bot-0000beef', 'persist:wmux-bot-0000beefx', PRIVATE_BROWSER_PARTITION]) {
      expect(botOfBrowserPartition(p), String(p)).toBeNull();
    }
    expect(['persist:wmux-default', undefined, PRIVATE_BROWSER_PARTITION, botBrowserPartition(BOT)].map(browserTabKind)).toEqual(['normal', 'normal', 'private', BOT]);
  });

  it('settings that cannot be read are no settings', () => {
    expect(sanitizeBotBrowser({ enabled: true, source: 'bot', more: 1 })).toEqual({ enabled: true, source: 'bot' });
    for (const raw of [null, [], {}, { enabled: 'yes', source: 'bot' }, { enabled: true, source: 'x' }]) expect(sanitizeBotBrowser(raw)).toBeNull();
  });
});
