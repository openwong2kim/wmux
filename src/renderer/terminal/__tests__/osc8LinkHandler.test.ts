// @vitest-environment jsdom
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal, type ILink, type ILinkHandler, type ILinkProvider } from '@xterm/xterm';
import { createOsc8LinkHandler, isLoopbackHref, normalizeOsc8Uri } from '../osc8LinkHandler';
import { openTerminalUrl } from '../../utils/browserPaneActions';
import { useStore } from '../../stores';
import { getLeafPanes } from '../../../shared/paneUtils';
import { readSourceText } from '../../../test-utils/sourceText';

const terminals: Terminal[] = [];
const openExternal = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  // Match Electron's window-open policy: a blank popup is denied.
  vi.spyOn(window, 'open').mockReturnValue(null);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, value: { shell: { openExternal } },
  });
  useStore.setState({
    browserBackend: 'external', linkWarning: null, linkWarningEnabled: true, remoteLinkWarningEnabled: true,
  });
});
afterEach(() => { terminals.splice(0).forEach((t) => t.dispose()); vi.restoreAllMocks(); });

const pending = () => useStore.getState().linkWarning;
/** What the dialog's Open button does with the request. */
const accept = () => { pending()?.open(); useStore.getState().dismissLinkWarning(); };
const click = (handler: ILinkHandler, uri: string) =>
  handler.activate(new MouseEvent('click'), uri, undefined as never);

async function hyperlink(uri: string): Promise<ILink | undefined> {
  const terminal = new Terminal({ cols: 80, rows: 24 });
  terminals.push(terminal);
  terminal.options.linkHandler = createOsc8LinkHandler((event, url) =>
    openTerminalUrl(url, { modifierHeld: event.ctrlKey || event.metaKey }), 'local');
  await new Promise<void>((resolve) => terminal.write(`\x1b]8;;${uri}\x07Report\x1b]8;;\x07`, resolve));
  // Use xterm's actual OSC 8 parser/provider, not an invented link callback.
  const core = (terminal as unknown as {
    _core: { _linkProviderService: { linkProviders: ILinkProvider[] } };
  })._core;
  return new Promise((resolve) => core._linkProviderService.linkProviders[0].provideLinks(1, (links) => resolve(links?.[0])));
}

describe('formatted terminal hyperlinks', () => {
  it.each([
    ['https://example.com/reports/run?team=one&view=full', false],
    ['https://example.com/reports/run', true],
    ['http://localhost:3000/report', false],
  ])('opens %s in the OS browser with external backend (modifier=%s)', async (url, ctrlKey) => {
    const link = await hyperlink(url as string);
    expect(link).toBeDefined();
    link!.activate(new MouseEvent('click', { ctrlKey: ctrlKey as boolean }), link!.text);
    expect(pending()?.href).toBe(url);
    expect(openExternal).not.toHaveBeenCalled();
    accept();
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    expect(window.open).not.toHaveBeenCalled();
  });

  it('retains embedded routing for localhost in builtin mode', async () => {
    useStore.setState({ browserBackend: 'builtin' });
    const url = 'http://localhost:4991/osc8-report';
    const link = await hyperlink(url);
    link!.activate(new MouseEvent('click'), link!.text);
    accept();
    const browsers = useStore.getState().workspaces.flatMap((ws) =>
      getLeafPanes(ws.rootPane).flatMap((pane) => pane.surfaces).filter((surface) => surface.surfaceType === 'browser'));
    expect(browsers.some((surface) => surface.browserUrl === url)).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('does not open anything when the destination confirmation is cancelled', async () => {
    const link = await hyperlink('https://example.com/report');
    link!.activate(new MouseEvent('click'), link!.text);
    useStore.getState().dismissLinkWarning();
    expect(openExternal).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it.each([
    [0, true],
    [1, false],
    [2, false],
  ])('mouse button %i asks and opens: %s (#2901)', async (button, opens) => {
    const link = await hyperlink('https://example.com/report');
    link!.activate(new MouseEvent('mouseup', { button }), link!.text);
    expect(pending() !== null).toBe(opens);
    accept();
    expect(openExternal).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(window.open).not.toHaveBeenCalled();
  });

  it.each(['file:///C:/Windows/notepad.exe', 'javascript:alert(1)', 'custom:launch'])('does not activate non-web OSC 8 destinations: %s', async (url) => {
    expect(await hyperlink(url)).toBeUndefined();
    expect(openExternal).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });
});

describe('OSC 8 destination normalization (#1272)', () => {
  it.each([
    // Bidi override in the path is percent-encoded, not rendered.
    ['https://example.com/‮gpj.exe', 'https://example.com/%E2%80%AEgpj.exe'],
    // IDN homograph host (Cyrillic "a") is shown as punycode.
    ['https://аpple.com/login', 'https://xn--pple-43d.com/login'],
    // Tab/newline are dropped by the parser; other C0 controls are encoded.
    ['https://example.com/a\tb\nc\x01d', 'https://example.com/abc%01d'],
    // Zero-width space and bidi isolate in the fragment.
    ['https://example.com/#​x⁦y', 'https://example.com/#%E2%80%8Bx%E2%81%A6y'],
  ])('normalizes %j to an ASCII href', (raw, expected) => {
    const href = normalizeOsc8Uri(raw);
    expect(href).toBe(expected);
    expect(href).toMatch(/^[\x21-\x7E]+$/);
  });

  it.each(['not a url', 'https://', 'http://[bad', 'javascript:alert(1)', 'file:///etc/passwd'])(
    'rejects %j', (raw) => {
      expect(normalizeOsc8Uri(raw)).toBeNull();
    });

  it.each([
    'https://google.com@evil.com/',
    'https://google.com:443@evil.com/login',
    'https://user:pass@example.com/',
    'https://:secret@example.com/',
  ])('rejects userinfo that can disguise the host: %j', (raw) => {
    expect(normalizeOsc8Uri(raw)).toBeNull();
  });

  it('does not prompt for a userinfo-spoofed destination', () => {
    const activate = vi.fn();
    click(createOsc8LinkHandler(activate, 'local'), 'https://google.com@evil.com/');
    expect(pending()).toBeNull();
    expect(activate).not.toHaveBeenCalled();
  });

  it('skips the prompt and activation when the caller disallows the href', () => {
    const activate = vi.fn();
    const isAllowed = vi.fn(() => false);
    click(createOsc8LinkHandler(activate, 'local', isAllowed), 'https://аpple.com/');
    expect(isAllowed).toHaveBeenCalledExactlyOnceWith('https://xn--pple-43d.com/');
    expect(pending()).toBeNull();
    expect(activate).not.toHaveBeenCalled();
  });

  it('confirms and activates the same normalized href', () => {
    const activate = vi.fn();
    const event = new MouseEvent('click');
    createOsc8LinkHandler(activate, 'local').activate(event, 'https://аpple.com/‮evil', undefined as never);
    const expected = 'https://xn--pple-43d.com/%E2%80%AEevil';
    const shown = pending()?.href as string;
    expect(shown).toBe(expected);
    expect(shown).not.toMatch(/[а‮]/);
    accept();
    expect(activate).toHaveBeenCalledExactlyOnceWith(event, expected);
  });

  it('neither confirms nor activates an unparseable destination', () => {
    const activate = vi.fn();
    click(createOsc8LinkHandler(activate, 'local'), 'http://[bad');
    expect(pending()).toBeNull();
    expect(activate).not.toHaveBeenCalled();
  });
});

describe('isLoopbackHref', () => {
  it.each([
    'http://localhost:3000/',
    'http://LOCALHOST/',
    'http://app.localhost/',
    'http://127.0.0.1/',
    'http://127.8.9.10:8080/',
    'http://2130706433/',
    'http://0.0.0.0:9000/',
    'http://[::1]:5000/',
    'http://[::]/',
    'http://[::ffff:127.0.0.1]/',
    // A trailing dot names the same host.
    'http://localhost./',
    'http://foo.localhost./',
    'http://localhost../',
    'http://%6c%6fcalhost%2e/',
    // IPv4-mapped unspecified address, serialized as [::ffff:0:0].
    'http://[::ffff:0.0.0.0]/',
    // IPv4-compatible loopback, serialized as [::7f00:1] and [::7fff:fffe].
    'http://[::127.0.0.1]/',
    'http://[::127.255.255.254]/',
  ])('treats %s as loopback', (raw) => {
    const href = normalizeOsc8Uri(raw);
    expect(href).not.toBeNull();
    expect(isLoopbackHref(href as string)).toBe(true);
  });

  it.each([
    'https://example.com/',
    'http://localhost.example.com/',
    'http://128.0.0.1/',
    'http://10.0.0.5/',
    'http://[::2]/',
    'https://example.com./',
    'http://localhost.example.com./',
    'http://notlocalhost./',
    'http://[::ffff:8.8.8.8]/',
    'http://[::128.0.0.1]/',
    'http://[::7f]/',
    'http://[2001:db8::7f00:1]/',
  ])('treats %s as non-loopback', (href) => {
    expect(isLoopbackHref(href)).toBe(false);
  });
});

describe('OSC 8 file: links', () => {
  it('opens file: links without a prompt when a file opener is supplied', () => {
    const openFile = vi.fn();
    const handler = createOsc8LinkHandler(vi.fn(), 'local', undefined, openFile);
    expect(handler.allowNonHttpProtocols).toBe(true);
    handler.activate(new MouseEvent('mouseup', { button: 0 }), 'file:///tmp/x.md', {} as never);
    expect(openFile).toHaveBeenCalledWith(expect.anything(), 'file:///tmp/x.md');
    expect(pending()).toBeNull();
  });

  it('ignores non-left clicks and keeps http(s) on the prompt path', () => {
    const openFile = vi.fn();
    const activate = vi.fn();
    const handler = createOsc8LinkHandler(activate, 'local', undefined, openFile);
    handler.activate(new MouseEvent('mouseup', { button: 2 }), 'file:///tmp/x.md', {} as never);
    expect(openFile).not.toHaveBeenCalled();
    handler.activate(new MouseEvent('mouseup', { button: 0 }), 'https://example.com/', {} as never);
    expect(pending()?.href).toBe('https://example.com/');
    accept();
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('never opens other schemes even when file links are enabled', () => {
    const openFile = vi.fn();
    const activate = vi.fn();
    const handler = createOsc8LinkHandler(activate, 'local', undefined, openFile);
    handler.activate(new MouseEvent('mouseup', { button: 0 }), 'javascript:alert(1)', {} as never);
    expect(openFile).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it('without a file opener, file: stays refused', () => {
    expect(createOsc8LinkHandler(vi.fn(), 'local').allowNonHttpProtocols).toBe(false);
  });
});


describe('turning the link warning off', () => {
  it.each([
    ['local', 'linkWarningEnabled'],
    ['remote', 'remoteLinkWarningEnabled'],
  ] as const)('%s links open at once when %s is off', (kind, setting) => {
    useStore.setState({ [setting]: false });
    const activate = vi.fn();
    click(createOsc8LinkHandler(activate, kind), 'https://example.com/a');
    expect(activate).toHaveBeenCalledTimes(1);
    expect(pending()).toBeNull();
  });

  it.each([
    ['local', 'remoteLinkWarningEnabled'],
    ['remote', 'linkWarningEnabled'],
  ] as const)('%s links still warn when only %s is off', (kind, otherSetting) => {
    useStore.setState({ [otherSetting]: false });
    const activate = vi.fn();
    click(createOsc8LinkHandler(activate, kind), 'https://example.com/a');
    expect(activate).not.toHaveBeenCalled();
    expect(pending()?.kind).toBe(kind);
  });

  it('keeps blocked destinations blocked with warnings off', () => {
    useStore.setState({ linkWarningEnabled: false, remoteLinkWarningEnabled: false });
    const activate = vi.fn();
    click(createOsc8LinkHandler(activate, 'local'), 'https://google.com@evil.com/');
    click(createOsc8LinkHandler(activate, 'remote', (h) => !isLoopbackHref(h)), 'http://localhost:3000/');
    expect(activate).not.toHaveBeenCalled();
  });

  it('keeps the first request while the dialog is open', () => {
    const handler = createOsc8LinkHandler(vi.fn(), 'local');
    click(handler, 'https://example.com/first');
    click(handler, 'https://example.com/second');
    expect(pending()?.href).toBe('https://example.com/first');
  });
});

// Shift on a Ctrl/Cmd+Shift+click also extends xterm's selection. Opening used
// to clear it at once; with the warning in between, the debounced copy-on-select
// would overwrite the clipboard before the user answers, even with Cancel.
describe('the selection a new-tab click leaves behind', () => {
  const run = (init: MouseEventInit, uri = 'https://example.com/a') => {
    const clearSelection = vi.fn();
    createOsc8LinkHandler(vi.fn(), 'local', undefined, vi.fn(), clearSelection)
      .activate(new MouseEvent('mouseup', init), uri, undefined as never);
    return clearSelection;
  };

  it.each([
    ['Ctrl', { ctrlKey: true, shiftKey: true }],
    ['Cmd', { metaKey: true, shiftKey: true }],
  ])('%s+Shift+click clears it before the warning is shown', (_name, init) => {
    const warningWhenCleared: unknown[] = [];
    const clearSelection = vi.fn(() => { warningWhenCleared.push(pending()); });
    createOsc8LinkHandler(vi.fn(), 'local', undefined, undefined, clearSelection)
      .activate(new MouseEvent('mouseup', init), 'https://example.com/a', undefined as never);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(warningWhenCleared).toEqual([null]);
    expect(pending()).not.toBeNull();
  });

  it.each([
    ['plain', {}],
    ['Ctrl', { ctrlKey: true }],
    ['Shift', { shiftKey: true }],
    ['right Ctrl+Shift', { ctrlKey: true, shiftKey: true, button: 2 }],
  ])('a %s click leaves it alone', (_name, init) => {
    expect(run(init)).not.toHaveBeenCalled();
  });

  it('is left to the opener when the warning is off', () => {
    useStore.setState({ linkWarningEnabled: false });
    expect(run({ ctrlKey: true, shiftKey: true })).not.toHaveBeenCalled();
  });

  it.each(['file:///tmp/x.md', 'https://google.com@evil.com/'])('is left alone when no warning is shown: %s', (uri) => {
    expect(run({ ctrlKey: true, shiftKey: true }, uri)).not.toHaveBeenCalled();
  });

  it('is wired to the local pane\'s terminal', () => {
    const source = readSourceText(path.resolve(__dirname, '../../hooks/useTerminal.ts'));
    expect(source).toMatch(/createOsc8LinkHandler\([^;]*\(\) => terminal\.clearSelection\(\),\s*\);/);
  });
});
