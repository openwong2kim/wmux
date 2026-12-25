import { botOfContents } from './botBrowserSession';
import { webContents, type WebContents } from 'electron';
import { randomUUID } from 'crypto';
import { GuestDialogs, type GuestDialogNote } from './guestDialogs';
import { GuestDownloads, type StoppedDownload } from './guestDownloads';
import { createDialogSheets } from './dialogSheets';

export interface CdpTargetInfo {
  surfaceId: string;
  webContentsId: number;
  targetId: string;
  /**
   * Owning workspace id, reported by the renderer at register time (#554).
   * Exposed via browser.cdp.info so the read path (browser_snapshot /
   * browser_evaluate) can scope page selection to the CALLING session's
   * workspace instead of grabbing the first surface globally — which could be
   * another workspace's page. Optional for backward-compat with any caller
   * that registers without it.
   */
  workspaceId?: string;
  /** The bot whose own browser profile the page runs in, as main reads it from
   *  the page's session. A call that names no tab never gets such a tab. */
  botId?: string;
}

// Post-release idle grace before a guest is re-throttled, so back-to-back
// automation ops (screenshot → click → evaluate) don't flap throttling.
// Same bounded-staleness idea as STALE_TRUST_MS in the hook env fast-path.
const LEASE_IDLE_GRACE_MS = 5_000;
// Safety net for RPC-held leases (browser.lease.acquire from the MCP process):
// if the holder dies without releasing, the lease expires on its own. Holders
// of long-running ops renew via browser.lease.renew.
const RPC_LEASE_TTL_MS = 30_000;
// CDP CPU throttling factor for an invisible guest. Dogfood (2026-07-21)
// falsified the design's "setBackgroundThrottling is the single lever"
// premise: Electron keeps a CSS-hidden <webview> guest in the 'visible'
// page-visibility state (its rAF loop keeps pumping at full rate), so
// background timer throttling and Page lifecycle freezing are both inert.
// Emulation.setCPUThrottlingRate works regardless of visibility — measured
// ~5x task-CPU reduction at rate 20 (tasks/s 131→27, rAF 50→22.6).
// setBackgroundThrottling(true) is still applied alongside as belt-and-braces
// for the minimized-window case, where the guest IS considered hidden.
const BACKGROUND_CPU_THROTTLE_RATE = 20;
// Failsafe for in-main per-op leases: a hung CDP command (dogfood repro —
// Page.captureScreenshot never resolves for a display:none guest) would
// otherwise pin its lease forever and permanently exempt the guest from
// lightweight mode. After this bound the lease is force-released; the hung op
// keeps running (it is hung anyway) and may be re-throttled.
const OP_LEASE_FAILSAFE_MS = 60_000;
// Memory relief (#517 slice C): how long a guest must stay continuously
// invisible, unleased and out of grace before its renderer is discarded
// (the renderer unmounts the <webview>, destroying the guest process).
// Env override is for dogfooding/tests only (a 5-minute dwell is impractical
// to exercise live); not a supported user setting.
const DISCARD_AFTER_MS =
  Number(process.env['WMUX_DISCARD_AFTER_MS']) > 0
    ? Number(process.env['WMUX_DISCARD_AFTER_MS'])
    : 5 * 60_000;
// How long ensureAwake() waits for a discarded guest to remount + register
// after the wake signal. Longer than waitForTarget's default 5s because the
// page has to fully reload before dom-ready re-registers it.
const WAKE_TIMEOUT_MS = 15_000;

/**
 * Workspace ownership test for a target or guest (#695).
 *
 * A caller that named no workspace is unscoped and matches everything — that
 * is the pre-#695 contract the pipe still depends on. A caller that named one
 * matches only what it can be *proven* to own: an untagged target is refused
 * rather than assumed, the same rule browser.cdp.info applies to the target
 * list (#591). Ownership is never inferred from being the only candidate.
 */
function ownedBy(ownerWorkspaceId: string | undefined, callerWorkspaceId: string | undefined): boolean {
  if (!callerWorkspaceId) return true;
  return ownerWorkspaceId === callerWorkspaceId;
}

interface GuestState {
  /** Effective visibility reported by the renderer (workspace ∧ window ∧ ¬zoom ∧ selected). */
  visible: boolean;
  /** Ref-count of in-flight automation ops touching this surface. */
  leases: number;
  /** Idle-grace timer armed when leases drop to 0. */
  idleTimer: NodeJS.Timeout | null;
  /** True while inside the post-release idle grace window. */
  inGrace: boolean;
  /** Last throttle decision actually applied (for transition logging). */
  appliedThrottle?: boolean;
  /** Lease generation — bumped when unregister() zeroes the lease count, so a
   *  stale release from a pre-unregister op cannot decrement a replacement
   *  guest's fresh leases (CodeRabbit, PR #528). */
  gen: number;
  /** Renderer discarded this guest's <webview> to free memory (#517 slice C).
   *  Cleared when the surface re-registers. */
  discarded: boolean;
  /** Dwell timer armed while the guest is throttle-eligible; fires a discard. */
  discardTimer: NodeJS.Timeout | null;
  /** Owning workspace, mirrored from the last register() that reported one
   *  (#695). It lives here rather than only on the session because a discarded
   *  guest has no session, and ensureAwake() must still be able to tell whether
   *  the surface it is about to wake belongs to the caller. */
  workspaceId?: string;
  /** CdpTargetInfo.botId, kept while the tab sleeps. */
  botId?: string;
}

export class WebviewCdpManager {
  private sessions = new Map<string, CdpTargetInfo>();
  private waiters = new Map<string, Array<(target: CdpTargetInfo) => void>>();
  private cdpPort: number;
  // Lightweight mode (#517): when ON, a guest that is effectively invisible
  // and not under automation is background-throttled (CPU relief only — the
  // renderer stays resident; this is NOT a memory mode).
  private lightweightMode = false;
  // Memory relief (#517 slice C, default OFF): when ON — and only alongside
  // lightweight mode — a guest that stays throttle-eligible for
  // DISCARD_AFTER_MS is discarded: main signals the renderer, which unmounts
  // the <webview> (destroying the guest renderer process and freeing its
  // memory) and shows a placeholder. The page reloads on wake.
  private discardMode = false;
  // Renderer signalling hooks, injected by main/index.ts.
  private onDiscard?: (surfaceId: string) => void;
  private onWake?: (surfaceId: string) => void;
  // In-flight wake promises, keyed by surfaceId — concurrent automation
  // targeting the same discarded surface must share ONE wake (a duplicate
  // browser:wake would remount/reload the page twice) (GLM review).
  private waking = new Map<string, Promise<CdpTargetInfo | null>>();
  // Keyed by surfaceId; survives register/unregister so a visibility signal
  // that arrives before register() still applies.
  private guestState = new Map<string, GuestState>();
  // RPC-held leases (token → expiry timer + surfaceId), for automation that
  // drives the guest outside main (Playwright in the MCP process).
  private rpcLeases = new Map<string, { surfaceId: string; gen: number; timer: NodeJS.Timeout; download: boolean; endStep?: () => void }>();
  // RPC leases the user ended from the browser pane (Stop / Take over), kept
  // for one TTL so the holder's next renew learns why instead of "unknown".
  private revokedRpcLeases = new Map<string, { error: Error; timer: NodeJS.Timeout }>();
  // Renew calls parked until their lease is revoked or released (watchRpcLease).
  private rpcLeaseWatchers = new Map<string, Set<() => void>>();
  // Told the surface's lease count whenever it changes: the "agent is driving"
  // marker is driven from it (BrowserAgentControl).
  private leaseObserver?: (surfaceId: string, leases: number) => void;
  // Told every change of a surface's effective visibility: the phone's live
  // browser stream reports a pane hidden from it (PhoneBrowserStream).
  private visibilityObservers = new Set<(surfaceId: string, visible: boolean) => void>();
  // Optional hook so a CDP event-capture layer (BrowserCaptureManager, #106) can
  // tear down its debugger listeners when a surface is unregistered — manual
  // wc.debugger.detach() does not remove EventEmitter listeners, and may not
  // fire the debugger 'detach' event, so we notify explicitly.
  private captureCleanup?: (webContentsId: number) => void;
  // Symmetric hook: start capture the moment a guest registers (#1081).
  // BrowserPanel registers on did-attach — before the page has loaded — so this
  // is the earliest point at which anything the page says can be heard.
  private captureAttach?: (webContentsId: number) => void;

  constructor(cdpPort = 18800) {
    this.cdpPort = cdpPort;
  }

  /** Register the callback told every change of a surface's lease count. */
  setLeaseObserver(fn: (surfaceId: string, leases: number) => void): void {
    this.leaseObserver = fn;
  }

  private downloadHooks: { personHas: (surfaceId: string) => boolean; stopped: (surfaceId: string | undefined, webContentsId: number, download: StoppedDownload) => void } | null = null;

  /** Who has a tab, and where a stopped download of an agent's is told. */
  setDownloadHooks(hooks: NonNullable<WebviewCdpManager['downloadHooks']>): void {
    this.downloadHooks = hooks;
  }

  /** A bot's own tab is not in it: its session refuses every download. */
  private readonly downloads = new GuestDownloads({
    tabOf: (page) => [...this.sessions.values()].find((s) => s.webContentsId === page.id && !s.botId)?.surfaceId,
    askedFor: (surfaceId) => [...this.rpcLeases.values()].some((l) => l.surfaceId === surfaceId && l.download),
    personHas: (surfaceId) => this.downloadHooks?.personHas(surfaceId) ?? false,
    stopped: (surfaceId, page, download) => this.downloadHooks?.stopped(surfaceId, page.id, download),
  });

  /** Before a page of the in-app browser loads anything (guestDownloads.ts). */
  watchDownloads(page: WebContents): void {
    this.downloads.watchPage(page);
  }

  /** Before a tab is opened at `url` for an agent, or `surfaceId` taken there;
   *  the answer takes it back. */
  noteAgentOpening(url: string, surfaceId?: string): () => void {
    return this.downloads.noteOpening(url, surfaceId);
  }

  /** A step of an agent's that can begin a download; call the answer at its end. */
  beginAgentStep(surfaceId: string): () => void {
    return this.downloads.beginStep(surfaceId);
  }

  personActs(surfaceId: string): void {
    this.downloads.personActs(surfaceId);
  }

  private notifyLeases(surfaceId: string, leases: number): void {
    try {
      this.leaseObserver?.(surfaceId, leases);
    } catch {
      // the marker is best-effort; lease bookkeeping must not depend on it
    }
  }

  /** Register a callback invoked with the webContentsId on every unregister. */
  setCaptureCleanup(fn: (webContentsId: number) => void): void {
    this.captureCleanup = fn;
  }

  /** Register a callback invoked with the webContentsId on every register. */
  setCaptureAttach(fn: (webContentsId: number) => void): void {
    this.captureAttach = fn;
  }

  private dialogNoteSink: ((webContentsId: number, note: GuestDialogNote) => void) | null = null;

  /** Where an answered dialog is reported, for the next tool result. */
  setDialogNoteSink(fn: (webContentsId: number, note: GuestDialogNote) => void): void {
    this.dialogNoteSink = fn;
  }

  private readonly dialogs = new GuestDialogs({
    answer: async (surfaceId, accept, text) => {
      const session = this.sessions.get(surfaceId);
      const wc = session && webContents.fromId(session.webContentsId);
      if (!wc || wc.isDestroyed()) return;
      await wc.debugger.sendCommand('Page.handleJavaScriptDialog', {
        accept,
        ...(text !== undefined && { promptText: text }),
      });
    },
    note: (surfaceId, note) => {
      const session = this.sessions.get(surfaceId);
      if (session) this.dialogNoteSink?.(session.webContentsId, note);
    },
    sheets: this.guestSheets(),
  });

  private guestSheets() {
    const sheets = createDialogSheets();
    return {
      trackOpening: (surfaceId: string, message: string, type: string) => {
        const session = this.sessions.get(surfaceId);
        sheets.trackOpening(surfaceId, session ? webContents.fromId(session.webContentsId) : undefined, message, type);
      },
      closeIfStale: (surfaceId: string) => sheets.closeIfStale(surfaceId),
      forget: (surfaceId: string) => sheets.forget(surfaceId),
    };
  }

  private readonly dialogHookedGuests = new WeakSet<object>();

  private onGuestDebuggerMessage(webContentsId: number, method: string, params?: Record<string, unknown>): void {
    if (method !== 'Page.javascriptDialogOpening' && method !== 'Page.javascriptDialogClosed') return;
    const surfaceId = [...this.sessions.values()].find((s) => s.webContentsId === webContentsId)?.surfaceId;
    if (!surfaceId) return;
    if (method === 'Page.javascriptDialogClosed') {
      this.dialogs.closed(surfaceId);
      return;
    }
    const driven = (this.guestState.get(surfaceId)?.leases ?? 0) > 0;
    this.dialogs.opening(surfaceId, String(params?.type ?? 'alert'), String(params?.message ?? ''), driven);
  }

  /** browser_dialog: the answer for the next dialog one of the agent's inputs raises here. */
  armDialog(surfaceId: string, accept: boolean, text?: string): void {
    this.dialogs.arm(surfaceId, accept, text);
  }

  /** Mark an input dispatch in flight on this surface. Returns the closer. */
  beginDialogDispatch(surfaceId: string): () => void {
    return this.dialogs.beginDispatch(surfaceId);
  }

  async register(surfaceId: string, webContentsId: number, workspaceId?: string): Promise<void> {
    // Same-guest re-registration (codex P2, PR #528): BrowserPanel re-calls
    // register() on every dom-ready, so a hidden navigation/reload would
    // otherwise round-trip through unregister() — zeroing lease counts and
    // invalidating tokens held by an in-flight op. Only a DIFFERENT guest
    // replacing this surface goes through the full unregister.
    const prev = this.sessions.get(surfaceId);
    const sameGuestReregister = prev?.webContentsId === webContentsId;
    if (prev && !sameGuestReregister) {
      this.unregister(surfaceId);
    }

    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) {
      console.warn(`[WebviewCdpManager] webContents ${webContentsId} not found or destroyed`);
      return;
    }

    try {
      wc.debugger.attach('1.3');
    } catch (err) {
      // Electron's message is "Debugger is already attached to the target" —
      // the old guard matched "Already attached", which never hit, so an
      // already-attached guest aborted registration entirely (observed live:
      // the wake path left the surface permanently unregistered). Match
      // case-insensitively on the stable part of the message.
      if (!/already attached/i.test(String(err))) {
        console.error(`[WebviewCdpManager] debugger.attach failed:`, err);
        return;
      }
    }

    // Emulate focus so a background surface (the browser panel is rendered
    // display:none when not foregrounded) still behaves focused for input,
    // accessibility, and document.hasFocus(). Without this, key events dispatched
    // into an unfocused guest can be dropped before reaching the focused node
    // (issue #353). Best-effort — non-fatal if the domain rejects the command.
    try {
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (err) {
      console.warn(`[WebviewCdpManager] setFocusEmulationEnabled failed:`, err);
    }
    // Keep a background guest running full-speed by default: background
    // timer/rAF throttling otherwise stalls background screenshots and
    // evaluate-driven flows (#353). Lightweight mode (#517) re-applies
    // throttling below via recomputeThrottle() only when the guest is
    // effectively invisible AND no automation lease is held.
    try {
      wc.setBackgroundThrottling(false);
    } catch (err) {
      console.warn(`[WebviewCdpManager] setBackgroundThrottling failed:`, err);
    }

    // One listener per guest however often it re-registers: an unregister
    // detaches the debugger but keeps its listeners. Capture enables the Page
    // domain too, but it can fail or still be starting, and a dialog nobody
    // hears blocks the agent.
    if (!this.dialogHookedGuests.has(wc)) {
      this.dialogHookedGuests.add(wc);
      wc.debugger.on('message', (_event, method, params) => this.onGuestDebuggerMessage(webContentsId, method, params));
    }
    try {
      await wc.debugger.sendCommand('Page.enable');
    } catch (err) {
      console.warn(`[WebviewCdpManager] Page.enable failed:`, err);
    }

    let targetId = `wc-${webContentsId}`;
    try {
      const { targetInfo } = await wc.debugger.sendCommand('Target.getTargetInfo');
      if (targetInfo?.targetId) targetId = targetInfo.targetId;
    } catch (err) {
      console.warn(`[WebviewCdpManager] Target.getTargetInfo failed, using fallback:`, err);
    }

    // Preserve a previously-known workspaceId across a same-guest re-register
    // (BrowserPanel re-calls register() on every dom-ready) so a call that
    // happens to omit the id can never blank out the surface's owner (#554).
    const info: CdpTargetInfo = {
      surfaceId,
      webContentsId,
      targetId,
      workspaceId: workspaceId ?? prev?.workspaceId,
      botId: botOfContents(wc),
    };
    this.sessions.set(surfaceId, info);

    // Same-guest re-registration keeps the existing destroyed listener —
    // adding another would fire unregister twice.
    if (!sameGuestReregister) {
      // Left alone, a page's beforeunload cancels the navigation with no prompt:
      // the person is stuck on the page with no explanation, and an agent's
      // navigation is silently undone. Asking would take a synchronous dialog
      // (this event's answer can't wait), which freezes the main process and
      // every terminal with it, on a page's say-so. So leaving always wins.
      wc.on('will-prevent-unload', (event) => event.preventDefault());
      wc.on('destroyed', () => {
        // Stale-destroyed guard: a replacement guest may have re-registered
        // under the same surfaceId. Only unregister if WE are still current.
        if (this.sessions.get(surfaceId)?.webContentsId === webContentsId) {
          this.unregister(surfaceId);
        }
      });
      try {
        this.downloads.watch(surfaceId, wc);
      } catch (err) {
        console.warn('[WebviewCdpManager] downloads are not watched:', err);
      }
      // A crashed page's dialog never reports closing: let go of its box.
      wc.on('render-process-gone', () => {
        if (this.sessions.get(surfaceId)?.webContentsId === webContentsId) this.dialogs.forget(surfaceId);
      });
    }

    // Fresh-registration grace (codex P2, PR #528): a tool invoked before any
    // target existed runs unleased (lease.acquire returned null) and may have
    // just auto-opened this guest — throttling it the instant it registers
    // would starve that first attach/op. Give a newly registered guest the
    // same idle grace a released lease gets; the renderer's visibility signal
    // and later leases take over from there.
    // Only for a NEW or replaced guest (codex round 4): a same-guest dom-ready
    // re-register fires on every navigation, and re-arming grace there would
    // let a hidden page that reloads periodically stay unthrottled forever.
    const gs = this.ensureGuestState(surfaceId);
    // Remember the owner so a later wake can be scoped (#695). Only ever
    // recorded, never cleared: a legacy re-registration that reports no
    // workspace must not silently downgrade a surface we already know the
    // owner of. A surface belongs to one workspace for its whole life, so
    // there is no case where this goes stale.
    if (workspaceId) gs.workspaceId = workspaceId;
    gs.botId = info.botId;
    // A registration IS the wake: the renderer remounted the webview (wake
    // signal, user click, or surface became visible again).
    gs.discarded = false;
    if (!sameGuestReregister && this.lightweightMode && !gs.visible && gs.leases === 0) {
      gs.inGrace = true;
      if (gs.idleTimer) clearTimeout(gs.idleTimer);
      gs.idleTimer = setTimeout(() => {
        gs.idleTimer = null;
        gs.inGrace = false;
        this.recomputeThrottle(surfaceId);
      }, LEASE_IDLE_GRACE_MS);
      gs.idleTimer.unref?.();
    }

    // Apply lightweight throttling if this guest is already known-invisible.
    this.recomputeThrottle(surfaceId);

    // Start console/network capture now, not when an agent first asks (#1081).
    // Best-effort and non-blocking: a capture failure must never take down the
    // registration that automation depends on.
    try {
      this.captureAttach?.(webContentsId);
    } catch (err) {
      console.warn('[WebviewCdpManager] capture attach failed:', err);
    }

    const pending = this.waiters.get(surfaceId);
    if (pending) {
      // Iterate a copy, and let each waiter remove itself once it settles. A
      // scoped waiter that does not own this registration stays parked instead
      // of being dropped, so it can still be satisfied by a later one it does
      // own — or time out exactly like a surface that never existed (#695).
      for (const resolve of [...pending]) resolve(info);
    }

    console.log(`[WebviewCdpManager] Registered surface=${surfaceId} target=${targetId}`);
  }

  unregister(surfaceId: string): void {
    const session = this.sessions.get(surfaceId);
    if (!session) return;

    // Let the capture layer remove its debugger listeners before we detach.
    try {
      this.captureCleanup?.(session.webContentsId);
    } catch {
      // capture cleanup is best-effort
    }

    try {
      const wc = webContents.fromId(session.webContentsId);
      if (wc && !wc.isDestroyed()) {
        wc.debugger.detach();
      }
    } catch {
      // Already detached or destroyed
    }

    this.sessions.delete(surfaceId);
    this.dialogs.forget(surfaceId);
    // Clear lease bookkeeping for this surface. The visibility flag is kept:
    // the renderer may re-register the same surface (e.g. webview remount) and
    // its last-known effective visibility still applies.
    const gs = this.guestState.get(surfaceId);
    if (gs) {
      if (gs.idleTimer) clearTimeout(gs.idleTimer);
      gs.idleTimer = null;
      if (gs.discardTimer) clearTimeout(gs.discardTimer);
      gs.discardTimer = null;
      // gs.discarded is deliberately NOT cleared here: a discard-driven
      // unmount arrives as webview 'destroyed' → unregister, and the flag is
      // what lets ensureAwake() know the surface can be woken.
      const hadLeases = gs.leases > 0;
      gs.leases = 0;
      gs.inGrace = false;
      // Invalidate outstanding lease handles: an op that acquired before this
      // unregister must not decrement a replacement guest's fresh lease count.
      gs.gen += 1;
      if (hadLeases) this.notifyLeases(surfaceId, 0);
    }
    for (const [token, lease] of this.rpcLeases) {
      if (lease.surfaceId === surfaceId) {
        clearTimeout(lease.timer);
        lease.endStep?.();
        this.rpcLeases.delete(token);
        this.wakeRpcLeaseWatchers(token);
      }
    }
    console.log(`[WebviewCdpManager] Unregistered surface=${surfaceId}`);
  }

  // ── Lightweight mode (#517) ────────────────────────────────────────────

  /** Toggle lightweight mode and immediately recompute EVERY registered guest. */
  setLightweightMode(enabled: boolean): void {
    if (this.lightweightMode === enabled) return;
    this.lightweightMode = enabled;
    console.log(`[WebviewCdpManager] lightweightMode=${enabled}`);
    for (const surfaceId of this.sessions.keys()) {
      this.recomputeThrottle(surfaceId);
    }
  }

  isLightweightMode(): boolean {
    return this.lightweightMode;
  }

  /** Toggle discard (memory-relief) mode and recompute every guest's dwell timer. */
  setDiscardMode(enabled: boolean): void {
    if (this.discardMode === enabled) return;
    this.discardMode = enabled;
    console.log(`[WebviewCdpManager] discardMode=${enabled}`);
    for (const surfaceId of this.sessions.keys()) {
      this.recomputeThrottle(surfaceId);
    }
    if (!enabled) {
      // Cancel pending dwell timers for surfaces without a live session too,
      // and restore already-discarded panes — turning the option off must not
      // leave panes stranded on the placeholder (GLM review).
      for (const [sid, gs] of this.guestState) {
        if (gs.discardTimer) {
          clearTimeout(gs.discardTimer);
          gs.discardTimer = null;
        }
        // Skip a surface ensureAwake() is already waking — it has had its
        // signal, and a second one would ask the renderer to remount twice
        // (CodeRabbit, PR #530).
        if (gs.discarded && !this.waking.has(sid)) {
          try {
            this.onWake?.(sid);
          } catch (err) {
            console.warn(`[WebviewCdpManager] restore-on-disable failed:`, err);
          }
        }
      }
    }
  }

  isDiscardMode(): boolean {
    return this.discardMode;
  }

  /** Wire renderer signalling for discard/wake (main/index.ts). */
  setDiscardHooks(hooks: { onDiscard?: (surfaceId: string) => void; onWake?: (surfaceId: string) => void }): void {
    this.onDiscard = hooks.onDiscard;
    this.onWake = hooks.onWake;
  }

  isDiscarded(surfaceId: string): boolean {
    return this.guestState.get(surfaceId)?.discarded === true;
  }

  /** The newest sleeping tab of a bot's own profile in a workspace. */
  sleepingBotTab(botId: string, workspaceId: string): string | undefined {
    return [...this.guestState].filter(([, gs]) => gs.discarded && gs.botId === botId && gs.workspaceId === workspaceId).pop()?.[0];
  }

  /** A sleeping tab that was closed: nothing is left to wake. Whose it was
   *  stays known, as for a tab closed while awake. */
  forget(surfaceId: string): void {
    this.downloads.forget(surfaceId);
    const gs = this.guestState.get(surfaceId);
    if (gs) gs.discarded = false;
  }

  /** The workspace a known tab was last registered in, asleep or not. */
  workspaceOfTab(surfaceId: string): string | undefined {
    return (this.sessions.get(surfaceId) ?? this.guestState.get(surfaceId))?.workspaceId;
  }

  /** The bot whose own profile a known tab uses, asleep or not. */
  botOfTab(surfaceId: string): string | undefined {
    return (this.sessions.get(surfaceId) ?? this.guestState.get(surfaceId))?.botId;
  }

  /**
   * Resolve a live CDP target, waking a discarded surface first. With no
   * surfaceId, falls back to any live session and then to any discarded
   * surface — mirroring getTarget()'s default-target behavior, so automation
   * that omits surfaceId keeps working after the only browser pane was
   * discarded (codex review P1). Returns null when there is nothing live and
   * nothing to wake, or when the wake reload times out. Concurrent calls for
   * the same surface share one in-flight wake.
   */
  async ensureAwake(surfaceId?: string, workspaceId?: string): Promise<CdpTargetInfo | null> {
    let resolved = surfaceId;
    if (!resolved) {
      const live = this.getTarget(undefined, workspaceId);
      if (live) return live;
      // No live session — wake the first discarded surface the caller owns.
      // Unscoped this would remount somebody else's guest and hand it back:
      // not merely a disclosure, an action taken in another workspace.
      for (const [sid, gs] of this.guestState) {
        if (gs.discarded && !gs.botId && ownedBy(gs.workspaceId, workspaceId)) { resolved = sid; break; }
      }
      if (!resolved) return null;
    }
    const existing = this.sessions.get(resolved);
    if (existing) return ownedBy(existing.workspaceId, workspaceId) ? existing : null;
    const gs = this.guestState.get(resolved);
    if (!gs?.discarded) return null;
    // Explicit surfaceId reaches here too, so the wake is scoped on that path
    // as well — a named foreign surface must not be woken either.
    if (!ownedBy(gs.workspaceId, workspaceId)) return null;
    const inFlight = this.waking.get(resolved);
    // Joining a wake somebody else started does not inherit their scope: the
    // shared promise resolves to whatever registered, so this caller applies
    // its own check to the result.
    if (inFlight) return inFlight.then((t) => (t && ownedBy(t.workspaceId, workspaceId) ? t : null));
    const sid = resolved;
    const wake = (async (): Promise<CdpTargetInfo | null> => {
      console.log(`[WebviewCdpManager] waking discarded surface=${sid}`);
      try {
        this.onWake?.(sid);
      } catch (err) {
        console.warn(`[WebviewCdpManager] wake signal failed:`, err);
        return null;
      }
      try {
        return await this.waitForTarget(sid, WAKE_TIMEOUT_MS);
      } catch {
        console.warn(`[WebviewCdpManager] wake timed out for surface=${sid}`);
        return null;
      }
    })();
    this.waking.set(sid, wake);
    try {
      const woken = await wake;
      // Re-check after the wake, not only before it. Ownership was read off
      // the pre-wake guest state, and the surface re-registers in between —
      // commonly by a legacy path that reports no workspace at all, which
      // would otherwise hand a scoped caller an untagged target that every
      // later getTarget() refuses. The in-flight wake is also shared, so this
      // promise may have been started by an unscoped caller; the scope has to
      // be applied by whoever is receiving, not by whoever started it.
      return woken && ownedBy(woken.workspaceId, workspaceId) ? woken : null;
    } finally {
      this.waking.delete(sid);
    }
  }

  /**
   * Record a surface's effective visibility (workspace ∧ window ∧ ¬zoom ∧
   * selected, computed renderer-side). Accepted before register() so an early
   * signal is not lost.
   */
  setVisibility(surfaceId: string, visible: boolean): void {
    const gs = this.ensureGuestState(surfaceId);
    if (gs.visible === visible) return;
    gs.visible = visible;
    this.recomputeThrottle(surfaceId);
    for (const observer of [...this.visibilityObservers]) {
      try {
        observer(surfaceId, visible);
      } catch {
        // an observer is best-effort; throttling must not depend on it
      }
    }
  }

  /** The surface's last reported effective visibility; true until one arrives (fail open, as above). */
  isVisible(surfaceId: string): boolean {
    return this.guestState.get(surfaceId)?.visible ?? true;
  }

  /** Told every change of any surface's effective visibility; returns the unsubscribe. */
  onVisibility(observer: (surfaceId: string, visible: boolean) => void): () => void {
    this.visibilityObservers.add(observer);
    return () => { this.visibilityObservers.delete(observer); };
  }

  /**
   * Acquire an automation lease: while at least one lease is held, the guest
   * is never throttled regardless of visibility (#353 — background automation
   * must run full-speed). Ref-counted; call releaseAutomationLease exactly
   * once per acquire, passing back the returned generation so a release that
   * straddles an unregister/re-register cycle becomes a no-op instead of
   * decrementing the replacement guest's fresh lease count.
   */
  acquireAutomationLease(surfaceId: string): number {
    const gs = this.ensureGuestState(surfaceId);
    gs.leases += 1;
    if (gs.idleTimer) {
      clearTimeout(gs.idleTimer);
      gs.idleTimer = null;
    }
    gs.inGrace = false;
    this.recomputeThrottle(surfaceId);
    this.notifyLeases(surfaceId, gs.leases);
    this.dialogs.leaseStarted(surfaceId);
    return gs.gen;
  }

  releaseAutomationLease(surfaceId: string, gen?: number): void {
    const gs = this.guestState.get(surfaceId);
    if (!gs || gs.leases === 0) return;
    // Stale handle from before an unregister — the count was already zeroed.
    if (gen !== undefined && gen !== gs.gen) return;
    gs.leases -= 1;
    this.notifyLeases(surfaceId, gs.leases);
    if (gs.leases > 0) return;
    // Idle grace: stay unthrottled briefly so back-to-back ops don't flap.
    gs.inGrace = true;
    if (gs.idleTimer) clearTimeout(gs.idleTimer);
    gs.idleTimer = setTimeout(() => {
      gs.idleTimer = null;
      gs.inGrace = false;
      this.recomputeThrottle(surfaceId);
    }, LEASE_IDLE_GRACE_MS);
    gs.idleTimer.unref?.();
    this.recomputeThrottle(surfaceId);
  }

  /** Convenience wrapper: lease held for the duration of fn, with a failsafe
   *  release so a hung op cannot pin the lease forever (see
   *  OP_LEASE_FAILSAFE_MS). */
  async withAutomationLease<T>(surfaceId: string, fn: () => Promise<T>): Promise<T> {
    const gen = this.acquireAutomationLease(surfaceId);
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      this.releaseAutomationLease(surfaceId, gen);
    };
    const failsafe = setTimeout(() => {
      console.warn(`[WebviewCdpManager] op lease failsafe fired for ${surfaceId} (op hung > ${OP_LEASE_FAILSAFE_MS}ms)`);
      releaseOnce();
    }, OP_LEASE_FAILSAFE_MS);
    failsafe.unref?.();
    try {
      return await fn();
    } finally {
      clearTimeout(failsafe);
      releaseOnce();
    }
  }

  /**
   * Token-based lease for out-of-process automation (Playwright in the MCP
   * process, via browser.lease.* RPC). TTL-bounded so a dead holder cannot
   * pin a guest unthrottled forever; long ops renew. `download`: a download
   * tool holds it, so the tab's downloads are the ones it asked for. `step`: the
   * tool acts on the page (beginAgentStep).
   */
  acquireRpcLease(surfaceId: string, { download = false, step = false } = {}): string {
    // Bearer capability (codex P2, PR #528): a guessable counter would let any
    // browser.read-capable client release someone else's lease and strip the
    // full-speed exemption from an in-flight hidden-guest op.
    const token = `lease-${randomUUID()}`;
    const gen = this.acquireAutomationLease(surfaceId);
    const timer = setTimeout(() => this.releaseRpcLease(token), RPC_LEASE_TTL_MS);
    timer.unref?.();
    this.rpcLeases.set(token, { surfaceId, gen, timer, download, ...(step && { endStep: this.downloads.beginStep(surfaceId) }) });
    return token;
  }

  renewRpcLease(token: string): boolean {
    const lease = this.rpcLeases.get(token);
    if (!lease) return false;
    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => this.releaseRpcLease(token), RPC_LEASE_TTL_MS);
    lease.timer.unref?.();
    return true;
  }

  releaseRpcLease(token: string): boolean {
    const revoked = this.revokedRpcLeases.get(token);
    if (revoked) {
      clearTimeout(revoked.timer);
      this.revokedRpcLeases.delete(token);
    }
    const lease = this.rpcLeases.get(token);
    if (!lease) return false;
    clearTimeout(lease.timer);
    lease.endStep?.();
    this.rpcLeases.delete(token);
    this.releaseAutomationLease(lease.surfaceId, lease.gen);
    this.wakeRpcLeaseWatchers(token);
    return true;
  }

  /**
   * End every RPC lease held on a surface because the user stopped or took over
   * the agent there. The holder learns `error` from its next renew (or from a
   * renew already parked in watchRpcLease, at once).
   */
  revokeRpcLeases(surfaceId: string, error: Error): number {
    let revoked = 0;
    for (const [token, lease] of [...this.rpcLeases]) {
      if (lease.surfaceId !== surfaceId) continue;
      clearTimeout(lease.timer);
      lease.endStep?.();
      this.rpcLeases.delete(token);
      this.releaseAutomationLease(lease.surfaceId, lease.gen);
      const timer = setTimeout(() => this.revokedRpcLeases.delete(token), RPC_LEASE_TTL_MS);
      timer.unref?.();
      this.revokedRpcLeases.set(token, { error, timer });
      this.wakeRpcLeaseWatchers(token);
      revoked += 1;
    }
    return revoked;
  }

  /** Why the user ended this lease, when they did. */
  rpcLeaseRevocation(token: string): Error | undefined {
    return this.revokedRpcLeases.get(token)?.error;
  }

  /**
   * Resolve when the lease is revoked or released, or after `waitMs` —
   * whichever comes first; at once when the token is not a live lease. Lets the
   * holder park one renew call instead of polling, and learn of a Stop at once.
   */
  watchRpcLease(token: string, waitMs: number): Promise<void> {
    if (!this.rpcLeases.has(token)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let set = this.rpcLeaseWatchers.get(token);
      if (!set) {
        set = new Set();
        this.rpcLeaseWatchers.set(token, set);
      }
      const watchers = set;
      const done = () => {
        clearTimeout(timer);
        watchers.delete(done);
        if (watchers.size === 0 && this.rpcLeaseWatchers.get(token) === watchers) {
          this.rpcLeaseWatchers.delete(token);
        }
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref?.();
      watchers.add(done);
    });
  }

  private wakeRpcLeaseWatchers(token: string): void {
    const set = this.rpcLeaseWatchers.get(token);
    if (!set) return;
    for (const done of [...set]) done();
  }

  /** Stop the guest's in-flight navigation or load (the user pressed Stop). */
  stopLoading(surfaceId: string): boolean {
    const session = this.sessions.get(surfaceId);
    if (!session) return false;
    const wc = webContents.fromId(session.webContentsId);
    if (!wc || wc.isDestroyed()) return false;
    try {
      wc.stop();
      return true;
    } catch {
      return false;
    }
  }

  private ensureGuestState(surfaceId: string): GuestState {
    let gs = this.guestState.get(surfaceId);
    if (!gs) {
      // Unknown surfaces default to visible — fail open (never throttle a
      // guest we have no visibility signal for).
      gs = { visible: true, leases: 0, idleTimer: null, inGrace: false, gen: 0, discarded: false, discardTimer: null };
      this.guestState.set(surfaceId, gs);
    }
    return gs;
  }

  /**
   * The single decision point: throttled ⇔ lightweight && !visible &&
   * leases===0 && !inGrace. Applied only to registered guests; a visibility
   * change for a not-yet-registered surface is applied on register().
   */
  private recomputeThrottle(surfaceId: string): void {
    const session = this.sessions.get(surfaceId);
    if (!session) return;
    const wc = webContents.fromId(session.webContentsId);
    if (!wc || wc.isDestroyed()) return;
    const gs = this.ensureGuestState(surfaceId);
    const throttled =
      this.lightweightMode && !gs.visible && gs.leases === 0 && !gs.inGrace;
    if (gs.appliedThrottle !== throttled) {
      gs.appliedThrottle = throttled;
      console.log(
        `[WebviewCdpManager] throttle ${surfaceId}: ${throttled} ` +
        `(lw=${this.lightweightMode} visible=${gs.visible} leases=${gs.leases} grace=${gs.inGrace})`,
      );
    }
    try {
      wc.setBackgroundThrottling(throttled);
    } catch (err) {
      console.warn(`[WebviewCdpManager] recomputeThrottle failed:`, err);
    }
    // Primary CPU lever (see BACKGROUND_CPU_THROTTLE_RATE). Best-effort and
    // fire-and-forget: a failed CDP command must never break visibility/lease
    // bookkeeping, and rate 1 restores full speed.
    try {
      wc.debugger
        .sendCommand('Emulation.setCPUThrottlingRate', {
          rate: throttled ? BACKGROUND_CPU_THROTTLE_RATE : 1,
        })
        .catch((err) => {
          console.warn(`[WebviewCdpManager] setCPUThrottlingRate failed:`, err);
        });
    } catch (err) {
      console.warn(`[WebviewCdpManager] setCPUThrottlingRate failed:`, err);
    }

    // Memory relief (#517 slice C): a guest that stays throttled long enough
    // is discarded. The dwell timer arms exactly when the throttle condition
    // holds (and discard mode is on) and is cancelled the moment it stops
    // holding — visibility, a lease, grace or a mode flip all reset the dwell.
    const discardEligible = throttled && this.discardMode && !gs.discarded;
    if (discardEligible && !gs.discardTimer) {
      gs.discardTimer = setTimeout(() => {
        gs.discardTimer = null;
        this.fireDiscard(surfaceId);
      }, DISCARD_AFTER_MS);
      gs.discardTimer.unref?.();
    } else if (!discardEligible && gs.discardTimer) {
      clearTimeout(gs.discardTimer);
      gs.discardTimer = null;
    }
  }

  /** Dwell timer fired — re-check conditions and signal the renderer. */
  private fireDiscard(surfaceId: string): void {
    const session = this.sessions.get(surfaceId);
    if (!session) return;
    const gs = this.guestState.get(surfaceId);
    if (!gs) return;
    const stillEligible =
      this.discardMode && this.lightweightMode &&
      !gs.visible && gs.leases === 0 && !gs.inGrace && !gs.discarded;
    if (!stillEligible) return;
    const wc = webContents.fromId(session.webContentsId);
    if (!wc || wc.isDestroyed()) return;
    // Never discard a guest that is playing audio (background music/calls
    // are a deliberate use of a hidden browser pane). Re-arm and try later.
    try {
      if (wc.isCurrentlyAudible()) {
        gs.discardTimer = setTimeout(() => {
          gs.discardTimer = null;
          this.fireDiscard(surfaceId);
        }, DISCARD_AFTER_MS);
        gs.discardTimer.unref?.();
        return;
      }
    } catch { /* audible check is best-effort */ }
    gs.discarded = true;
    console.log(`[WebviewCdpManager] discarding surface=${surfaceId}`);
    // Retire the session SYNCHRONOUSLY, before the renderer signal. The
    // actual <webview> unmount is an async renderer round-trip; if the
    // session stayed published during that window, getTarget()/the leased RPC
    // wrapper would hand automation a target that the already-queued unmount
    // is about to destroy mid-op (3-way review consensus). With the session
    // gone first, that automation resolves no target and takes the
    // ensureAwake path instead — and IPC ordering guarantees the renderer
    // sees discard before the wake, so it unmounts then remounts cleanly.
    this.unregister(surfaceId);
    try {
      this.onDiscard?.(surfaceId);
    } catch (err) {
      console.warn(`[WebviewCdpManager] discard signal failed:`, err);
      gs.discarded = false;
    }
  }

  /**
   * Resolve a live CDP target.
   *
   * `workspaceId` is the caller's own workspace, when it can prove one (#695).
   * Naming it restricts every branch below to targets that provably belong to
   * it — including the explicit-surfaceId branch, since a surface id from
   * another workspace is exactly the thing a scoped caller must not reach.
   * Omitting it keeps the historical unscoped behavior, which is what the
   * first-party pipe and single-workspace setups rely on.
   */
  getTarget(surfaceId?: string, workspaceId?: string): CdpTargetInfo | null {
    if (surfaceId) {
      const session = this.sessions.get(surfaceId) ?? null;
      return session && ownedBy(session.workspaceId, workspaceId) ? session : null;
    }
    // Not "the first session" any more when a scope is named: the first
    // session in the process routinely belongs to somebody else.
    for (const session of this.sessions.values()) {
      if (!session.botId && ownedBy(session.workspaceId, workspaceId)) return session;
    }
    return null;
  }

  /**
   * Wait for a surface's CDP target.
   *
   * `workspaceId` makes the wait itself scoped (#695): the promise settles only
   * on a target the caller owns. That matters more than post-checking the
   * result. A caller that waits unscoped and refuses afterwards still leaks the
   * distinction — a live foreign surface answers instantly while a
   * non-existent one costs the full timeout, so the latency alone says "that
   * surface exists, just not for you". Waiting for *your* target makes the two
   * cases identical in message and in timing.
   */
  waitForTarget(surfaceId: string, timeoutMs = 5000, workspaceId?: string): Promise<CdpTargetInfo> {
    const existing = this.sessions.get(surfaceId);
    if (existing && ownedBy(existing.workspaceId, workspaceId)) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.waiters.get(surfaceId);
        if (pending) {
          const idx = pending.indexOf(wrappedResolve);
          if (idx >= 0) pending.splice(idx, 1);
          if (pending.length === 0) this.waiters.delete(surfaceId);
        }
        reject(new Error(`timeout waiting for CDP target: ${surfaceId}`));
      }, timeoutMs);

      const wrappedResolve = (target: CdpTargetInfo) => {
        // A registration this caller does not own is not the one it is waiting
        // for. Stay parked rather than resolving: the surface can still
        // re-register as ours before the timeout, and settling here would hand
        // back a foreign target — or, if we merely rejected, restore the
        // timing tell this scope exists to remove.
        if (!ownedBy(target.workspaceId, workspaceId)) return;
        clearTimeout(timer);
        const pending = this.waiters.get(surfaceId);
        if (pending) {
          const idx = pending.indexOf(wrappedResolve);
          if (idx >= 0) pending.splice(idx, 1);
          if (pending.length === 0) this.waiters.delete(surfaceId);
        }
        resolve(target);
      };

      if (!this.waiters.has(surfaceId)) {
        this.waiters.set(surfaceId, []);
      }
      this.waiters.get(surfaceId)!.push(wrappedResolve);
    });
  }

  /** Enable the endpoint only after startup verifies this instance's target. */
  private cdpFailureReason = 'CDP is disabled or ownership verification is pending';

  setCdpFailureReason(reason: string): void { this.cdpFailureReason = reason; }
  getCdpFailureReason(): string { return this.cdpFailureReason; }

  setCdpPort(port: number): void {
    this.cdpPort = port;
    this.cdpFailureReason = '';
  }

  /** The user turned CDP off. No port alone doesn't mean that: it may still be verifying. */
  private cdpDisabled = false;

  setCdpDisabled(disabled: boolean): void { this.cdpDisabled = disabled; }
  isCdpDisabled(): boolean { return this.cdpDisabled; }

  getCdpPort(): number {
    return this.cdpPort;
  }

  listTargets(): CdpTargetInfo[] {
    return [...this.sessions.values()];
  }

  disposeAll(): void {
    for (const surfaceId of [...this.sessions.keys()]) {
      this.unregister(surfaceId);
    }
    this.waiters.clear();
    for (const lease of this.rpcLeases.values()) clearTimeout(lease.timer);
    this.rpcLeases.clear();
    for (const gs of this.guestState.values()) {
      if (gs.idleTimer) clearTimeout(gs.idleTimer);
      if (gs.discardTimer) clearTimeout(gs.discardTimer);
    }
    this.guestState.clear();
  }
}
