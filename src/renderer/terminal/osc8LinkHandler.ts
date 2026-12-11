import type { ILinkHandler } from '@xterm/xterm';
import { useStore } from '../stores';
import type { LinkWarningKind } from '../stores/slices/uiSlice';

// C0/C1 controls (Cc) and format characters (Cf), which include the bidi
// overrides/isolates (U+202A-U+202E, U+2066-U+2069) and zero-width marks.
const INVISIBLE_OR_CONTROL = /[\p{Cc}\p{Cf}]/gu;

/**
 * Canonicalize a PTY-supplied OSC 8 URI before it is shown or opened.
 *
 * The URI is attacker-controlled: bidi controls can reorder the displayed
 * text and an IDN homograph host can impersonate another domain. The WHATWG
 * parser yields an ASCII href (punycode host, percent-encoded non-ASCII), and
 * any control/format character that survives is stripped. Returns null when
 * the URI does not parse or is not http(s).
 */
export function normalizeOsc8Uri(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // `https://google.com@evil.com/` reads as google.com in the dialog but goes
  // to evil.com. Terminal links have no legitimate need for credentials.
  if (url.username !== '' || url.password !== '') return null;
  return url.href.replace(INVISIBLE_OR_CONTROL, '');
}

/**
 * True when a normalized href targets this machine's loopback interface.
 * The WHATWG parser has already canonicalized the host (e.g. `2130706433`
 * becomes `127.0.0.1`, `::ffff:127.0.0.1` becomes `[::ffff:7f00:1]`,
 * `::127.0.0.1` becomes `[::7f00:1]`), but it keeps a trailing dot on a name.
 *
 * This checks names and literals only: a public DNS name that resolves to
 * 127.0.0.1 (localtest.me, nip.io) is not caught.
 */
export function isLoopbackHref(href: string): boolean {
  let host: string;
  try {
    host = new URL(href).hostname.replace(/\.+$/, '');
  } catch {
    return false;
  }
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === '[::1]'
    || host === '[::]'
    // IPv4-mapped 0.0.0.0.
    || host === '[::ffff:0:0]'
    // 127.0.0.0/8 as IPv4-mapped (::ffff:7fxx:xxxx) or IPv4-compatible (::7fxx:xxxx).
    || /^\[::(ffff:)?7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}

/**
 * OSC 8 links can hide their destination behind a label, so ask first (unless
 * the user turned off the warning for this `kind` of terminal). xterm's own
 * handler is replaced because its window.open() starts with about:blank, which
 * Electron correctly denies before the destination can be assigned. Dispatch
 * the confirmed URL through the same route as plain-text terminal links.
 *
 * `openFile` opts in to `file:` links: they open a read-only tab in wmux, so
 * there is no confirmation. Without it only http(s) links exist at all.
 *
 * `clearSelection` drops the selection a Ctrl/Cmd+Shift+click extends, before
 * the warning: copy-on-select is debounced, so waiting for Open would let it
 * overwrite the clipboard, even on Cancel. With the warning off, `activate`
 * runs at once and handles that itself.
 */
export function createOsc8LinkHandler(
  activate: (event: MouseEvent, uri: string) => void,
  kind: LinkWarningKind,
  isAllowed: (href: string) => boolean = () => true,
  openFile?: (event: MouseEvent, uri: string) => void,
  clearSelection?: () => void,
): ILinkHandler {
  return {
    allowNonHttpProtocols: openFile !== undefined,
    activate(event, uri) {
      // #2901: xterm activates on mouseup of any button. Check before the
      // dialog, so a right or middle click does not raise it either.
      if (event.button !== 0) return;
      if (openFile && /^file:/i.test(uri)) {
        // With non-http protocols allowed, xterm lists every scheme: the
        // file branch is the only non-web one that does anything.
        openFile(event, uri);
        return;
      }
      // The dialog and the activation use the same normalized string, so what
      // the user approves is exactly what opens.
      const href = normalizeOsc8Uri(uri);
      if (href === null || !isAllowed(href)) return;
      const state = useStore.getState();
      const warn = kind === 'remote' ? state.remoteLinkWarningEnabled : state.linkWarningEnabled;
      if (!warn) {
        activate(event, href);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey) clearSelection?.();
      state.showLinkWarning({ href, kind, open: () => activate(event, href) });
    },
  };
}
