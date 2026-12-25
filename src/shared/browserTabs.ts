export const BROWSER_TABS_ACTIONS = ['list', 'new', 'select', 'close', 'borrow', 'return'] as const;

export type BrowserTabsAction = (typeof BROWSER_TABS_ACTIONS)[number];

/**
 * Which rows `list` returns (live backend; ignored elsewhere, where every
 * addressable tab is one wmux opened).
 *
 *  - 'agent' — the tabs this workspace may WRITE to: the ones it opened, plus
 *    the ones the user lent it.
 *  - 'user'  — everything else in the browser. Readable, not writable.
 *  - 'all'   — both, which is what list has always returned.
 */
export const BROWSER_TABS_SCOPES = ['agent', 'user', 'all'] as const;

export type BrowserTabsScope = (typeof BROWSER_TABS_SCOPES)[number];

export const DEFAULT_BROWSER_TABS_SCOPE: BrowserTabsScope = 'all';

export function isBrowserTabsScope(value: unknown): value is BrowserTabsScope {
  return typeof value === 'string' && (BROWSER_TABS_SCOPES as readonly string[]).includes(value);
}

export interface BrowserTabDescriptor {
  /** Stable wmux browser-surface identity. Never a list index or CDP target id. */
  surfaceId: string;
  /** Leaf pane that owns the browser surface. */
  paneId: string;
  /** Last URL persisted on the logical browser surface. */
  url: string;
  /** Last logical surface title (currently usually "Browser"). */
  title: string;
  /** UI focus: the active surface of the workspace's active pane. Not tool
   *  targeting — a browser tool with no surfaceId resolves a surface in the
   *  workspace regardless. Always false on the chrome backend (#1082). */
  selected: boolean;
  /** True on a private tab: in-memory session, wiped when the last private tab
   *  closes, never restored after a restart. Absent on a normal tab. */
  private?: boolean;
  /** The bot whose own browser profile the tab uses. Absent on other tabs. */
  botId?: string;
  /**
   * Whether the CALLING connection opened this surface, as main recorded it.
   * Absent when nobody claims it: restored after a restart, opened by a
   * person, or opened before openers were recorded.
   *
   * A verdict, never an identity: main compares against what it recorded and
   * reports only the answer, so no caller can learn — or replay — another
   * connection's opener key.
   */
  opener?: 'mine' | 'other';
  /**
   * Live backend only: whether this workspace may WRITE to the tab.
   *
   * 'agent' — wmux opened it for this workspace. 'borrowed' — the user lent it.
   * 'user' — somebody else's tab (the user's own, or another workspace's): it
   * can be read and listed, and a write is refused with `agent_window_scope:`
   * until the user lends it. Absent on the other backends, where every
   * addressable tab is agent-owned by construction.
   *
   * Distinct from `opener`, which is about the CONNECTION that opened a tab and
   * is only ever a routing default. This one is a permission.
   */
  owner?: 'agent' | 'borrowed' | 'user';
}

export const BROWSER_TABS_ERROR_CODES = [
  'BROWSER_TABS_WORKSPACE_UNRESOLVED',
  'BROWSER_TABS_UNSUPPORTED',
  'BROWSER_TABS_UNAVAILABLE',
  /**
   * #922 PR-C — the caller-scope table refused this call. TERMINAL: the message
   * carries the remedy, and retrying it unchanged cannot succeed. Kept distinct
   * from BROWSER_TABS_UNAVAILABLE precisely so it is not read as transient.
   */
  'BROWSER_TABS_SCOPE_REFUSED',
  'BROWSER_TABS_INVALID_ARGUMENT',
  'BROWSER_TAB_NOT_FOUND',
  'BROWSER_TAB_URL_BLOCKED',
  'BROWSER_TAB_CREATE_FAILED',
  /**
   * A borrow request was not granted. The message says which way:
   * `user_denied:`, `borrow_timeout:` (nobody answered inside the deadline —
   * a deny that says so) or `borrow_pending:` (one request for this tab is
   * already on screen). TERMINAL for this call; the agent may ask again once
   * the pending one is answered.
   */
  'BROWSER_TAB_BORROW_REFUSED',
  /** borrow / return only mean something on the live backend. */
  'BROWSER_TAB_BORROW_UNSUPPORTED',
] as const;

export type BrowserTabsErrorCode = (typeof BROWSER_TABS_ERROR_CODES)[number];

export interface BrowserTabsErrorResult {
  ok: false;
  error: {
    code: BrowserTabsErrorCode;
    message: string;
  };
}

export type BrowserTabsSuccessResult =
  | { ok: true; action: 'list'; tabs: BrowserTabDescriptor[] }
  // `note`: what the agent must know about it, such as that the user does not see it.
  | { ok: true; action: 'new'; tab: BrowserTabDescriptor; note?: string }
  // #517 external backend: the tab was opened in the OS default browser.
  // Fire-and-forget — there is no BrowserTabDescriptor because wmux gets no
  // handle on the opened tab (it cannot be listed, selected, or closed).
  | { ok: true; action: 'new'; backend: 'external'; opened: true; url: string }
  | { ok: true; action: 'select'; tab: BrowserTabDescriptor; note?: string }
  | { ok: true; action: 'close'; closed: BrowserTabDescriptor }
  // The user lent this tab to the calling workspace. `result` is always
  // 'borrowed' on the success shape — every other outcome is an error result,
  // because the agent cannot proceed on it.
  | { ok: true; action: 'borrow'; result: 'borrowed'; tab: BrowserTabDescriptor }
  // `returned: false` is not a failure: the workspace held no grant on that
  // tab, which is the state `return` was asking for.
  | { ok: true; action: 'return'; surfaceId: string; returned: boolean };

export type BrowserTabsResult = BrowserTabsSuccessResult | BrowserTabsErrorResult;

export function browserTabsError(
  code: BrowserTabsErrorCode,
  message: string,
): BrowserTabsErrorResult {
  return { ok: false, error: { code, message } };
}

function isBrowserTabDescriptor(value: unknown): value is BrowserTabDescriptor {
  if (!value || typeof value !== 'object') return false;
  const tab = value as Record<string, unknown>;
  return (
    typeof tab['surfaceId'] === 'string'
    && tab['surfaceId'].length > 0
    && typeof tab['paneId'] === 'string'
    && tab['paneId'].length > 0
    && typeof tab['url'] === 'string'
    && typeof tab['title'] === 'string'
    && typeof tab['selected'] === 'boolean'
  );
}

export function isBrowserTabsResult(value: unknown): value is BrowserTabsResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  if (result['ok'] === true) {
    switch (result['action']) {
      case 'list':
        return (
          Array.isArray(result['tabs'])
          && result['tabs'].every(isBrowserTabDescriptor)
        );
      case 'new':
        return (
          isBrowserTabDescriptor(result['tab'])
          // #517 external-backend variant: opened in the OS browser, no descriptor.
          || (result['backend'] === 'external'
            && result['opened'] === true
            && typeof result['url'] === 'string')
        );
      case 'select':
        return isBrowserTabDescriptor(result['tab']);
      case 'close':
        return isBrowserTabDescriptor(result['closed']);
      case 'borrow':
        return result['result'] === 'borrowed' && isBrowserTabDescriptor(result['tab']);
      case 'return':
        return (
          typeof result['surfaceId'] === 'string'
          && result['surfaceId'].length > 0
          && typeof result['returned'] === 'boolean'
        );
      default:
        return false;
    }
  }
  if (result['ok'] !== false || !result['error'] || typeof result['error'] !== 'object') {
    return false;
  }
  const error = result['error'] as Record<string, unknown>;
  return (
    typeof error['code'] === 'string'
    && (BROWSER_TABS_ERROR_CODES as readonly string[]).includes(error['code'])
    && typeof error['message'] === 'string'
  );
}
