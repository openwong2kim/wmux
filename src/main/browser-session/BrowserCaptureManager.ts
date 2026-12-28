import { webContents } from 'electron';
import type { GuestDialogNote } from './guestDialogs';
import type { StoppedDownload } from './guestDownloads';

// ---------------------------------------------------------------------------
// Main-process CDP event capture for MCP browser_console / browser_network /
// browser_response_body (issue #106).
//
// In packaged builds connectOverCDP does not surface the <webview> guest as a
// Playwright Page, so the MCP tools' page.on('console'|'request'|'response')
// listeners never attach. This captures the same data in the main process by
// listening to the guest webContents' CDP debugger (the same wc.debugger that
// WebviewCdpManager attaches and that browser.screenshot / browser.evaluate
// already drive via sendCommand). The MCP tools drain it over RPC.
//
// Capture is EAGER (#1081): WebviewCdpManager calls ensure() when a guest
// registers — which happens on did-attach, before the page has loaded — so the
// load-time error, the uncaught exception and the failed request are all in the
// buffer by the time an agent thinks to ask. It used to start on the first
// browser_console call, which is always after something looked wrong, so the
// one window that mattered was the one window never recorded.
//
// ensure() stays idempotent and is still called from the drain handlers, so a
// guest that registered before this hook existed (or whose debugger was stolen
// by DevTools and dropped) still starts capturing on first read.
// ---------------------------------------------------------------------------

export interface ConsoleEntry {
  level: string;
  text: string;
}

export interface NetworkEntry {
  url: string;
  method: string;
  status?: number;
  response?: {
    headers: Record<string, string>;
    body?: string;
  };
}

// Bounds. Mirror the MCP-side caps in inspection.ts (different bundle, so the
// values are duplicated rather than imported) and add a total-body budget so a
// chatty page cannot pin hundreds of MB (1000 entries * 256KB would be ~256MB).
const MAX_CAPTURE_ENTRIES = 1000;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const MAX_TOTAL_BODY_BYTES = 4 * 1024 * 1024;
// Entry COUNT alone is not a memory bound once capture is eager: one
// console.log can carry a megabyte and a data: URL can be megabytes on its
// own. Cap entry SIZE too, so the ring's worst case is arithmetic.
const MAX_CONSOLE_TEXT_CHARS = 4096;
const MAX_URL_CHARS = 2048;

// CDP RemoteObject (subset we read for console formatting).
interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
}

// Internal per-request record. Extends the wire NetworkEntry with the requestId
// correlation key, the captured mime type, and the retained-body byte count.
interface NetEntry extends NetworkEntry {
  requestId: string;
  mimeType?: string;
  bodyBytes?: number;
}

// Browser lifecycle events surfaced inline in MCP tool results (act→verify
// loop compression): main-frame navigations, load completion, guest closure,
// and page dialogs answered while an agent drove the tab.
export interface LifecycleEntry {
  type: 'navigated' | 'loaded' | 'closed' | 'dialog' | 'download';
  url?: string;
  ts: number;
  dialog?: GuestDialogNote;
  /** One an agent's step began, and which was not saved (guestDownloads.ts). */
  download?: StoppedDownload;
}

// Lifecycle ring bound: these are drained on nearly every browser_* tool call,
// so a small cap suffices — anything older than 20 events is stale context.
const MAX_LIFECYCLE_ENTRIES = 20;
// Closure records for already-dropped guests, kept so a `closed` event can
// still be drained once after the per-webContents state is gone.
const MAX_PENDING_CLOSURES = 8;

/**
 * When collection started, and whether the guest was already showing a page at
 * that moment. Reported to the MCP tools so an empty buffer can say which of
 * the two it is — "nothing happened" or "I wasn't watching yet" (#1081).
 */
export interface CaptureWindow {
  since: number;
  missedBefore: boolean;
}

interface CaptureState {
  dbg: Electron.Debugger;
  onMessage: (event: Electron.Event, method: string, params: unknown, sessionId?: string) => void;
  onDetach: () => void;
  console: ConsoleEntry[];
  network: NetEntry[];
  byRequestId: Map<string, NetEntry>;
  lifecycle: LifecycleEntry[];
  totalBodyBytes: number;
  enabled: boolean;
  /** Per-kind, because clear:true is per-kind: clearing the console must not
   *  claim the network buffer only goes back that far. */
  consoleWindow: CaptureWindow;
  networkWindow: CaptureWindow;
}

function truncate(value: string, max: number): string {
  return value.length > max
    ? `${value.slice(0, max)} [truncated ${value.length - max} chars]`
    : value;
}

/** CDP consoleAPICalled `type` -> the level vocabulary the MCP tool filters on. */
function mapConsoleLevel(cdpType: string | undefined): string {
  // The tool filters: error->'error', warn->'warn', info->'log'|'info'. CDP
  // emits 'warning' (not 'warn'), so remap; everything else passes through.
  if (cdpType === 'warning') return 'warn';
  return cdpType ?? 'log';
}

/** Format one CDP RemoteObject to a readable string (Playwright gives us a
 *  pre-rendered msg.text(); CDP gives args: RemoteObject[], so we render). */
function formatRemoteObject(o: RemoteObject | undefined): string {
  if (!o) return '';
  if (o.type === 'undefined') return 'undefined';
  if (o.type === 'string') return typeof o.value === 'string' ? o.value : (o.description ?? '');
  if (o.value !== undefined && o.value !== null) return String(o.value);
  if (o.unserializableValue !== undefined) return o.unserializableValue; // NaN, Infinity, bigint, -0
  if (o.description !== undefined) return o.description; // objects: "Object", "Array(3)", Error stacks
  if (o.value === null) return 'null';
  return o.type ?? '';
}

function lowerHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

/** Simple glob match ('*' = any run of chars), mirroring inspection.ts. */
function matchesGlob(url: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp('^' + escaped.replace(/\*/g, '.*') + '$', 'i');
  return regex.test(url);
}

/**
 * Whether a response body is worth pulling out of Chrome's buffer.
 *
 * Streams are textual but never END: getResponseBody on an SSE or
 * multipart/x-mixed-replace response answers only once the stream closes, so
 * the pending command keeps the entry alive for as long as the stream runs.
 * Survivable when capture began on the first read; eager capture makes it
 * every page in a browser pane. Mirrors isRetainableTextBody in the MCP-side
 * pageCapture.ts (different bundle, so the rule is duplicated, not imported).
 */
function isTextualContentType(contentType: string | undefined): boolean {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('text/event-stream') || ct.includes('multipart/x-mixed-replace')) return false;
  return (
    ct.startsWith('text/') ||
    ct.includes('application/json') ||
    ct.includes('application/xml') ||
    ct.includes('application/xhtml') ||
    ct.includes('+json') ||
    ct.includes('+xml')
  );
}

export class BrowserCaptureManager {
  private states = new Map<number, CaptureState>();
  // Singleflight: concurrent first calls share one enable Promise so the
  // listener is never attached twice (which would double-buffer every event).
  private ensuring = new Map<number, Promise<CaptureState | null>>();
  // Lifecycle entries that must outlive their CaptureState: drop({closed:true})
  // moves undrained events plus a synthesized `closed` record here, keyed by
  // the departed webContentsId, so the next drain can still report the close.
  private pendingClosures = new Map<number, LifecycleEntry[]>();
  // Stopped downloads of a page without a capture (a new tab opened at a
  // file, DevTools holding the debugger): told once there is one again.
  private readonly waitingDownloads = new Map<number, LifecycleEntry[]>();

  /**
   * Ensure capture is active for a guest webContents, enabling the CDP domains
   * and attaching the message listener on first call. Returns null if the
   * webContents is gone or the domains cannot be enabled.
   */
  async ensure(webContentsId: number): Promise<CaptureState | null> {
    const existing = this.states.get(webContentsId);
    if (existing && existing.enabled) return existing;

    const inflight = this.ensuring.get(webContentsId);
    if (inflight) return inflight;

    const p = this.enable(webContentsId).finally(() => {
      this.ensuring.delete(webContentsId);
    });
    this.ensuring.set(webContentsId, p);
    return p;
  }

  private async enable(webContentsId: number): Promise<CaptureState | null> {
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) return null;

    const dbg = wc.debugger;
    if (!dbg.isAttached()) {
      // WebviewCdpManager normally attaches on register; attach defensively in
      // case capture is the first consumer.
      try {
        dbg.attach('1.3');
      } catch (err) {
        if (!String(err).includes('Already attached')) {
          console.error('[BrowserCaptureManager] debugger.attach failed:', err);
          return null;
        }
      }
    }

    // A guest that already shows a page has a window this buffer cannot cover.
    // On the eager path (register -> did-attach) the guest is still on the
    // blank initial document, so this is false and the buffer really does hold
    // everything; it goes true only when capture starts late — a first read on
    // an older main, or a re-enable after DevTools stole the debugger.
    const currentUrl = (() => {
      try {
        return wc.getURL();
      } catch {
        return '';
      }
    })();
    const startedLate = currentUrl !== '' && currentUrl !== 'about:blank';

    const state: CaptureState = {
      dbg,
      onMessage: () => { /* set below */ },
      onDetach: () => { /* set below */ },
      console: [],
      network: [],
      byRequestId: new Map(),
      lifecycle: [],
      totalBodyBytes: 0,
      enabled: false,
      consoleWindow: { since: Date.now(), missedBefore: startedLate },
      networkWindow: { since: Date.now(), missedBefore: startedLate },
    };

    // Attach the listener and register state BEFORE enabling domains: CDP can
    // emit events during/just after enable, before sendCommand resolves.
    state.onMessage = (_event, method, params) => {
      this.handleEvent(state, method, params as Record<string, unknown>);
    };
    // Opening webview DevTools terminates the debugger session (Electron allows
    // one client). Drop capture so the next call re-attaches + re-enables.
    state.onDetach = () => this.drop(webContentsId);

    dbg.on('message', state.onMessage);
    dbg.on('detach', state.onDetach);
    this.states.set(webContentsId, state);
    for (const entry of this.waitingDownloads.get(webContentsId) ?? []) this.pushLifecycle(state, entry);
    this.waitingDownloads.delete(webContentsId);

    try {
      await dbg.sendCommand('Runtime.enable');
      await dbg.sendCommand('Network.enable', {
        maxResourceBufferSize: MAX_RESPONSE_BODY_BYTES,
        maxTotalBufferSize: MAX_TOTAL_BODY_BYTES,
      });
    } catch (err) {
      console.error('[BrowserCaptureManager] domain enable failed:', err);
      this.drop(webContentsId);
      return null;
    }

    // Page domain is lifecycle-only: a failure here must not take down the
    // working console/network capture above (review: regression risk).
    try {
      await dbg.sendCommand('Page.enable');
    } catch (err) {
      console.warn('[BrowserCaptureManager] Page.enable failed (lifecycle capture off):', err);
    }

    state.enabled = true;
    wc.once('destroyed', () => this.drop(webContentsId, { closed: true }));
    return state;
  }

  private handleEvent(state: CaptureState, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const args = Array.isArray(params.args) ? (params.args as RemoteObject[]) : [];
        const text = args.map(formatRemoteObject).join(' ');
        this.pushConsole(state, {
          level: mapConsoleLevel(params.type as string),
          text: truncate(text, MAX_CONSOLE_TEXT_CHARS),
        });
        break;
      }
      case 'Runtime.exceptionThrown': {
        // An uncaught exception is NOT a consoleAPICalled event, so without
        // this the page that threw while loading — the case #1081 exists for —
        // was absent from the buffer no matter how early capture started.
        const details = (params.exceptionDetails ?? {}) as {
          text?: string;
          exception?: RemoteObject;
        };
        // `text` is the wrapper Chrome shows ("Uncaught", "Uncaught (in
        // promise)"); the exception object carries the message and stack.
        const rendered = details.exception ? formatRemoteObject(details.exception) : '';
        const text = [details.text, rendered].filter(Boolean).join(' ') || 'Uncaught exception';
        this.pushConsole(state, { level: 'error', text: truncate(text, MAX_CONSOLE_TEXT_CHARS) });
        break;
      }
      case 'Network.requestWillBeSent': {
        const requestId = String(params.requestId ?? '');
        const request = (params.request ?? {}) as { url?: string; method?: string };
        // A redirect arrives as a new requestWillBeSent carrying the previous
        // hop's redirectResponse; record that hop's status before reusing the id.
        const redirect = params.redirectResponse as { status?: number; headers?: Record<string, string> } | undefined;
        const prev = state.byRequestId.get(requestId);
        if (redirect && prev && prev.status === undefined) {
          prev.status = redirect.status;
          prev.response = { headers: lowerHeaders(redirect.headers) };
        }
        const entry: NetEntry = {
          requestId,
          url: truncate(request.url ?? '', MAX_URL_CHARS),
          method: request.method ?? 'GET',
        };
        this.pushNetwork(state, entry);
        break;
      }
      case 'Network.responseReceived': {
        const requestId = String(params.requestId ?? '');
        const entry = state.byRequestId.get(requestId);
        if (!entry) break;
        const response = (params.response ?? {}) as {
          status?: number;
          headers?: Record<string, string>;
          mimeType?: string;
        };
        entry.status = response.status;
        entry.mimeType = response.mimeType;
        entry.response = { headers: lowerHeaders(response.headers) };
        break;
      }
      case 'Network.loadingFinished': {
        const requestId = String(params.requestId ?? '');
        const entry = state.byRequestId.get(requestId);
        if (!entry) break;
        const ct = entry.response?.headers['content-type'] ?? entry.mimeType;
        if (isTextualContentType(ct)) {
          void this.fetchBody(state, entry);
        }
        break;
      }
      case 'Page.frameNavigated': {
        // Main frame only — subframe churn (ads, embeds) is noise here.
        const frame = (params.frame ?? {}) as { parentId?: string; url?: string };
        if (frame.parentId !== undefined) break;
        // A new main-frame document retires the pre-attach gap: whatever this
        // buffer could not see belonged to the page that just went away, and
        // claiming a gap for the page now loading would be its own dishonesty.
        state.consoleWindow.missedBefore = false;
        state.networkWindow.missedBefore = false;
        // Bounded like every other captured string: a data: URL navigation is
        // one entry, but it can be megabytes on its own.
        const url = truncate(frame.url ?? '', MAX_URL_CHARS);
        // Collapse consecutive same-URL navigations (SPA replaceState churn,
        // redirect hops that settle on the same URL).
        const last = state.lifecycle[state.lifecycle.length - 1];
        if (last?.type === 'navigated' && last.url === url) break;
        this.pushLifecycle(state, { type: 'navigated', url, ts: Date.now() });
        break;
      }
      case 'Page.navigatedWithinDocument': {
        // SPA route change (history.pushState) — the page content can change
        // completely without a frameNavigated, so record it as a navigation.
        // Deliberately NOT clearing missedBefore here: a same-document route
        // change leaves the document whose early life went unrecorded in place.
        const url = truncate(typeof params.url === 'string' ? params.url : '', MAX_URL_CHARS);
        const last = state.lifecycle[state.lifecycle.length - 1];
        if (last?.type === 'navigated' && last.url === url) break;
        this.pushLifecycle(state, { type: 'navigated', url, ts: Date.now() });
        break;
      }
      case 'Page.loadEventFired': {
        this.pushLifecycle(state, { type: 'loaded', ts: Date.now() });
        break;
      }
      default:
        break;
    }
  }

  private async fetchBody(state: CaptureState, entry: NetEntry): Promise<void> {
    try {
      const result = (await state.dbg.sendCommand('Network.getResponseBody', {
        requestId: entry.requestId,
      })) as { body: string; base64Encoded: boolean };

      let body = result.base64Encoded
        ? Buffer.from(result.body, 'base64').toString('utf8')
        : result.body;

      // Truncate by UTF-8 BYTES (not string length) so a multibyte body cannot
      // exceed the byte budget the constant names.
      const byteLen = Buffer.byteLength(body, 'utf8');
      if (byteLen > MAX_RESPONSE_BODY_BYTES) {
        body =
          Buffer.from(body, 'utf8').subarray(0, MAX_RESPONSE_BODY_BYTES).toString('utf8') +
          `\n... [truncated ${byteLen - MAX_RESPONSE_BODY_BYTES} bytes]`;
      }

      // The entry may have been evicted, or its requestId reused by a redirect
      // hop, while getResponseBody was in flight — only attach if it is still
      // the tracked entry (identity, not just requestId presence).
      if (state.byRequestId.get(entry.requestId) !== entry) return;

      if (!entry.response) entry.response = { headers: {} };
      entry.response.body = body;
      entry.bodyBytes = Buffer.byteLength(body, 'utf8');
      state.totalBodyBytes += entry.bodyBytes;
      this.evictBodies(state);
    } catch {
      // getResponseBody rejects for cached/evicted/failed/redirected/navigated
      // requests or a detached debugger — leave a body-less but valid entry.
    }
  }

  /** Drop the oldest retained bodies (keeping their metadata) until under budget. */
  private evictBodies(state: CaptureState): void {
    if (state.totalBodyBytes <= MAX_TOTAL_BODY_BYTES) return;
    for (const e of state.network) {
      if (state.totalBodyBytes <= MAX_TOTAL_BODY_BYTES) break;
      if (e.response?.body !== undefined) {
        state.totalBodyBytes -= e.bodyBytes ?? 0;
        e.bodyBytes = undefined;
        e.response.body = undefined;
      }
    }
  }

  private pushConsole(state: CaptureState, entry: ConsoleEntry): void {
    state.console.push(entry);
    if (state.console.length > MAX_CAPTURE_ENTRIES) {
      state.console.splice(0, state.console.length - MAX_CAPTURE_ENTRIES);
    }
  }

  /** Report an answered dialog in the next tool result, if this guest is captured. */
  noteDialog(webContentsId: number, dialog: GuestDialogNote): void {
    const state = this.states.get(webContentsId);
    if (state) this.pushLifecycle(state, { type: 'dialog', ts: dialog.at, dialog });
  }

  /** Report a stopped download in the next tool result, if this guest is captured. */
  noteDownload(webContentsId: number, download: StoppedDownload): void {
    const entry: LifecycleEntry = { type: 'download', ts: Date.now(), download };
    const state = this.states.get(webContentsId);
    if (state) this.pushLifecycle(state, entry);
    else this.keepDownloads(webContentsId, [entry]);
  }

  /** Until the page is captured again: the agent hears of each once. */
  private keepDownloads(webContentsId: number, entries: LifecycleEntry[]): void {
    if (entries.length === 0) return;
    this.waitingDownloads.set(webContentsId, [...(this.waitingDownloads.get(webContentsId) ?? []), ...entries].slice(-MAX_LIFECYCLE_ENTRIES));
    if (this.waitingDownloads.size > MAX_PENDING_CLOSURES) this.waitingDownloads.delete(this.waitingDownloads.keys().next().value as number);
  }

  private pushLifecycle(state: CaptureState, entry: LifecycleEntry): void {
    state.lifecycle.push(entry);
    if (state.lifecycle.length > MAX_LIFECYCLE_ENTRIES) {
      state.lifecycle.splice(0, state.lifecycle.length - MAX_LIFECYCLE_ENTRIES);
    }
  }

  private pushNetwork(state: CaptureState, entry: NetEntry): void {
    state.network.push(entry);
    state.byRequestId.set(entry.requestId, entry);
    while (state.network.length > MAX_CAPTURE_ENTRIES) {
      const old = state.network.shift();
      if (!old) break;
      // Redirect hops share a requestId: only drop the index entry if it still
      // points at the evicted object, so an older hop never deletes the mapping
      // for a newer hop that is still in the ring.
      if (state.byRequestId.get(old.requestId) === old) {
        state.byRequestId.delete(old.requestId);
      }
      if (old.response?.body !== undefined) {
        state.totalBodyBytes -= old.bodyBytes ?? 0;
      }
    }
  }

  // --- Drain API (called by the browser.*.get RPC handlers) ---

  getConsole(webContentsId: number): ConsoleEntry[] {
    return this.states.get(webContentsId)?.console ?? [];
  }

  clearConsole(webContentsId: number): void {
    const state = this.states.get(webContentsId);
    if (!state) return;
    state.console = [];
    // The window restarts with the clear: "collecting since the clear" is the
    // honest statement afterwards, and a pre-attach gap is no longer what an
    // empty result would be hiding.
    state.consoleWindow = { since: Date.now(), missedBefore: false };
  }

  /**
   * When console collection started for a guest, and whether anything predates
   * it. Undefined when nothing is capturing, so a caller states no window at
   * all rather than inventing one.
   */
  getConsoleWindow(webContentsId: number): CaptureWindow | undefined {
    const state = this.states.get(webContentsId);
    return state ? { ...state.consoleWindow } : undefined;
  }

  /** The same, for the network buffer. */
  getNetworkWindow(webContentsId: number): CaptureWindow | undefined {
    const state = this.states.get(webContentsId);
    return state ? { ...state.networkWindow } : undefined;
  }

  /**
   * Network entries as lightweight summaries (url, method, status) — no bodies,
   * matching browser_network's output and keeping the RPC payload small. Bodies
   * are retrieved separately via getResponseBody.
   */
  getNetwork(webContentsId: number): Array<{ url: string; method: string; status?: number }> {
    const state = this.states.get(webContentsId);
    if (!state) return [];
    return state.network.map((e) => ({
      url: e.url,
      method: e.method,
      ...(e.status !== undefined && { status: e.status }),
    }));
  }

  /**
   * Last captured response body whose URL matches the glob and that actually
   * has a retained body. Returns null when nothing matches (or the body was
   * evicted / never textual). Mirrors browser_response_body's selection.
   */
  getResponseBody(webContentsId: number, urlPattern: string): string | null {
    const state = this.states.get(webContentsId);
    if (!state) return null;
    for (let i = state.network.length - 1; i >= 0; i--) {
      const e = state.network[i];
      if (matchesGlob(e.url, urlPattern) && e.response?.body !== undefined) {
        return e.response.body;
      }
    }
    return null;
  }

  clearNetwork(webContentsId: number): void {
    const state = this.states.get(webContentsId);
    if (!state) return;
    state.network = [];
    state.byRequestId.clear();
    state.totalBodyBytes = 0;
    state.networkWindow = { since: Date.now(), missedBefore: false };
  }

  /**
   * Drain lifecycle events, destructively: each event is reported to exactly
   * one consumer (the browser.console.get clear semantics, but in one call —
   * lifecycle is inlined into every tool result, so a non-destructive read
   * would repeat the same events forever). Falls back to pending closure
   * records when the guest's state is already gone.
   */
  drainLifecycle(webContentsId: number): LifecycleEntry[] {
    const state = this.states.get(webContentsId);
    if (state) {
      const entries = state.lifecycle;
      state.lifecycle = [];
      return entries;
    }
    const pending = this.pendingClosures.get(webContentsId);
    if (pending) {
      this.pendingClosures.delete(webContentsId);
      return pending;
    }
    return [];
  }

  /**
   * Stop capturing for a webContents and remove all listeners.
   * `closed: true` marks a real guest departure (destroyed / unregistered):
   * undrained lifecycle events plus a synthesized `closed` record survive in
   * pendingClosures. A plain drop (DevTools stealing the debugger, enable
   * failure) must NOT report a close — the guest is still there.
   */
  drop(webContentsId: number, opts?: { closed?: boolean }): void {
    const state = this.states.get(webContentsId);
    if (!state) return;
    try {
      // detach() does NOT remove EventEmitter listeners — remove them explicitly.
      state.dbg.removeListener('message', state.onMessage);
      state.dbg.removeListener('detach', state.onDetach);
    } catch {
      // debugger already gone
    }
    this.states.delete(webContentsId);
    if (opts?.closed) {
      this.pendingClosures.set(webContentsId, [
        ...state.lifecycle,
        { type: 'closed', ts: Date.now() },
      ]);
      // Bound the map: evict the oldest closure record (insertion order).
      while (this.pendingClosures.size > MAX_PENDING_CLOSURES) {
        const oldest = this.pendingClosures.keys().next().value;
        if (oldest === undefined) break;
        this.pendingClosures.delete(oldest);
      }
    } else {
      this.keepDownloads(webContentsId, state.lifecycle.filter((e) => e.type === 'download'));
    }
  }

  dropAll(): void {
    for (const id of [...this.states.keys()]) this.drop(id);
  }
}
