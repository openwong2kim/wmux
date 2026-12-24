import type { BrowserWindow, WebContents } from 'electron';
import { browserHelpOrigin } from '../../../shared/phoneBrowserHelp';
import { Notification, nativeImage, shell, webContents } from 'electron';
import type { RpcRouter } from '../RpcRouter';
import { sendToRenderer } from './_bridge';
import { noteChromeProfileUse } from '../../browser-session/profileFallback';
import { logNotificationFailure } from '../../notification/notificationFailure';
import { osToastsAllowed } from '../../notification/osToastGate';
import { IPC } from '../../../shared/constants';
import { HelpAlreadyPendingError, HelpRequests } from '../../browser-session/HelpRequests';
import { paymentPageOf } from '../../browser-session/paymentPage';
import { noteOwnerActedInTab, noteOwnerLeftTab, noteWorkerTypedPassword } from '../../browser-session/BotBrowserState';
import { runsInPartition } from '../../browser-session/botBrowserSession';
import type { BrowserWorkerGrant } from '../../../shared/botBrowser';
import { grantCovers } from '../../browser-session/dangerousActionConsent';
import { FrameTarget, FrameWorlds, evaluateInFrame, listChildFrames, type CdpSend, type Point as FramePoint } from '../../browser-session/frameAccess';
import { buildDomSnapshotExpression, readDomSnapshotPayload } from '../../../mcp/playwright/dom-intelligence';
import type { RefDescriptor } from '../../../mcp/playwright/refDescriptors';
import { RPC_FRAME_CAP, isFrameGoneError, type RpcFrameAnswer } from '../../../mcp/playwright/rpcFrames';
import {
  BROWSER_HELP_MAX_TIMEOUT_MS,
  BROWSER_HELP_PAYMENT_PROMPT,
  buildHelpHighlightExpression,
  buildHelpProbeExpression,
  buildHelpUnhighlightExpression,
  isHelpRef,
  type BrowserHelpCompletion,
  type BrowserHelpProbe,
} from '../../../shared/browserHelp';
import {
  ProfileManager,
  isSelectableBrowserProfile,
  validateBrowserProfileName,
} from '../../browser-session/ProfileManager';
import { PortAllocator } from '../../browser-session/PortAllocator';
import { getActionCacheStore } from '../../browser-session/ActionCacheStore';
import { getPromotedSkillStore } from '../../browser-session/PromotedSkillStore';
import { getSiteMemoryStore } from '../../browser-session/SiteMemoryStore';
import { getSiteGuideStore } from '../../browser-session/SiteGuideStore';
import { SITE_GUIDE_MAX_URL_CHARS } from '../../../shared/browserGuides/siteGuides';
import {
  buildFailureEntry,
  buildNoteEntry,
} from '../../../shared/browserMemory/siteMemory';
import {
  buildPromotedRecord,
  promoteBlockedReason,
  recordPromotedRun,
  toPromotedSlug,
} from '../../../shared/browserReplay/promotedSkill';
import { normalizeUrlKey, stepsFingerprint } from '../../../shared/browserReplay/actionTrace';
import { HumanBehavior } from '../../browser-session/HumanBehavior';
import { surfaceOpeners, type OpenerCaller } from '../../browser-session/SurfaceOpeners';
import { resolvePaneForPty } from '../../workspace/ptyOwnership';
import { PANE_PROFILE_UNRESOLVED_CODE, type ChromePaneBindings } from '../../../shared/chromePaneBinding';
import {
  NEEDS_CONSENT_CODE,
  policyDeniedMessage,
  type BrowserPolicyAuthorization,
  type PanePolicy,
  type PanePolicyDecision,
} from '../../../shared/browserPolicy';
import { compileHostPolicy, navigationVerdict, type NavigationVerdict } from '../../../shared/browserHostPolicy';
import type { BrowserPolicyStore } from '../../browser-session/BrowserPolicyStore';
import { getProfileNamespaceStore } from '../../browser-session/ProfileNamespaceStore';
import {
  isIdentityRunPty,
  liveRunIdentity,
  panePolicyFingerprint,
  noteRunBrowserRefusal,
  setBrowserIdentitySources,
  type LiveRunIdentity,
} from '../../automation/runIdentity';
import { approachPath, defaultStartPoint, type Point } from '../../../shared/pointerPath';
import {
  dispatchTouchDrag,
  dispatchTouchTap,
  type TouchSender,
} from '../../../shared/touchInput';

/**
 * The physical half of the device preset currently emulated on a WebContents.
 *
 * `Emulation.setDeviceMetricsOverride` replaces the whole override, so any
 * later command that sends only a width and a height — browser.resize — would
 * drop the preset's pixel ratio and mobile flag while its UA and touch points
 * stayed behind. Keyed weakly: a closed WebContents takes its entry with it.
 */
const activePreset = new WeakMap<
  WebContents,
  {
    deviceScaleFactor: number;
    mobile: boolean;
    /** Whether the preset gave the page a touchscreen — see `touchSenderFor`. */
    hasTouch: boolean;
    screenWidth?: number;
    screenHeight?: number;
    /** The view drawn this many times larger than the layout (CDP `scale`): a phone layout filling a wider pane. */
    scale?: number;
    /** Set by the phone stream's own fill (PhoneBrowser.ts `viewport` with `fill`): the stream adopts only a preset carrying it. */
    fill?: true;
  }
>();

/**
 * The viewport a WebContents had before a device preset replaced it (#1357).
 *
 * `device: null` cleared the metrics override but said nothing about the size,
 * so a caller who had gone to a phone preset was left to guess the desktop
 * dimensions back. Remembering them here is what lets the reset restore the
 * viewport in the same call.
 */
const prePresetViewport = new WeakMap<WebContents, { width: number; height: number }>();

/** What the page reports about its own viewport, pixel ratio and touch points. */
const DEVICE_PROBE_EXPRESSION =
  '({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio,'
  + ' touch: navigator.maxTouchPoints })';
import { refererFor } from '../../../shared/referer';
import { buildUserAgentOverride } from '../../../shared/uaMetadata';
import { PRIVATE_BROWSER_PARTITION } from '../../../shared/privateBrowser';
import { WebviewCdpManager } from '../../browser-session/WebviewCdpManager';
import { BrowserCaptureManager } from '../../browser-session/BrowserCaptureManager';
import { leadsToThisComputer, validateResolvedNavigationUrl } from '../../security/navigationPolicy';
import { navigationPolicyOptions, type NavigationPolicyOptions } from '../../../shared/types';
import { isPasteKey, parsePageKey } from './cdpKeys';
import { addressWithoutQuery, botPagesSupported } from '../../../shared/botPages';
import { asksWhatIsTyped, maskedWorldsOf, NO_PICTURE, personActs, readsMasked, sleepsMasked, withoutTypedAddress } from '../../browser-session/maskedReads';
import { frameSessionsOf, insertPageText, pressPageKey, type TypingPage } from '../../browser-session/pageTyping';
import {
  BROWSER_TABS_ACTIONS,
  BROWSER_TABS_SCOPES,
  DEFAULT_BROWSER_TABS_SCOPE,
  isBrowserTabsScope,
  browserTabsError,
  type BrowserTabsAction,
} from '../../../shared/browserTabs';
import {
  EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE,
  CHROME_BACKEND_RPC_UNSUPPORTED_MESSAGE,
  type ExternalOpenResult,
} from '../../../shared/browserBackend';
import { isHostedCaller, type RpcContext, type RpcMethod } from '../../../shared/rpc';
import type {
  BrowserScopeShadowInput,
  BrowserScopeShadowReason,
} from '../../audit/shadowRejectionLog';
import type { BrowserBackendStore } from '../../browser-session/BrowserBackendStore';
import { closeRelayClients, relayAdmissionRefusal, relaySweepMark, relaySweptSince, revokeRelayTokens, type ChromeBackendClient, type ChromeLauncherRegistry } from '../../browser-session/ChromeLauncher';
import type { CallerIdentity } from '../../browser-session/CdpPipeMux';
import { isLiveChromeReachable } from '../../browser-session/LiveChromeClient';
import {
  agentWindowScopeMessage,
  DEFAULT_LIVE_WRITE_SCOPE,
  LIVE_WRITE_RPC_METHODS,
  type BorrowApprovalOutcome,
  type BorrowApprovalRequester,
  type LiveTabOwner,
} from '../../../shared/liveWriteScope';
import type { EnforcementMode } from '../../mcp/enforcementMode';
import { isFirstPartyClient } from '../../mcp/firstParty';
import { isLocalExternalWireContext } from '../../mcp/rpcProvenance';
import { paneOfPeer } from './peerPidShadow';
import type { BrowserAgentControl } from '../../browser-session/BrowserAgentControl';
import { heldBrowserSurfaceRefusal } from './surface.rpc';
import { agentControlRefusal } from '../../../shared/browserAgentControl';
import { getWmuxDir } from '../../../daemon/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { topWorld } from '../../phone/PhoneBrowserFocus';
import {
  DEFAULT_FILE_INPUT_SELECTOR,
  UPLOAD_MAX_TIMEOUT_MS,
  checkUploadPath,
  uploadLookupExpression,
  uploadRootIn,
  type UploadPathRefusal,
} from '../../../shared/browserUpload';
import { withDeadline } from '../../pty/portWatch';
import { LABEL_PRESS_JS } from '../../../shared/labelPress';

type GetWindow = () => BrowserWindow | null;

/** What main wires in for protected browser panes. */
export interface BrowserPolicyWiring {
  store: Pick<BrowserPolicyStore, 'hasAnyHistory' | 'workspaceHasHistory' | 'decisionFor' | 'entryFor'>
    & Partial<Pick<BrowserPolicyStore, 'onChange' | 'epoch' | 'grantsFor'>>;
  /** paneId → its exclusive Chrome profile binding (ChromeProfileStore). */
  paneBindings: () => ChromePaneBindings;
  /** Receives the caller-protection check below, for callers outside browser.* (computer use). */
  exposeCallerProtection?: (check: CallerBrowserProtection) => void;
}

/**
 * Whether the calling pane's agent may act outside the browser lane on its
 * desktop: null when it may, otherwise why not. Answered by the same gate every
 * browser.* call passes — a protected caller, a pane the gate refuses, and a
 * caller it cannot identify while any pane is protected all get a reason.
 */
export type CallerBrowserProtection = (method: string, ctx: RpcContext | undefined) => Promise<string | null>;

/** Token-addressed lease bookkeeping: no caller scope, nothing to decide. */
const PROTECTED_GATE_EXEMPT: ReadonlySet<string> = new Set([
  'browser.lease.renew',
  'browser.lease.release',
  // An app-wide setting the MCP preflight reads before it knows any pane; no
  // page is reached and nothing is pane-specific.
  'browser.navigationPolicy.get',
]);

/** Most files one upload may set, and the longest selector it takes. */
const UPLOAD_MAX_FILES = 64;
const UPLOAD_MAX_SELECTOR_CHARS = 2048;

/** How long the page may take to take the files: the default, and the cap. */
const UPLOAD_DEFAULT_TIMEOUT_MS = 120_000;

/** The isolated world the file input is looked up in. */
const UPLOAD_WORLD = 'wmux-upload';

/** Why main will not hand a path to the page, worded for the RPC caller. */
function uploadRefusalText(input: unknown, refusal: UploadPathRefusal): string {
  const shown = typeof input === 'string' ? JSON.stringify(input) : 'a path';
  switch (refusal.reason) {
    case 'empty':
      return 'empty path';
    case 'aliased':
      return `${shown} has a name Windows opens as a different file`;
    case 'missing':
      return `${shown} does not exist`;
    case 'not-a-file':
      return `${shown} is not a regular file`;
    case 'unresolvable':
      return `${shown} exists but its real path cannot be resolved`;
    default:
      return `${shown} is outside the upload root`;
  }
}

/**
 * What an upload into one guest came to. `missing` means nothing was sent to
 * the page: the selector matched nothing (`match`), a ref's mark is on more
 * than one element (`ambiguous`), no input is near the anchor (`near`), the
 * selector is not CSS the page can parse (`invalid`), or the page did not
 * answer the lookup in time (`unanswered`, with the wait that actually ran:
 * the caller's ask, capped).
 */
export type UploadOutcome =
  | { uploaded: true; count: number }
  | { uploaded: false; missing: 'match' | 'ambiguous' | 'near' | 'invalid'; detail?: string }
  | { uploaded: false; missing: 'unanswered'; waitedMs: number };

/**
 * Set a file input's files in one guest, by path.
 *
 * The guest's debugger is shared with capture, the phone stream and the focus
 * watcher, so this changes no state any of them depends on: no DOM agent
 * (DOM.getDocument would enable it), no domain enable or disable, no attach or
 * detach. The input is looked up in an isolated world — page script cannot
 * answer the lookup there — and handed to DOM.setFileInputFiles as a remote
 * object, which needs no DOM agent. The remote objects live in a group of
 * this call's own, so a concurrent call's release cannot take them away. Top
 * frame only, as the selector route and data-wmux-ref tags always were.
 *
 * `near`: the selector names a ref's anchor (usually the visible upload
 * button). It must match exactly one element, and the input is the one
 * findFileInputNearElement finds around it, also in the isolated world.
 *
 * `timeoutMs` bounds the whole call. Expiring before the files were sent is a
 * miss (`unanswered`, nothing happened); expiring after is an error, since the
 * page may still take them.
 */
export async function setFilesInIsolatedWorld(
  send: CdpSend,
  files: string[],
  selector: string,
  near: boolean,
  timeoutMs: number = UPLOAD_DEFAULT_TIMEOUT_MS,
): Promise<UploadOutcome> {
  const group = `wmux-upload-${randomBytes(8).toString('hex')}`;
  let sent = false;
  // Set when the wait runs out. The caller may already have been told nothing
  // was set, so a lookup that lands after that must not set anything either.
  let gaveUp = false;
  const run = async (): Promise<UploadOutcome> => {
    let contextId: number | undefined;
    try {
      contextId = await topWorld(send, UPLOAD_WORLD);
    } catch {
      contextId = undefined;
    }
    if (contextId === undefined) throw new Error('browser.upload.cdp: the page has no context to upload into');
    const expression = uploadLookupExpression(selector, near);
    try {
      const reply = (await send('Runtime.evaluate', { expression, contextId, objectGroup: group })) as {
        result?: { objectId?: string; subtype?: string; value?: unknown };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      } | null;
      if (reply?.exceptionDetails) {
        const why = (reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? '').split('\n')[0];
        if (why.startsWith('SyntaxError')) return { uploaded: false, missing: 'invalid', detail: why };
        throw new Error(`browser.upload.cdp: ${why || 'lookup failed'}`);
      }
      const result = reply?.result;
      if (!result?.objectId || result.subtype !== 'node') {
        const value = result?.value;
        return { uploaded: false, missing: value === 'anchor' ? 'near' : value === 'many' ? 'ambiguous' : 'match' };
      }
      if (gaveUp) return { uploaded: false, missing: 'unanswered', waitedMs: timeoutMs };
      stopIfHeld();
      sent = true;
      await send('DOM.setFileInputFiles', { files, objectId: result.objectId });
      return { uploaded: true, count: files.length };
    } finally {
      await send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve('expired');
    }, timeoutMs);
  });
  try {
    const outcome = await Promise.race([run(), expired]);
    if (outcome !== 'expired') return outcome;
    if (!sent) return { uploaded: false, missing: 'unanswered', waitedMs: timeoutMs };
    throw new Error(`browser.upload.cdp: the page did not take the files within ${timeoutMs} ms`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Methods a protected pane may not call at all, with the reason. Agent-authored
 * page code (evaluate) waits for the consent grant in PR B; profile-wide cookie
 * access goes through the MCP lane's host-filtered tool instead; the builtin
 * CDP target lookup has nothing to offer a Chrome-only pane; and site guides
 * stay off. The memory stores (recorded flows, promoted skills, site memory)
 * are served from the pane's own per-account namespace (cacheWorkspace).
 */
const PROTECTED_DENIED_METHODS: ReadonlyMap<string, string> = new Map([
  ['browser.evaluate', 'running page scripts needs a consent grant on a protected pane'],
  ['browser.frames.read', 'a protected pane has no builtin browser target'],
  ['browser.cookies', 'cookies of a protected pane are reachable only through browser_cookies, limited to its allowed hosts'],
  ['browser.cdp.target', 'a protected pane has no builtin browser target'],
  ['browser.dialog.arm', 'a protected pane has no builtin browser target'],
  ['browser.siteGuides.match', 'site guides are off on a protected pane'],
  ['browser.upload.cdp', 'a protected pane has no builtin browser target'],
]);

/** Agent input that can raise a page dialog on the RPC lane. */
const DIALOG_RAISING_METHODS: ReadonlySet<string> = new Set([
  'browser.click.cdp',
  'browser.type.cdp',
  'browser.press.cdp',
  'browser.drag.cdp',
]);

/**
 * Memory writes that complete earlier work (a recorded flow being saved, a
 * replay's outcome). On a protected pane each must name the policy epoch its
 * scope was authorized at, so a completion from before a rebind cannot land
 * in the namespace of the identity that replaced it. Immediate commands
 * (note, promote, demote, forget) act under the identity attested now.
 */
function isMemoryCompletion(method: string, params: Record<string, unknown>): boolean {
  if (method === 'browser.actionCache.put' || method === 'browser.actionCache.stats') return true;
  return method === 'browser.siteMemory.record' && params['kind'] !== 'note';
}

/** The navigation target a call would send a protected pane to, or null. */
function protectedNavigationTarget(method: string, params: Record<string, unknown>): string | null {
  const url = typeof params['url'] === 'string' ? params['url'] : undefined;
  switch (method) {
    case 'browser.navigate':
      // A missing url is the handler's own error; the gate checks what it gets.
      return url ?? '';
    case 'browser.open':
      return url ?? 'about:blank';
    case 'browser.tabs':
      return params['action'] === 'new' && url !== undefined ? url : null;
    default:
      return null;
  }
}

/**
 * A scheduled run acting as a protected pane's browser: a browser-only run
 * claim (main's walk) or a call from a PTY main knows to be such a run.
 */
export function isRunCaller(ctx: RpcContext | undefined): boolean {
  const claim = ctx?.workspaceClaim;
  if (claim?.kind !== 'bound' || !claim.ptyId) return false;
  return claim.browserOnly === true || isIdentityRunPty(claim.ptyId);
}

/**
 * The pane a scheduled run's call acts for: the one its live run's signed
 * identity names (the daemon answers only for a live run of its current
 * incarnation), never whatever the renderer says about the run's PTY. Shared
 * by the gate and the consent RPC so both map a run the same way.
 *
 * `run` is null when the daemon knows no such identity run (the caller is then
 * unidentified). Throws — and records why on the run — when the run's identity
 * is not confirmed in main, or the call names another workspace.
 */
export async function identityRunPane(
  method: string,
  ptyId: string,
  workspaceId: string,
): Promise<{ run: LiveRunIdentity | null; paneId: string | null }> {
  const found = await liveRunIdentity(ptyId);
  if (found && 'unmatched' in found) {
    // A live identity run main holds no confirmed snapshot for (or under
    // another mode): refused, and the run says why.
    noteRunBrowserRefusal(found.runId, 'browser_needs_consent');
    throw new Error(needsConsentMessage(method, "this schedule's browser identity is not confirmed; grant the schedule again in wmux"));
  }
  const run = found;
  const paneId = run && run.identity.workspaceId === workspaceId ? run.identity.paneId : null;
  if (run && !paneId) {
    // A run claim always names its identity's workspace; this one does not
    // (a pane claim on the run's opened terminal elsewhere). Refused, and
    // the run says so.
    noteRunBrowserRefusal(run.runId, 'browser_policy_denied');
    throw new Error(policyDeniedMessage(method, "the call did not come from this schedule's browser identity workspace"));
  }
  return { run, paneId };
}

/**
 * Why a run may no longer act under the identity the operator granted, or
 * null: the same profile, still protected and confirmed, and that pane's
 * policy as it was (a change to another pane does not matter).
 */
export function staleRunIdentity(
  run: LiveRunIdentity,
  pd: PanePolicyDecision,
  currentProfile: string | undefined,
  entry: PanePolicy | null,
  bindingProfile: string | undefined,
): string | null {
  const identity = run.identity;
  return pd.kind === 'legacy' ? "the pane's protection was turned off after this schedule was granted"
    : pd.kind === 'protected' && !pd.confirmed ? "the pane's site list must be confirmed again"
      : !currentProfile || currentProfile.toLowerCase() !== identity.profileId.toLowerCase()
        ? "the pane's Chrome profile changed after this schedule was granted"
        : panePolicyFingerprint(entry, bindingProfile) !== identity.fingerprint
          ? "the pane's browser policy changed after this schedule was granted"
          : null;
}

/** Calls that wait for a person (help requests, borrowing the user's tabs). */
function waitsOnPerson(method: string, params: Record<string, unknown>): boolean {
  return method === 'browser.help.request' || (method === 'browser.tabs' && params['action'] === 'borrow');
}

/** The message main throws for a call that needs the operator's consent again. */
export function needsConsentMessage(method: string, why: string): string {
  return `${method}: ${NEEDS_CONSENT_CODE}: ${why}. Do not retry unchanged.`;
}

function navigationRefusal(reason: Exclude<NavigationVerdict, { allowed: true }>['reason'], confirmed: boolean): string {
  if (!confirmed) return "this pane's site list must be confirmed again by the user before it can browse";
  if (reason === 'scheme') return 'only http(s) pages on the allowed hosts can be opened in a protected pane';
  if (reason === 'invalid-url') return 'the address is not a valid URL';
  return "that host is not on this pane's allowed list";
}

/**
 * A tab opened after its caller hung up (#3085). The MCP client drops the
 * connection when its RPC deadline passes, so that caller never learns the
 * tab's id, and a retry opens another. It is closed rather than left behind,
 * and the call fails (to nobody). A tab another caller adopted while it was
 * opening (browser.surface.adopt, which claims only an unclaimed tab, and
 * this call notes its own opener only after this) is theirs, and stays.
 */
async function keepForCaller<T extends { surfaceId: string }>(
  opened: T,
  client: Pick<ChromeBackendClient, 'closeSurface'>,
  ctx: RpcContext | undefined,
  method: string,
): Promise<T> {
  if (!ctx?.signal?.aborted) return opened;
  if (surfaceOpeners.get(opened.surfaceId) !== undefined) {
    throw new Error(`${method}: the caller left before the tab opened; another caller adopted it`);
  }
  const closed = await client.closeSurface(opened.surfaceId).catch(() => false);
  if (!closed) console.warn(`[browser.rpc] ${method}: could not close tab ${opened.surfaceId}, opened after its caller left`);
  throw new Error(`${method}: the caller left before the tab opened, so it was ${closed ? 'closed' : 'left open'}`);
}

async function validateUrl(url: string, method: string, policy: NavigationPolicyOptions): Promise<void> {
  const result = await validateResolvedNavigationUrl(url, policy);
  if (!result.valid) {
    throw new Error(`${method}: ${result.reason}`);
  }
}

/**
 * Whether a caller may receive the raw CDP attach primitive and app-shell URL.
 *
 * A recognised client name is insufficient by itself: an approved iframe UI
 * plugin can use the same manifest name. The name lane therefore also requires
 * the positive external-wire marker supplied only by PipeServer (#810). The
 * renderer operator and locally source-qualified server-pinned callers are
 * trusted directly.
 */
export function canDiscloseBrowserAttachInfo(ctx: RpcContext | undefined): boolean {
  if (!ctx) return false;
  if (ctx.origin !== 'local') return false;
  if (ctx.operator === true) return true;
  if (typeof ctx.commanderWorkspace === 'string' && ctx.commanderWorkspace.length > 0) {
    // Commander browser methods are currently absent from COMMANDER_RPC_METHODS,
    // but keep the accepted pinned lane source-qualified if that surface grows.
    return isLocalExternalWireContext(ctx);
  }
  return isLocalExternalWireContext(ctx) && isFirstPartyClient(ctx.clientName);
}

/**
 * The lane a browser.cdp.info relay grant is minted in: the operator's, the
 * engine's for a first-party client on wmux's pipe, and the restricted
 * pane-script lane for anyone else.
 */
export function relayLaneOf(ctx: RpcContext | undefined): CallerIdentity['lane'] {
  if (ctx?.operator === true) return 'operator';
  return ctx && isLocalExternalWireContext(ctx) && isFirstPartyClient(ctx.clientName) ? 'engine' : 'pane-script';
}

/**
 * Why `ctx` may not be handed a pane-script relay grant (browser.cdp.grant),
 * or null when it may. Every condition comes from what main attested about
 * the caller, never from params: a request over wmux's local pipe, holding a
 * live pane claim main minted from its own walk, that is not the operator, a
 * plugin host, a commander or bot token, a fenced bot worker, or a scheduled
 * run. browser.cdp.grant also walks the connection's peer process to that pane.
 */
export function paneScriptGrantRefusal(ctx: RpcContext | undefined): string | null {
  if (!ctx) return 'the caller could not be identified';
  // A local request on the pipe: not a remote one, the operator or a plugin
  // host (the pipe marker excludes all three).
  if (!isLocalExternalWireContext(ctx)) return 'only a process in a wmux pane may ask, over the wmux pipe';
  // A bot token is a commander token too (RpcContext.bot).
  if (ctx.commanderWorkspace !== undefined) return 'a commander or bot token may not ask';
  if (ctx.fencedWorker === true) return 'a fenced bot worker may not ask';
  const claim = ctx.workspaceClaim;
  if (claim === undefined) return 'the call carries no pane claim; run it from a wmux pane';
  if (claim.kind !== 'bound') return 'the pane claim is no longer valid; run the command again';
  if (!claim.ptyId) return 'the claim names a workspace but no pane; run it from a wmux pane';
  if (claim.browserOnly === true || isRunCaller(ctx)) return 'a scheduled run may not ask';
  return null;
}

export type BrowserCallerScopeDecision =
  | {
      kind: 'allowed';
      lane: 'operator';
      workspaceId?: string;
    }
  | {
      kind: 'scoped';
      lane: 'pinned' | 'hosted' | 'verified';
      workspaceId: string;
      /** The caller's pane, when its claim attests one (a pane claim). */
      ptyId?: string;
    }
  | {
      kind: 'rejected';
      lane: 'context' | 'pinned' | 'hosted' | 'verified' | 'declared' | 'legacy';
      reason: BrowserScopeShadowReason;
      requestedWorkspaceId?: string;
      pinnedWorkspaceId?: string;
      hostedWorkspaceId?: string;
      verifiedWorkspaceId?: string;
    };

function requestedWorkspaceId(params: Record<string, unknown>): string | undefined {
  return typeof params['workspaceId'] === 'string' && params['workspaceId'].length > 0
    ? params['workspaceId']
    : undefined;
}

/**
 * The caller's pane for pane-level choices (its Chrome profile, the opener
 * record): only a pane main attested — a pane claim's `ptyId`. The envelope's
 * `callerPtyId` is not verified, so it counts only for the in-process lanes
 * (the operator and an iframe plugin), which have no wire envelope to set it.
 * A wire caller without an attested pane (a workspace claim from
 * `mcp.claimWorkspace`, a commander token) gets none, and the workspace's
 * profile policy applies to it.
 */
export function callerPaneOf(ctx: RpcContext | undefined): string | undefined {
  const claim = ctx?.workspaceClaim;
  if (claim?.kind === 'bound' && claim.ptyId) return claim.ptyId;
  if (ctx?.operator === true || isHostedCaller(ctx)) return ctx?.callerPtyId;
  return undefined;
}

/**
 * Compute the caller-derived browser scope.
 *
 * #846 landed this table in shadow; it is now what target lookup actually uses
 * under `mcp.mode: enforce` (see `scopeFor` below).
 *
 * The table itself is unchanged by the enforcement step. Enforcing it did
 * surface one broken caller — `wmux browser navigate` outside a wmux pane omits
 * `workspaceId` on purpose while still sending its `clientName`, so it would
 * have been refused in every packaged build — but the fix belongs on the CLI,
 * which now asks `workspace.current` instead of leaving the server to guess.
 * A lane keyed on the CLI's `clientName` was tried and rejected: `clientName`
 * is self-asserted, so any wire caller could claim it and buy back exactly the
 * unscoped access this closes.
 *
 * Read that near-miss as the shadow evidence being weaker than it looked: #846's
 * window recorded no `browser.*` traffic at all, so it validated nothing about
 * these callers.
 *
 * What this closes and what it does NOT (#810, be precise — the tool layer has
 * been mistaken for a boundary before):
 *
 *   closes  an approved THIRD-party caller that OMITS `workspaceId` no longer
 *           falls through to the workspace-blind "first registered surface"
 *           lookup; it is refused. This is the caller #810 describes.
 *   closes  a pinned commander can no longer name a workspace other than the
 *           one its validated token is bound to.
 *   closes  (#922) an approved IFRAME PLUGIN can no longer point a browser
 *           target lookup — every `browser.*` method that resolves through
 *           `scopeFor` — at a workspace other than the one hosting it. It used
 *           to reach `declared` and receive whatever workspace it named, while
 *           #719 already held it to the active workspace for OBSERVATION:
 *           "may watch here, may act anywhere" was an asymmetry, not a
 *           decision. Confined to THIS table: the renderer's own fallbacks
 *           (`pane.list`, `browser.open` in `useRpcBridge.ts`) resolve a
 *           workspace without ever reaching here. #922 PR2 covers those at
 *           dispatch instead (`hostedWorkspaceBinding.ts`) — including
 *           `browser.open` / `browser.close`. #922 PR-C then routed those two
 *           through this table as well, once the `verified` lane gave an
 *           omitted `workspaceId` an answer — see the closes entry below.
 *
 *           Both mechanisms still apply to those two, and that is deliberate:
 *           the dispatch binding runs regardless of `mcp.mode`, so a hosted
 *           plugin stays confined even in shadow, where this table is inert.
 *           Removing the dispatch coverage now that the lane exists would hand
 *           shadow-mode plugins back the reach #1097 took away. They do not
 *           fight: dispatch fills `workspaceId` with the host binding, and the
 *           hosted lane then sees a request that names its own workspace.
 *   closes  (#922 PR-B) a wire CALL that presents a claim token is scoped to
 *           the workspace that claim created. `mcp.claimWorkspace` mints the
 *           token bound to it (`workspaceClaimTrust.ts`), so the association is
 *           one main RECORDED rather than one the caller asserts — the
 *           `verified` lane below. A presented claim that has gone stale is
 *           refused rather than demoted into `declared`.
 *
 *           Read that scope literally: it binds the CALL, not the caller. The
 *           lane keys on the token being PRESENT, and nothing server-side
 *           records that a given caller ever claimed — `clientName` is
 *           self-asserted, which is why keying on it was rejected. So a caller
 *           that omits the field is indistinguishable from one that never
 *           claimed and lands in `declared`, with the freedom that lane still
 *           has. The bundled client stamps the token on every envelope once it
 *           holds one, so an honest caller is bound; a determined one drops a
 *           field. Closing that gap needs a server-side record of who claimed,
 *           which is the same missing primitive the OPEN items below name.
 *   closes  (#922 PR-C) `browser.open`, `browser.close` and `browser.tabs`
 *           resolve through this
 *           table instead of handing the request's `workspaceId` straight to
 *           the renderer or the surface lookup. `open` / `close` fell back to
 *           the UI-active workspace; `tabs` acted on whatever it was given.
 *           They were held out while `declared` accepted any named workspace,
 *           because
 *           folding them in would have newly refused an approved wire caller
 *           that omits the field. The `verified` lane answers that caller now,
 *           so the remaining refusal is the one every sibling `browser.*`
 *           method already gives: this stops two methods being the exception,
 *           rather than tightening the rule. The 'external' backend is
 *           excluded — it hands the url to the OS browser, which belongs to no
 *           workspace.
 *   narrows (#922, owner ruling (c)) the `legacy` lane no longer resolves an
 *           OMITTED workspaceId through the workspace-blind "first registered
 *           surface" lookup; that case is refused. The lane is NOT closed — a
 *           legacy caller that names a workspace is unchanged, byte for byte —
 *           because closing it belongs to the shared grandfather deprecation
 *           with `PermissionEnforcer` (#1111), not to this table. Narrowing the
 *           scope without touching the allow keeps one clock, not two.
 *   requires (phase 0 of the per-workspace browser backend) every lane
 *           to derive the workspace from an identity main recorded: the
 *           validated commander token, the plugin host's binding, or a claim
 *           token — which the pane MCP obtains from the server-side PID-map
 *           walk. A request's `workspaceId` only NARROWS one of those (a
 *           mismatch is refused); it never names the scope by itself. A wire
 *           caller with none of them (formerly the `declared` lane) and an
 *           envelope-less one (formerly `legacy` naming a workspace) are
 *           refused, in both `mcp.mode`s — see `scopeFor`.
 *
 * The hosted lane closes one caller CLASS, not the general problem: it works
 * only because the plugin host derives both halves of the identity itself. The
 * verified lane closes a second class — wire callers that claimed — the same
 * way: on a binding main recorded, not one the caller named.
 *
 * Peer credentials (`GetNamedPipeClientProcessId`) were the shape #922 first
 * suggested and are NOT what landed. The OS handle behind a Node pipe socket
 * is unreachable from JS (measured: the accepted socket reports
 * `_handle.fd === -1`), so it needs a compiled native addon — and it would buy
 * nothing against the ceiling below, since same-user code defeats both.
 * `workspaceClaimTrust.ts` records the reasoning.
 *
 * Ceiling, stated so the lane is not read as more than it is: this confines an
 * APPROVED plugin to the scope its approval implied. It is not a defence
 * against hostile code already running as the user.
 */
export function callerScope(
  ctx: RpcContext | undefined,
  params: Record<string, unknown>,
): BrowserCallerScopeDecision {
  const requested = requestedWorkspaceId(params);
  if (!ctx) {
    return {
      kind: 'rejected',
      lane: 'context',
      reason: 'caller-context-unavailable',
      ...(requested && { requestedWorkspaceId: requested }),
    };
  }
  if (ctx.origin !== 'local') {
    return {
      kind: 'rejected',
      lane: 'context',
      reason: 'caller-origin-unsupported',
      ...(requested && { requestedWorkspaceId: requested }),
    };
  }
  if (ctx.operator === true) {
    return {
      kind: 'allowed',
      lane: 'operator',
      ...(requested && { workspaceId: requested }),
    };
  }

  const pinnedWorkspaceId =
    typeof ctx.commanderWorkspace === 'string' && ctx.commanderWorkspace.length > 0
      ? ctx.commanderWorkspace
      : undefined;
  if (pinnedWorkspaceId) {
    if (!isLocalExternalWireContext(ctx)) {
      return {
        kind: 'rejected',
        lane: 'pinned',
        reason: 'pinned-source-unqualified',
        ...(requested && { requestedWorkspaceId: requested }),
        pinnedWorkspaceId,
      };
    }
    if (requested && requested !== pinnedWorkspaceId) {
      return {
        kind: 'rejected',
        lane: 'pinned',
        reason: 'pinned-workspace-mismatch',
        requestedWorkspaceId: requested,
        pinnedWorkspaceId,
      };
    }
    return { kind: 'scoped', lane: 'pinned', workspaceId: pinnedWorkspaceId };
  }

  // #922 — the hosted lane. The plugin host derives BOTH halves of this
  // caller's identity: `clientName` is stamped from the manifest and
  // `hostedWorkspace` is the workspace the host is showing. Neither is
  // readable from the bridge envelope, so unlike `declared` this is an
  // ownership fact rather than a claim, and it is applied with the pinned
  // lane's exact rules: omitted resolves to it, a mismatch is refused.
  //
  // The lane is keyed on the PRESENCE of the field, not on it holding a
  // workspace. A hosted caller with `null` — the host had no active workspace
  // to bind to — is refused here. Falling through on the empty case would send
  // exactly the caller this lane exists for into `declared`, where its own
  // `workspaceId` is accepted: an unbound plugin would be strictly less
  // confined than a bound one.
  if (ctx.hostedWorkspace !== undefined) {
    const hostedWorkspaceId =
      typeof ctx.hostedWorkspace === 'string' && ctx.hostedWorkspace.length > 0
        ? ctx.hostedWorkspace
        : undefined;
    // Mirror of the pinned lane's source check, pointed the other way: pinned
    // must arrive on the local wire, hosted must arrive in-process. This is an
    // invariant backstop, not production telemetry — RpcRouter rejects the
    // option off the firstParty lane before a context is ever built, so the
    // only way here is a hand-built context (tests, a future context
    // constructor). It stays because the lane must fail closed for those too.
    // The operator is not tested: it returns above, may act across workspaces
    // by design, and dispatch refuses operator + hostedWorkspace outright.
    if (ctx.firstParty !== true || ctx.externalWire === true) {
      return {
        kind: 'rejected',
        lane: 'hosted',
        reason: 'hosted-source-unqualified',
        ...(requested && { requestedWorkspaceId: requested }),
        ...(hostedWorkspaceId && { hostedWorkspaceId }),
      };
    }
    if (!hostedWorkspaceId) {
      return {
        kind: 'rejected',
        lane: 'hosted',
        reason: 'hosted-workspace-unbound',
        ...(requested && { requestedWorkspaceId: requested }),
      };
    }
    if (requested && requested !== hostedWorkspaceId) {
      return {
        kind: 'rejected',
        lane: 'hosted',
        reason: 'hosted-workspace-mismatch',
        requestedWorkspaceId: requested,
        hostedWorkspaceId,
      };
    }
    return { kind: 'scoped', lane: 'hosted', workspaceId: hostedWorkspaceId };
  }

  // #922 PR-B — the verified lane. The caller presented a token main itself
  // minted when `mcp.claimWorkspace` created a workspace FOR it
  // (`workspaceClaimTrust.ts`), so unlike `declared` the workspace is not a
  // claim the caller makes — it is one main recorded. Same two rules as pinned
  // and hosted: omitted resolves to it, a mismatch is refused.
  //
  // A STALE claim is refused rather than demoted. The caller presented a
  // credential that no longer resolves — its workspace closed, or the token was
  // revoked — and letting it fall through to `declared` would leave it free to
  // name any workspace, i.e. strictly less confined than before it claimed.
  // That is the same fail-open the hosted lane closes for an unbound plugin.
  if (ctx.workspaceClaim !== undefined) {
    if (ctx.workspaceClaim.kind === 'stale') {
      return {
        kind: 'rejected',
        lane: 'verified',
        reason: 'verified-claim-stale',
        ...(requested && { requestedWorkspaceId: requested }),
      };
    }
    const verifiedWorkspaceId = ctx.workspaceClaim.workspaceId;
    if (requested && requested !== verifiedWorkspaceId) {
      return {
        kind: 'rejected',
        lane: 'verified',
        reason: 'verified-workspace-mismatch',
        requestedWorkspaceId: requested,
        verifiedWorkspaceId,
      };
    }
    return {
      kind: 'scoped',
      lane: 'verified',
      workspaceId: verifiedWorkspaceId,
      ...(ctx.workspaceClaim.ptyId && { ptyId: ctx.workspaceClaim.ptyId }),
    };
  }

  // No identity main recorded. The workspace is derived only from the
  // verified connection or claim above, so a `workspaceId` in the request
  // cannot stand in for one: it is recorded for the audit log and the call is
  // refused. A caller with no identity envelope at all (#1111 refuses it at the
  // gate under enforce mode) gets the same answer here in either mode.
  if (!ctx.clientName) {
    return {
      kind: 'rejected',
      lane: 'legacy',
      reason: 'legacy-workspace-unresolved',
      ...(requested && { requestedWorkspaceId: requested }),
    };
  }
  return {
    kind: 'rejected',
    lane: 'declared',
    reason: 'workspace-unresolved',
    ...(requested && { requestedWorkspaceId: requested }),
  };
}

/**
 * Registers browser.* RPC handlers.
 *
 * All commands are delegated to the renderer process via IPC where the active
 * browser Surface's <webview> element executes the requested operation.
 */
// Singleton instances for session management within the main process
const profileManager = new ProfileManager();
const portAllocator = new PortAllocator();
const humanBehavior = new HumanBehavior();

// ── Pointer movement for the builtin webview lane ───────────────────────────
// Where the pointer was last left, per webContents. A pointer that starts every
// interaction from the same place is as distinctive as one that never moves, so
// each move continues from the last one. Keyed by id, because a numeric id
// cannot be weakly held — the entry is dropped when the WebContents is
// destroyed, see rememberPointerFor below.
const pointerPositions = new Map<number, Point>();
/** WebContents ids already carrying a destroyed-listener, so we add one once. */
const pointerCleanupBound = new Set<number>();

function setPointerPosition(wc: WebContents, webContentsId: number, point: Point): void {
  pointerPositions.set(webContentsId, { x: point.x, y: point.y });
  if (!pointerCleanupBound.has(webContentsId)) {
    pointerCleanupBound.add(webContentsId);
    wc.once('destroyed', () => {
      pointerPositions.delete(webContentsId);
      pointerCleanupBound.delete(webContentsId);
    });
  }
}

/**
 * The viewport coordinates of `selector`'s centre, scrolled into view first,
 * or null when the element is absent or has no area. A zero-size rect would
 * otherwise send a click to a point that belongs to whatever is behind it.
 * A label with a link in it gives a point beside the link; when it has none, its
 * centre, which pointIsOnTarget then refuses.
 */
async function elementCenter(
  wc: WebContents,
  selector: string,
): Promise<Point | null> {
  const result = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const at = (${LABEL_PRESS_JS})(el);
      return at ? { x: at.x, y: at.y } : { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`,
    returnByValue: true,
  }) as { result: { value: Point | null } };
  return result.result?.value ?? null;
}

/** Why `selector` has no point to press: not on the page, or there but not shown. */
async function noPointError(wc: WebContents, selector: string): Promise<Error> {
  const there = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `!!document.querySelector(${JSON.stringify(selector)})`,
    returnByValue: true,
  }).catch(() => null) as { result?: { value?: unknown } } | null;
  return new Error(there?.result?.value === true
    ? `${selector} is on the page but not shown (it has no size). Open what holds it first, a menu or a search button for example, then take a new snapshot.`
    : `Element not found: ${selector}`);
}

/**
 * Is (x, y) still on `selector`, or on something inside it (for a label, not a
 * link or button in it)?
 *
 * Moving the pointer takes time, and anything the page does in that window —
 * a sticky header settling, a lazy image reflowing the column — can slide the
 * target out from under the coordinates we computed before the move. Pressing
 * anyway reports a successful click on whatever happened to be there instead.
 */
async function pointIsOnTarget(
  wc: WebContents,
  selector: string,
  point: Point,
): Promise<boolean> {
  const result = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const hit = document.elementFromPoint(${point.x}, ${point.y});
      return (${LABEL_PRESS_JS})(el, hit);
    })()`,
    returnByValue: true,
  }) as { result: { value: boolean } };
  return result.result?.value === true;
}

/**
 * Walk the pointer to `selector` and return the point the press should use.
 *
 * Re-resolves once if the element has moved during the walk, and refuses
 * rather than pressing on whatever is now under the coordinates.
 */
async function approachElement(
  wc: WebContents,
  webContentsId: number,
  selector: string,
  method: string,
): Promise<Point> {
  let point = await elementCenter(wc, selector);
  if (!point) throw await noPointError(wc, selector);
  await movePointerTo(wc, webContentsId, point.x, point.y);

  if (await pointIsOnTarget(wc, selector, point)) return point;

  // Moved mid-approach: recompute once and walk the rest of the way.
  const again = await elementCenter(wc, selector);
  if (!again) throw await noPointError(wc, selector);
  await movePointerTo(wc, webContentsId, again.x, again.y);
  point = again;

  if (!(await pointIsOnTarget(wc, selector, point))) {
    throw new Error(
      `${method}: ${selector} is not the element at (${Math.round(point.x)}, ${Math.round(point.y)}) ` +
      `— it is moving, or something is covering it. Refusing to click what is there instead.`,
    );
  }
  return point;
}

/**
 * Ends a refusal that came after the pointer walked to the source: nothing was
 * pressed, but the page may have reacted to the hover. browser_drag reads it
 * (dragRefusal in mcp/playwright/tools/interaction.ts).
 */
const DRAG_POINTER_MOVED = ' Nothing was pressed, but the pointer had already moved there.';

/**
 * The two points of a drag, taken in ONE read. Asked for one after the other,
 * bringing the target into view moved the page under the source's point, and
 * the press landed on whatever was there by then.
 *
 * Ends that already show are used where they are. Otherwise the source is
 * brought into view, then the target with as little scrolling as it takes.
 * Throws, before any input, when they do not show together, or when something
 * covers one of them where the scrolling left it.
 */
async function dragPoints(
  wc: WebContents,
  sourceSelector: string,
  targetSelector: string,
): Promise<{ from: Point; to: Point }> {
  const result = await wc.debugger.sendCommand('Runtime.evaluate', {
    expression: `(() => {
      const selectors = [${JSON.stringify(sourceSelector)}, ${JSON.stringify(targetSelector)}];
      const els = selectors.map((selector) => document.querySelector(selector));
      for (const [i, el] of els.entries()) {
        const r = el?.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) return { error: 'Element not found: ' + selectors[i] };
      }
      // The middle of what the viewport and the scrollers around it leave of el.
      const middle = (el) => {
        let { left, top, right, bottom } = el.getBoundingClientRect();
        const cut = (l, t, r, b) => {
          left = Math.max(left, l); top = Math.max(top, t); right = Math.min(right, r); bottom = Math.min(bottom, b);
        };
        cut(0, 0, innerWidth, innerHeight);
        let position = getComputedStyle(el).position;
        // What is drawn around what: a slotted element is inside its slot's scroller.
        const up = (n) => n.assignedSlot ?? n.parentElement ?? n.getRootNode().host ?? null;
        for (let p = up(el); p && p !== document.body && p !== document.documentElement && position !== 'fixed'; p = up(p)) {
          const style = getComputedStyle(p);
          if (style.display === 'contents' || (position === 'absolute' && style.position === 'static')) continue;
          position = style.position;
          const r = p.getBoundingClientRect();
          if (style.overflowX !== 'visible') cut(r.left, -Infinity, r.right, Infinity);
          if (style.overflowY !== 'visible') cut(-Infinity, r.top, Infinity, r.bottom);
        }
        return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null;
      };
      // A container of el counts too: it gets the input of a label that lets the pointer through.
      const free = (el, point) => {
        const hit = document.elementFromPoint(point.x, point.y);
        return !!hit && (el.contains(hit) || hit.contains(el));
      };
      const scroll = (el, where) => el.scrollIntoView({ block: where, inline: where, behavior: 'instant' });
      const [source, target] = els;
      let from = middle(source);
      let to = middle(target);
      if (from && to && free(source, from) && free(target, to)) return { from, to };
      const showed = !!to;
      scroll(source, 'center');
      to = middle(target);
      // Out from under a sticky header, or just into view.
      if (!to || !free(target, to)) scroll(target, to ? 'center' : 'nearest');
      // A target larger than the view scrolls further than it has to.
      if (!middle(source)) scroll(source, 'nearest');
      from = middle(source);
      to = middle(target);
      if (!from || !to) {
        return { error: 'the source and the target do not show at the same time. Make the browser pane larger, or move the element another way.' };
      }
      // A target that showed all along may have an overlay that takes the drop for it.
      const covered = !free(source, from) ? 'source' : !showed && !free(target, to) ? 'target' : null;
      if (covered) return { error: 'something is covering the ' + covered + '. Scroll until both ends show, then drag again.' };
      return { from, to };
    })()`,
    returnByValue: true,
  }) as { result: { value?: { from: Point; to: Point } | { error: string } } };
  const value = result.result?.value;
  if (!value) throw new Error('browser.drag.cdp: the page did not say where the elements are');
  if ('error' in value) {
    throw new Error(value.error.startsWith('Element not found') ? value.error : `browser.drag.cdp: nothing was dragged: ${value.error}`);
  }
  return value;
}

/**
 * Is a device preset with a touchscreen active on this WebContents?
 *
 * When one is, input has to arrive as touch: the preset already told the page
 * it has `maxTouchPoints: 5` and matches `(pointer: coarse)`, and a mouse press
 * under that identity contradicts it in the one place a page can check cheaply.
 */
function touchPresetActive(wc: WebContents): boolean {
  return activePreset.get(wc)?.hasTouch === true;
}

// Read the page's own numbers rather than reporting back what was asked
// for. Best-effort: a page that cannot be evaluated must not fail the
// emulation this describes.
async function probeDevice(
  send: (method: string, p?: Record<string, unknown>) => Promise<unknown>,
): Promise<
  { w: number; h: number; dpr: number; touch: number } | undefined
> {
  try {
    const res = (await send('Runtime.evaluate', {
      expression: DEVICE_PROBE_EXPRESSION,
      returnByValue: true,
    })) as { result?: { value?: { w?: number; h?: number; dpr?: number; touch?: number } } };
    const v = res?.result?.value;
    return typeof v?.w === 'number' && typeof v.h === 'number'
      ? { w: v.w, h: v.h, dpr: v.dpr ?? 0, touch: v.touch ?? 0 }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes the device preset off `wc`, as browser.emulate `deviceReset` does,
 * and says what it did. No page or agent-control check: the phone browser
 * stream undoes its own preset with it on any page, the caller's checks done.
 */
export async function resetDevicePreset(wc: WebContents): Promise<string[]> {
  const send = (method: string, p?: Record<string, unknown>): Promise<unknown> =>
    wc.debugger.sendCommand(method, p);
  const applied: string[] = [];
  // Actually undo the preset over CDP: drop the device metrics override and
  // restore the real user agent. Without this, a packaged caller who switches
  // to a phone preset and then resets stays on the mobile UA/metrics for every
  // subsequent page. CDP has no "clear UA override" command, so re-apply the
  // WebContents' own UA to shed the mobile one set by the preset above.
  activePreset.delete(wc);
  const remembered = prePresetViewport.get(wc);
  prePresetViewport.delete(wc);
  await send('Emulation.clearDeviceMetricsOverride');
  // The touch points the preset installed outlive clearDeviceMetricsOverride,
  // so a reset that skipped this left a desktop UA reporting a touchscreen.
  let touchDisabled = true;
  // No maxTouchPoints — CDP refuses 0 even when disabling, and the catch
  // below turned that refusal into a silent no-op (#1357).
  await send('Emulation.setTouchEmulationEnabled', { enabled: false })
    .catch(() => {
      // Swallowing this was how a reset could report success while
      // navigator.maxTouchPoints stayed at the preset's value (#1357).
      // The metrics are still cleared; say what did not happen.
      touchDisabled = false;
    });
  try {
    const ua = typeof wc.getUserAgent === 'function' ? wc.getUserAgent() : undefined;
    // Restore the metadata alongside the string: re-applying the real UA
    // while the preset's Client Hints stayed in place would leave exactly
    // the mismatch the preset path now avoids.
    if (ua) {
      await send(
        'Emulation.setUserAgentOverride',
        buildUserAgentOverride(ua) as unknown as Record<string, unknown>,
      );
    }
  } catch {
    /* getUserAgent / UA override unavailable on this transport; metrics still cleared */
  }
  // Restore the viewport the preset replaced. Clearing the override alone
  // left the caller to guess the desktop size back, and a page still at the
  // phone width keeps matching the preset's media queries (#1357).
  let viewportNote: string;
  if (remembered) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: remembered.width,
      height: remembered.height,
      deviceScaleFactor: 0,
      mobile: false,
    });
    viewportNote = `viewport ${remembered.width}x${remembered.height} restored`;
  } else {
    viewportNote = 'viewport from surface bounds (no pre-preset viewport recorded)';
  }
  // The page's media queries and `ontouchstart` checks already ran under the
  // preset, so their results cannot be trusted without a fresh evaluation.
  let reloaded = true;
  stopIfHeld();
  try {
    wc.reload();
  } catch {
    reloaded = false;
  }
  applied.push(`device=reset (${viewportNote}, ${reloaded ? 'reloaded' : 'reload failed'})`);
  if (!touchDisabled) applied.push('touch=could not be disabled');
  const after = await probeDevice(send);
  if (after) applied.push(`probe=${after.w}x${after.h} dpr=${after.dpr} maxTouchPoints=${after.touch}`);
  return applied;
}

/**
 * The device preset browser.emulate last set on `wc`, while it holds: a new
 * object for each preset, and none once one is reset. The phone browser
 * stream reverts its own mobile preset only while this is still the one it set.
 */
export function activeDevicePreset(wc: WebContents): { readonly mobile: boolean; readonly scale?: number; readonly fill?: true } | undefined {
  return activePreset.get(wc);
}

/** The debugger, in the shape the shared touch dispatch asks for. */
/**
 * CDP Input points are in the drawn view's pixels. Under a preset that draws
 * the page larger than its layout (`scale`: a phone filling the pane), a CSS
 * point is that many times further out; every handler here measures in CSS.
 */
function viewInput(wc: WebContents, method: string, params?: Record<string, unknown>): Record<string, unknown> | undefined {
  const scale = activePreset.get(wc)?.scale;
  if (!scale || !params) return params;
  const at = (p: Record<string, unknown>) => (typeof p.x === 'number' && typeof p.y === 'number' ? { ...p, x: p.x * scale, y: p.y * scale } : p);
  if (method === 'Input.dispatchMouseEvent') return at(params);
  if (method === 'Input.dispatchTouchEvent' && Array.isArray(params.touchPoints)) {
    return { ...params, touchPoints: (params.touchPoints as Array<Record<string, unknown>>).map(at) };
  }
  return params;
}

interface PixelRect { x: number; y: number; width: number; height: number }

/**
 * A rect in the page's CSS pixels, in the drawn view's pixels instead: the
 * space webContents.capturePage crops in. The page zoom (Cmd +/-) and a
 * preset's scale both stretch CSS pixels on screen.
 */
function viewRect(wc: WebContents, rect: PixelRect): PixelRect {
  return scaleRect(rect, pageZoom(wc) * (activePreset.get(wc)?.scale ?? 1));
}

/** The guest's page zoom (Cmd +/-); 1 when it can't be read. */
function pageZoom(wc: WebContents): number {
  const zoom = wc.getZoomFactor?.();
  return typeof zoom === 'number' && zoom > 0 ? zoom : 1;
}

/** `rect` times `scale`, rounded outward to whole pixels. */
function scaleRect(rect: PixelRect, scale: number): PixelRect {
  const x = Math.floor(rect.x * scale);
  const y = Math.floor(rect.y * scale);
  return {
    x,
    y,
    width: Math.ceil((rect.x + rect.width) * scale) - x,
    height: Math.ceil((rect.y + rect.height) * scale) - y,
  };
}

/** For the agent action running here: whether the user has stopped it since it
 *  began (BrowserAgentControl.watch). None outside a leased call. */
const stoppedInCall = new AsyncLocalStorage<() => Error | null>();

/**
 * Call right before anything that acts on the page, with no await in between.
 * An action checks its target, walks the pointer and waits on the page after
 * main let it in, and the user can take the tab over in the middle of that.
 */
function stopIfHeld(): void {
  const stopped = stoppedInCall.getStore()?.();
  if (stopped) throw stopped;
}

/** Sends one CDP Input event, its points in CSS pixels (viewInput). A release
 *  goes out in any case: the button must not stay down. */
async function sendInput(wc: WebContents, method: string, params: Record<string, unknown>): Promise<unknown> {
  if (params.type !== 'mouseReleased') stopIfHeld();
  return wc.debugger.sendCommand(method, viewInput(wc, method, params));
}

/**
 * Ends a drag that must not go on: back to where it was picked up, so that a
 * page that follows the pointer drops nothing elsewhere, and let go there
 * without the click a press and a release on one element would make.
 */
async function undoDrag(wc: WebContents, from: Point): Promise<void> {
  const raw = (method: string, params: Record<string, unknown>) => wc.debugger.sendCommand(method, viewInput(wc, method, params)).catch(() => undefined);
  await raw('Runtime.evaluate', { expression: `void addEventListener('click', window.__wmuxNoClick = (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true)` });
  await raw('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'left', buttons: 1 });
  await raw('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x, y: from.y, button: 'left', buttons: 0, clickCount: 1 });
  await raw('Runtime.evaluate', { expression: `removeEventListener('click', window.__wmuxNoClick, true); delete window.__wmuxNoClick` });
}

/** The same for touch: a finger that is down when the user stops the action is
 *  taken off without the tap or the drop. */
function touchSenderFor(wc: WebContents): TouchSender {
  let down = false;
  return {
    send: async (method: string, params?: unknown) => {
      const event = params as Record<string, unknown>;
      try {
        stopIfHeld();
      } catch (stopped) {
        if (down) await wc.debugger.sendCommand(method, { type: 'touchCancel', touchPoints: [] });
        throw stopped;
      }
      down = event.type !== 'touchEnd';
      return wc.debugger.sendCommand(method, viewInput(wc, method, event));
    },
  };
}

/**
 * The point a tap should land on, without walking a pointer to it.
 *
 * A touchscreen has nothing resting on the glass between gestures, so the
 * approach the mouse path performs would be input the emulated device cannot
 * produce. The rest of `approachElement`'s contract is kept: the element is
 * scrolled into view, and a target that has slid out from under the
 * coordinates is refused rather than tapped through.
 */
async function touchTargetPoint(
  wc: WebContents,
  selector: string,
  method: string,
): Promise<Point> {
  const point = await elementCenter(wc, selector);
  if (!point) throw await noPointError(wc, selector);
  if (await pointIsOnTarget(wc, selector, point)) return point;
  throw new Error(
    `${method}: ${selector} is not the element at (${Math.round(point.x)}, ${Math.round(point.y)}) ` +
    `— it is moving, or something is covering it. Refusing to tap what is there instead.`,
  );
}

// ── In-process frames on the builtin webview lane ──────────────────────────
// One FrameWorlds per guest: its worlds live as long as the guest's documents.
const frameWorldsByGuest = new WeakMap<WebContents, FrameWorlds>();

function cdpSendOf(wc: WebContents): CdpSend {
  return (method, params) => wc.debugger.sendCommand(method, params) as Promise<unknown>;
}

function frameWorldsOf(wc: WebContents): FrameWorlds {
  let worlds = frameWorldsByGuest.get(wc);
  if (!worlds) {
    worlds = new FrameWorlds(cdpSendOf(wc));
    frameWorldsByGuest.set(wc, worlds);
  }
  return worlds;
}

/** A person's input on a page, and looking at it, as a bot's browser worker
 *  does them (paymentStop). */
const BOT_INPUT_METHODS: ReadonlySet<string> = new Set(['browser.click.cdp', 'browser.type.cdp', 'browser.press.cdp', 'browser.hover.cdp', 'browser.drag.cdp']);
/** Calls that may name an address to open. */
const BOT_OPEN_METHODS: ReadonlySet<string> = new Set(['browser.open', 'browser.navigate', 'browser.tabs']);
const LOOPBACK_REFUSED = 'BROWSER_ADDRESS_REFUSED: a browser task does not open or act on pages of this computer (localhost). An ordinary worker does that: say so in your report, and go on with another page.';
/** Leaving or closing a page. */
const BOT_LEAVE_METHODS: ReadonlySet<string> = new Set(['browser.navigate', 'browser.goBack', 'browser.close']);
/** How long the answer about an address serves (addressStop). */
const ADDRESS_VERDICT_MS = 30_000;
/** How long a page has been there before a browser worker acts on it. */
const PAGE_SETTLE_MS = 4_000;
/** The longest a worker's call is held before its input is sent, and once more
 *  before a press. */
const WORKER_STOP_MS = 6_000;
const PRESS_STOP_MS = 1_500;
/** From when a worker's call arrives, what it waited for its tab included: no
 *  input is sent later. Inside the MCP client's 10 s, after which the worker
 *  may try again what would otherwise still happen. */
const WORKER_INPUT_MS = 8_500;
/** When each worker's call under way must have sent its input. */
const inputDeadlines = new WeakMap<RpcContext, number>();
const inputDeadline = (ctx: RpcContext | undefined): number => (ctx && inputDeadlines.get(ctx)) ?? Infinity;
/** Asked right before any input. */
const inputInTime = (method: string, ctx: RpcContext | undefined): void => {
  if (Date.now() > inputDeadline(ctx)) throw new Error(`${method}: BROWSER_PAGE_BUSY: the page took too long, so nothing was sent to it. Take a new snapshot, then try again.`);
};
const settlesBy = <T>(until: number, p: Promise<T>, late: T): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), Math.max(0, until - Date.now())); })])
    .finally(() => clearTimeout(timer));
};
const BOT_LOOK_METHODS: ReadonlySet<string> = new Set(['browser.evaluate', 'browser.frames.read', 'browser.screenshot']);

/** The worlds an agent's reads of frames run in: on a page a person worked in,
 *  one that shows their fields only as filled or empty (maskedReads.ts). */
function readWorldsOf(wc: WebContents): FrameWorlds {
  return readsMasked(wc) ? maskedWorldsOf(wc, cdpSendOf(wc)) : frameWorldsOf(wc);
}

/** Said with a press that went out but left no trace: not an error, since the
 *  page may have acted on it and pressing again would do it twice. */
const KEY_UNSEEN_NOTE = 'The page gave no sign of the key; look before pressing it again.';

/** The tab each browser worker's call types into. */
const passwordTabOf = new WeakMap<RpcContext, string>();

function typingPageOf(wc: WebContents, method: string, ctx?: RpcContext): TypingPage {
  const send: TypingPage['send'] = (method, params, sessionId) => (
    sessionId === undefined ? wc.debugger.sendCommand(method, params) : wc.debugger.sendCommand(method, params, sessionId)
  ) as Promise<unknown>;
  const surfaceId = ctx?.browserWorker ? passwordTabOf.get(ctx) : undefined;
  const onPassword = surfaceId === undefined ? undefined : () => noteWorkerTypedPassword(surfaceId);
  return { contents: wc, send, worlds: frameWorldsOf(wc), frames: frameSessionsOf(wc), stopIfHeld: () => { stopIfHeld(); inputInTime(method, ctx); }, ...(onPassword && { onPassword }) };
}

/** The frame a call names, from its params, or undefined for the top document. */
function frameParam(params: Record<string, unknown>): { frameId: string; loaderId?: string } | undefined {
  const frameId = params['frameId'];
  if (frameId === undefined) return undefined;
  if (typeof frameId !== 'string' || !frameId) throw new Error('"frameId" must be a non-empty string');
  // Absent means "the frame's current document"; present must name one, so a
  // blank value cannot quietly turn the document check off.
  const loaderId = params['loaderId'];
  if (loaderId !== undefined && (typeof loaderId !== 'string' || !loaderId)) {
    throw new Error('"loaderId" must be a non-empty string');
  }
  return { frameId, ...(loaderId !== undefined ? { loaderId } : {}) };
}

/**
 * How long one browser.frames.read keeps starting frame reads: well inside the
 * client's 10 s RPC timeout, so a call never outlives the snapshot that asked.
 */
export const FRAMES_READ_DEADLINE_MS = 6000;
/** Earlier refs one frame may name, and the longest role or name in them. */
const FRAME_PRIOR_CAP = 5000;
const FRAME_PRIOR_TEXT_CAP = 1000;

interface FramesReadRequest {
  frames: Array<{ frameId: string; loaderId: string; prior: RefDescriptor[] }>;
  seed: number;
  filter?: 'interactive';
  q?: string;
  /** UTF-8 bytes of listing text after which no further frame is read. */
  budget?: number;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isBoundedText = (v: unknown): v is string => typeof v === 'string' && v.length <= FRAME_PRIOR_TEXT_CAP;

/**
 * browser.frames.read's params, checked field by field. It reads with the one
 * listing expression main builds; a caller's `expression` is refused, here or
 * on a frame, so the method can never become a way to run page code.
 */
function framesReadParams(params: Record<string, unknown>): FramesReadRequest {
  const bad = (what: string) => new Error(`browser.frames.read: ${what}`);
  const noCode = bad('takes no expression; it reads with the listing main builds');
  if ('expression' in params) throw noCode;
  const frames = params['frames'];
  if (!Array.isArray(frames) || frames.length === 0) throw bad('"frames" must be a non-empty array');
  if (frames.length > RPC_FRAME_CAP) throw bad(`at most ${RPC_FRAME_CAP} frames per call`);
  if (!isCount(params['seed'])) throw bad('"seed" must be a non-negative integer');
  const filter = params['filter'];
  if (filter !== undefined && filter !== 'interactive') throw bad('"filter" must be "interactive" when given');
  const q = params['q'];
  if (q !== undefined && !isBoundedText(q)) throw bad('"q" must be a short text when given');
  const budget = params['budget'];
  if (budget !== undefined && !(isCount(budget) && budget > 0)) throw bad('"budget" must be a positive integer when given');
  return {
    seed: params['seed'],
    ...(filter ? { filter } : {}),
    ...(q ? { q } : {}),
    ...(budget !== undefined ? { budget } : {}),
    frames: frames.map((raw: unknown) => {
      if (raw === null || typeof raw !== 'object') throw bad('each frame is {frameId, loaderId, prior?}');
      const f = raw as Record<string, unknown>;
      if ('expression' in f) throw noCode;
      if (typeof f['frameId'] !== 'string' || !f['frameId']) throw bad('"frameId" must be a non-empty string');
      // Always the document the snapshot listed: the check cannot be left off here.
      if (typeof f['loaderId'] !== 'string' || !f['loaderId']) throw bad('"loaderId" must be a non-empty string');
      const prior = f['prior'] ?? [];
      if (!Array.isArray(prior) || prior.length > FRAME_PRIOR_CAP) throw bad(`"prior" must be an array of at most ${FRAME_PRIOR_CAP}`);
      return {
        frameId: f['frameId'],
        loaderId: f['loaderId'],
        prior: prior.map((p: unknown) => {
          const d = (p ?? {}) as Record<string, unknown>;
          if (!isCount(d['ref']) || !isCount(d['kindIndex']) || !isBoundedText(d['role']) || !isBoundedText(d['name'])) {
            throw bad('each prior entry is {ref, role, name, kindIndex}');
          }
          return { ref: d['ref'], role: d['role'], name: d['name'], kindIndex: d['kindIndex'] };
        }),
      };
    }),
  };
}

/**
 * List each frame's document in its own isolated world, in order, each one
 * numbering its new elements on from where the previous one stopped. An error
 * is reduced to its kind: a read's error text can carry page content. Reading
 * stops at the byte budget, at the deadline, or when the caller has hung up
 * (an abandoned snapshot must not go on stamping numbers into frames); the
 * frames left are answered `unread`.
 */
async function readFrameListings(
  wc: WebContents,
  req: FramesReadRequest,
  signal: AbortSignal | undefined,
): Promise<{ frames: RpcFrameAnswer[]; nextRef: number }> {
  const send = cdpSendOf(wc);
  const worlds = readWorldsOf(wc);
  const deadline = Date.now() + FRAMES_READ_DEADLINE_MS;
  let seed = req.seed;
  let spent = 0;
  const frames: RpcFrameAnswer[] = [];
  for (const f of req.frames) {
    if (req.budget !== undefined && spent >= req.budget) {
      frames.push({ unread: 'budget' });
      continue;
    }
    if (signal?.aborted || Date.now() >= deadline) {
      frames.push({ unread: 'time' });
      continue;
    }
    // Bounded by the deadline: Chrome stops the script then, the wait ends
    // then, and a listing that only starts after it touches nothing.
    const expression = buildDomSnapshotExpression(undefined, {
      ...(req.filter ? { filter: req.filter } : {}),
      ...(req.q ? { q: req.q } : {}),
      frame: { seed, prior: f.prior, notAfter: deadline },
      withEntries: true,
    });
    try {
      const answer = await evaluateInFrame(send, worlds, f.frameId, expression, f.loaderId, deadline - Date.now());
      if ('unreachable' in answer) {
        frames.push({ unreachable: true });
        continue;
      }
      if (answer.value === null) {
        frames.push({ unread: 'time' });
        continue;
      }
      const payload = readDomSnapshotPayload(answer.value);
      for (const e of payload.entries) if (e.ref + 1 > seed) seed = e.ref + 1;
      spent += Buffer.byteLength(payload.text, 'utf8');
      frames.push({ value: answer.value });
    } catch (err) {
      frames.push(isFrameGoneError(err) ? { gone: true } : Date.now() >= deadline ? { unread: 'time' } : { failed: true });
    }
  }
  return { frames, nextRef: seed };
}

/**
 * Where to press on `selector` inside a frame, after checking the hit.
 *
 * The same contract as approachElement, with the check made BEFORE the pointer
 * moves as well as after: a point that is not on the target is refused rather
 * than pressed, and one re-resolution is allowed when the target moved while
 * the pointer walked. `approach: false` (a touchscreen) skips the walk.
 */
async function frameTargetPoint(
  wc: WebContents,
  webContentsId: number,
  frame: { frameId: string; loaderId?: string },
  selector: string,
  method: string,
  approach: boolean,
): Promise<FramePoint> {
  const send = cdpSendOf(wc);
  const resolveOnce = async (): Promise<{ target: FrameTarget; point: FramePoint }> => {
    const target = await FrameTarget.resolve(send, frameWorldsOf(wc), frame.frameId, frame.loaderId, selector);
    if (target === null) throw new Error(`Element not found in the frame: ${selector}`);
    if (!(target instanceof FrameTarget)) throw new Error(`${method}: the frame cannot be reached (${target.unreachable})`);
    const point = await target.point();
    if (!point) {
      await target.release();
      throw new Error(`Element not found in the frame: ${selector} has no area`);
    }
    return { target, point };
  };
  const refuse = (point: FramePoint) => new Error(
    `${method}: ${selector} in the frame is not the element at (${Math.round(point.x)}, ${Math.round(point.y)}) ` +
    `— it is moving, or something is covering it. Refusing to click what is there instead.`,
  );
  let { target, point } = await resolveOnce();
  try {
    if (!(await target.hits(point))) throw refuse(point);
    if (!approach) return point;
    await movePointerTo(wc, webContentsId, point.x, point.y);
    if (await target.hits(point)) return point;
  } finally {
    await target.release();
  }
  ({ target, point } = await resolveOnce());
  try {
    await movePointerTo(wc, webContentsId, point.x, point.y);
    if (!(await target.hits(point))) throw refuse(point);
    return point;
  } finally {
    await target.release();
  }
}

/** Whether `point` is still on `selector` in that frame. */
async function frameTargetHit(wc: WebContents, frame: { frameId: string; loaderId?: string }, selector: string, point: FramePoint): Promise<boolean> {
  const target = await FrameTarget.resolve(cdpSendOf(wc), frameWorldsOf(wc), frame.frameId, frame.loaderId, selector);
  if (!(target instanceof FrameTarget)) return false;
  try {
    return await target.hits(point);
  } finally {
    await target.release();
  }
}

/** The intermediate points between two positions, step count from the distance. */
function pointerPath(from: Point, to: Point): Point[] {
  return approachPath(from, to);
}

/**
 * Walk the pointer to (x, y) with intermediate `mouseMoved` events, then record
 * where it ended up.
 */
async function movePointerTo(
  wc: WebContents,
  webContentsId: number,
  x: number,
  y: number,
): Promise<void> {
  const from = pointerPositions.get(webContentsId) ?? defaultStartPoint();
  for (const point of pointerPath(from, { x, y })) {
    await sendInput(wc, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: point.x, y: point.y,
    });
  }
  setPointerPosition(wc, webContentsId, { x, y });
}
// CDP event capture for browser_console / browser_network / browser_response_body
// on the RPC lane, which serves whenever the engine holds no Playwright Page for
// the guest (#106). Lazy: enables domains on first drain call.
const captureManager = new BrowserCaptureManager();

/**
 * browser.screenshot re-encode helpers. browser_screenshot downscales rather
 * than refusing an over-ceiling capture (owner decision: no capability
 * regression), and this is the only process that holds the pixels, so the
 * JPEG/scale pass runs here. Both knobs are clamped, never rejected: a bad
 * number degrades to a sane capture instead of failing the call.
 */
function clampScreenshotQuality(requested: unknown): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return 80;
  return Math.min(100, Math.max(1, Math.round(requested)));
}

function clampScreenshotScale(requested: unknown): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return 1;
  return Math.min(1, Math.max(0.05, requested));
}

function reencodeNativeImage(
  image: Electron.NativeImage,
  quality: number,
  scale: number,
): { data: string; mimeType: string } {
  const sized = image.getSize();
  const scaled =
    scale < 1 && sized.width > 0
      ? image.resize({
          width: Math.max(1, Math.round(sized.width * scale)),
          quality: 'good',
        })
      : image;
  return { data: scaled.toJPEG(quality).toString('base64'), mimeType: 'image/jpeg' };
}

function reencodeCapture(
  png: Buffer,
  quality: number,
  scale: number,
): { data: string; mimeType: string } {
  return reencodeNativeImage(nativeImage.createFromBuffer(png), quality, scale);
}

// #529: how long browser.screenshot waits on CDP Page.captureScreenshot before
// falling back to webContents.capturePage(). Generous against slow-but-alive
// captures (a healthy one returns in <100ms) while keeping the worst case far
// under callers' RPC timeouts.
const CDP_SCREENSHOT_TIMEOUT_MS = 2_500;
// Bound for every page read browser.help.* makes (the URL/condition probe, the
// outline, the un-outline). Deliberately short: the request's own RPC reply
// waits on one of these and the MCP client's request timeout is 10s, so a slow
// guest must cost the caller a missing `url`, never a dropped reply.
const HELP_EVALUATE_TIMEOUT_MS = 2_000;
// Bound for raising the surface. `sendToRenderer`'s own default is 5s, which
// plus the outline read would leave the reply uncomfortably close to the
// client's 10s ceiling — and a focus that has not landed in two seconds is not
// going to.
const HELP_REVEAL_TIMEOUT_MS = 2_000;
// Bound for the capturePage fallback — it can hang on exactly the same guests.
const CAPTURE_PAGE_TIMEOUT_MS = 1_500;

// Bound for measuring the element: an open dialog or a long task blocks it.
const ELEMENT_MEASURE_TIMEOUT_MS = 2_000;

/** Where one element sits, measured after scrolling it into view. CSS px. */
interface ElementCaptureBox {
  /** In the viewport. */
  rect: PixelRect;
  /** The same box in document coordinates, which is what a CDP clip takes. */
  page: PixelRect;
  /** The viewport, CSS px. */
  viewport: PixelRect;
  /** Whether the whole box is in the viewport. */
  inViewport: boolean;
}

function contains(outer: PixelRect, inner: PixelRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

async function measureElementForCapture(wc: WebContents, selector: string): Promise<ElementCaptureBox> {
  const answer = await withDeadline(
    (wc.debugger.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { missing: true };
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return { empty: true };
        return { x: r.x, y: r.y, width: r.width, height: r.height,
          scrollX: window.scrollX, scrollY: window.scrollY,
          vw: window.innerWidth, vh: window.innerHeight };
      })()`,
      returnByValue: true,
    }) as Promise<{
      result?: { value?: { missing?: true; empty?: true; x?: number; y?: number; width?: number; height?: number;
        scrollX?: number; scrollY?: number; vw?: number; vh?: number } };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    }>).then((res) => ({ res }), (error: unknown) => ({ error })),
    ELEMENT_MEASURE_TIMEOUT_MS,
    null,
  );
  if (!answer) {
    throw new Error(
      `browser.screenshot: the page did not answer while ${selector} was measured (an open dialog or a busy page blocks it). ` +
      'Retry once the page is idle, or omit ref to capture the viewport.',
    );
  }
  if ('error' in answer) throw answer.error;
  const res = answer.res;
  if (res.exceptionDetails) {
    throw new Error(`browser.screenshot: invalid selector ${selector}: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'error'}`);
  }
  const v = res.result?.value;
  if (!v || v.missing) {
    throw new Error(`browser.screenshot: no element matches ${selector} — the ref may be stale; take a new browser_snapshot.`);
  }
  if (v.empty) throw new Error(`browser.screenshot: the element ${selector} has no area to capture.`);
  const rect = { x: v.x ?? 0, y: v.y ?? 0, width: v.width ?? 0, height: v.height ?? 0 };
  const viewport = { x: 0, y: 0, width: v.vw ?? 0, height: v.vh ?? 0 };
  return {
    rect,
    page: { ...rect, x: rect.x + (v.scrollX ?? 0), y: rect.y + (v.scrollY ?? 0) },
    viewport,
    inViewport: contains(viewport, rect),
  };
}

/**
 * One element's pixels, cropped to its box. Never the viewport: a crop that no
 * capture path can produce is an error, not a wider picture.
 */
async function captureElement(
  wc: WebContents,
  selector: string,
  encode: { jpeg: boolean; quality: number; scale: number },
): Promise<{ data: string; mimeType?: string }> {
  const box = await measureElementForCapture(wc, selector);
  const shot = await withDeadline(
    wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png',
      // In zoomed pixels: under page zoom the clip is not in CSS px.
      clip: { ...scaleRect(box.page, pageZoom(wc)), scale: 1 },
      // Only for an element that doesn't fit: it resizes the viewport to the
      // document, which moves fixed and sticky elements and reflows 100vh.
      ...(!box.inViewport && { captureBeyondViewport: true }),
    }) as Promise<{ data?: unknown }>,
    CDP_SCREENSHOT_TIMEOUT_MS,
    null,
  );
  if (shot && typeof shot.data === 'string') {
    return encode.jpeg ? reencodeCapture(Buffer.from(shot.data, 'base64'), encode.quality, encode.scale) : { data: shot.data };
  }
  // #529: the CDP capture hung or failed. capturePage reads back only what is
  // on screen, so it can stand in only for a box that is entirely there,
  // judged in the drawn pixels it crops in.
  const drawn = viewRect(wc, box.rect);
  const drawnViewport = viewRect(wc, box.viewport);
  if (!contains(drawnViewport, drawn)) {
    throw new Error(
      `browser.screenshot: the capture did not answer and ${selector} does not fit on screen, so it cannot be cropped from the visible area. ` +
      'Bring the workspace to front and retry, or omit ref to capture the viewport.',
    );
  }
  const image = await withDeadline(wc.capturePage(drawn), CAPTURE_PAGE_TIMEOUT_MS, null);
  if (image && !image.isEmpty()) {
    return encode.jpeg ? reencodeNativeImage(image, encode.quality, encode.scale) : { data: image.toPNG().toString('base64') };
  }
  throw new Error(
    'browser.screenshot: the guest is not producing frames (its pane is likely in a hidden workspace — #529). ' +
    'Bring the workspace to front (workspace.focus / pane_focus) and retry.',
  );
}
/** Longest a browser.lease.renew may park on its lease (`waitMs`), well inside
 *  the lease TTL so the parked call is itself the renewal. */
const LEASE_WATCH_MAX_MS = 8_000;
/** How long a gone guest may take to register again (a remount after a pane
 *  move) before its tab's agent control is forgotten as closed. */
const AGENT_CONTROL_CLOSE_GRACE_MS = 30_000;

/**
 * Wait for `work`, or until `signal` aborts, whichever is first. The abort
 * listener is removed either way: the signal lives as long as the caller's
 * socket, and each parked renew would otherwise leave one behind on it.
 */
export async function untilAborted(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) {
    await work;
    return;
  }
  if (signal.aborted) return;
  let release = (): void => undefined;
  const aborted = new Promise<void>((resolve) => {
    release = () => resolve();
    signal.addEventListener('abort', release, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', release);
  }
}

/**
 * Caller-facing text for a refused scope decision.
 *
 * Same contract as `noTargetError`: name the refusal, say it is terminal, and
 * say what the caller can do instead. Never name another workspace or its URL —
 * a refusal must not become the enumeration primitive it exists to prevent.
 * `pinnedWorkspaceId` is the caller's own binding, but it is still left out so
 * every branch has one disclosure rule instead of two.
 */
const SCOPE_REFUSAL_REMEDY: Record<BrowserScopeShadowReason, string> = {
  'caller-context-unavailable':
    'this call arrived without a caller context, so no workspace can be resolved for it',
  'caller-origin-unsupported':
    'browser surfaces are reachable only from this machine',
  'pinned-source-unqualified':
    'a workspace-pinned caller must arrive on the local wmux wire',
  'pinned-workspace-mismatch':
    'address a surface in the workspace your token is bound to',
  'hosted-source-unqualified':
    'a host-bound caller must arrive through the in-process plugin host',
  'hosted-workspace-unbound':
    'the plugin host has no active workspace to resolve this call against',
  'hosted-workspace-mismatch':
    'omit workspaceId and this resolves to the workspace you are hosted in',
  'verified-workspace-mismatch':
    'omit workspaceId and this resolves to the workspace you claimed',
  'verified-claim-stale':
    'the workspace you claimed is gone; the wmux MCP server claims again on its next call, ' +
    'otherwise call mcp.claimWorkspace again to get a new one',
  // The two refusals a caller without a recorded identity receives, so they
  // have to teach rather than just refuse: a workspaceId in the params is not
  // enough on its own, and the message says what is.
  'legacy-workspace-unresolved':
    'browser calls act on the workspace wmux verifies for the caller, and this call carries no ' +
    'identity envelope. Call from the wmux MCP server inside a wmux pane, or claim a workspace ' +
    'with mcp.claimWorkspace',
  'workspace-unresolved':
    'browser calls act on the workspace wmux verifies for the caller, and this call carries no ' +
    'verified workspace (a workspaceId in the params only narrows one). Call from the wmux MCP ' +
    'server inside a wmux pane, or claim a workspace with mcp.claimWorkspace. An agent started ' +
    'before wmux was updated still runs the older wmux MCP server: restart that agent',
};

export function scopeRefusalError(
  method: string,
  reason: BrowserScopeShadowReason,
): Error {
  return new Error(
    `${method}: BROWSER_SCOPE_REFUSED: ${SCOPE_REFUSAL_REMEDY[reason]}. ` +
      `Do not retry unchanged.`,
  );
}

/** The browser worker's methods that need no tab of its own when they name
 *  none. Any other one acts on its bot's tab or is refused. */
const NO_TAB_METHODS: ReadonlySet<string> = new Set([
  'browser.open', 'browser.tabs', 'browser.surface.adopt', 'browser.navigationPolicy.get', 'browser.cdp.info',
  'browser.lease.renew', 'browser.lease.release', 'browser.help.status', 'browser.help.cancel',
]);

/** What the window is told of the caller with a call that names a tab: whose
 *  bot tabs it may reach. It refuses any other bot's, one still loading (which
 *  main does not know yet) included. */
const botTabsOf = (ctx: RpcContext | undefined): { botTabs?: string } => {
  const botTabs = ctx?.operator === true ? 'any' : ctx?.browserWorker?.botId;
  return botTabs ? { botTabs } : {};
};

export function registerBrowserRpc(
  rawRouter: RpcRouter,
  getWindow: GetWindow,
  webviewCdpManager: WebviewCdpManager,
  backendStore?: BrowserBackendStore,
  browserScopeShadowSink?: (input: BrowserScopeShadowInput) => void,
  // `mcp.mode` getter. Kept in the signature for the existing wiring, but the
  // browser scope no longer reads it: the workspace comes from the verified
  // identity in both modes (see `scopeFor`).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _getEnforcementMode: () => EnforcementMode = () => 'shadow',
  // 'chrome' backend (Phase 2/2.5): per-profile real-Chrome instances behind
  // a workspace-binding registry. Optional so older wirings/tests keep
  // working; chrome-mode calls without it fail with a clear message.
  chromeRegistry?: ChromeLauncherRegistry,
  // The persisted `siteMemoryEnabled` toggle, read lazily per call (the
  // SessionManager targeted-read pattern). The MCP process is a separate
  // process and cannot see session settings, so this — the RPC handler — is
  // the ONE place the flag is judged. Absent hook or null value means the
  // default, which is ON.
  readSiteMemoryEnabled: () => boolean | null = () => null,
  // The persisted `siteGuidesEnabled` toggle, same lazy read. Absent hook or
  // null value means the default, which is OFF.
  readSiteGuidesEnabled: () => boolean | null = () => null,
  // Live-Chrome agent window: asks the human to lend the agent one of THEIR
  // tabs, through the existing MCP approval pipeline. Absent means nobody can
  // be asked, so `browser_tabs borrow` refuses rather than granting silently.
  requestBorrowApproval?: BorrowApprovalRequester,
  // Protected browser panes: the main-owned policy store and the pane → profile
  // bindings it is resolved against. Absent (older wirings, most tests) means no
  // pane is ever protected and the gate below is never reached.
  browserPolicy?: BrowserPolicyWiring,
  // Returns the HelpRequests store (browser_request_help) so main/index.ts can
  // wire the renderer's Done/Cancel IPC to the same instance the RPC handlers
  // below opened the request on. A store hung off module scope could not see
  // `getWindow` or the CDP manager, and a second instance would answer for
  // requests it never created.
  //
  // Agent control of in-app browser tabs (Stop / Take over in the pane). Asked
  // before an agent action takes its lease on a resolved surface; absent means
  // every tab is under agent control, as before.
  agentControl?: Pick<BrowserAgentControl, 'refusal' | 'watch' | 'get' | 'forget' | 'list'>,
): HelpRequests {
  const getActivePartition = (): string => profileManager.getActiveProfile().partition;
  /** The partition a new tab of this caller gets: a browser worker's is its
   *  bot's own, everyone else's the active profile's. */
  const partitionFor = (ctx: RpcContext | undefined): string => ctx?.browserWorker?.partition ?? getActivePartition();

  // ── #517 backend fork ────────────────────────────────────────────────────
  //
  //   browser.open (RPC, main)
  //     │
  //     ├─ backend()                     ── main-owned, read sync at boot; no gate
  //     │
  //     ├─ 'builtin' ──► existing path, untouched: sendToRenderer
  //     │                → openUrlInBrowserPaneImpl → <webview>
  //     │
  //     └─ 'external' ─► validateResolvedNavigationUrl(url)
  //                      └─ ok → shell.openExternal(url)
  //                              → { backend:'external', opened:true, url }
  //
  // External mode is fire-and-forget: no surface, no pane, no tracking. Tools
  // that need a live page fail closed with the shared contract error — never a
  // generic target-miss, never a silent fallback onto another builtin surface.
  const backend = () => backendStore?.get() ?? 'builtin';

  // ── Which Chrome a call drives (the ONE resolution point) ───────────────
  //
  // The CALLING pane's profile when it has one, else its workspace's binding,
  // else 'default'. Every binding is user-set (workspace card, pane menu) and
  // never agent-selectable, so pane 1 drives its own signed-in Chrome and pane
  // 2 its own. Handlers resolve once per call and pass the result down; none
  // of them reads the registry's bindings on its own.
  //
  // The pane is looked up only when the workspace HAS pane bindings, so every
  // other workspace pays nothing. When it does and the caller's pane cannot be
  // identified, the call is refused rather than run in the workspace profile:
  // that would post, buy or message as a different account than the pane was
  // bound to.

  interface ChromeProfileChoice {
    profile: string;
    /** The profile is the calling pane's exclusive one (R4 opener rule). */
    paneBound: boolean;
    callerPtyId?: string;
    /** The calling pane, when the call resolved through pane bindings. */
    paneId?: string;
  }
  interface ChromeCaller extends ChromeProfileChoice {
    client: ChromeBackendClient;
  }

  /** The profile only — creates no launcher, so status probes can use it. */
  const resolveChromeProfile = async (
    method: string,
    ctx: RpcContext | undefined,
    workspaceId: string | undefined,
  ): Promise<ChromeProfileChoice> => {
    if (!chromeRegistry) {
      throw new Error(`${method}: browser backend is 'chrome' but no Chrome launcher is wired in this build.`);
    }
    const callerPtyId = callerPaneOf(ctx);
    // The human at the UI (operator lane) and an approved in-process plugin
    // (hosted lane) are not any pane's agent: with no PTY to speak for, they
    // act in the workspace's profile. Only wire callers fail closed below.
    const inProcessWithoutPane = (ctx?.operator === true || isHostedCaller(ctx)) && !callerPtyId;
    if (!workspaceId || inProcessWithoutPane || !chromeRegistry.hasPaneBindings(workspaceId)) {
      return { profile: chromeRegistry.profileFor(workspaceId), paneBound: false, ...(callerPtyId && { callerPtyId }) };
    }
    // The pane the protected gate attested for this call (a protected pane,
    // or a scheduled run acting as one) wins over any renderer lookup.
    const attested = ctx ? protectedPanes.get(ctx) : undefined;
    let paneId: string | null = attested && attested.workspaceId === workspaceId ? attested.paneId : null;
    if (!paneId && callerPtyId) {
      try {
        paneId = await resolvePaneForPty(getWindow, callerPtyId, workspaceId);
      } catch {
        paneId = null; // renderer gone: unidentified, same as a miss
      }
    }
    if (!paneId) {
      throw new Error(
        `${method}: ${PANE_PROFILE_UNRESOLVED_CODE}: panes in this workspace have their own Chrome ` +
          'profiles, and the calling pane could not be identified, so no browser was used. Run the ' +
          'agent from a wmux pane terminal. Do not retry unchanged.',
      );
    }
    const profile = chromeRegistry.profileFor(workspaceId, paneId);
    return { profile, paneBound: chromeRegistry.isPaneBound(profile), callerPtyId, paneId };
  };

  const resolveChromeClient = async (
    method: string,
    ctx: RpcContext | undefined,
    workspaceId: string | undefined,
  ): Promise<ChromeCaller> => {
    const choice = await resolveChromeProfile(method, ctx, workspaceId);
    noteChromeProfileUse({
      profile: choice.profile,
      ...(workspaceId ? { workspaceId } : {}),
      ...(choice.paneId ? { paneId: choice.paneId } : {}),
      ...(choice.callerPtyId ? { callerPtyId: choice.callerPtyId } : {}),
    });
    // resolveChromeProfile threw already when no registry is wired.
    return { ...choice, client: (chromeRegistry as ChromeLauncherRegistry).forProfile(choice.profile) };
  };

  /** A per-call memo of `resolveChromeClient`: the write gate and the handler
   *  share one resolution, and a call that never needs Chrome pays nothing. */
  const chromeCallerOf = (
    method: string,
    ctx: RpcContext | undefined,
    workspaceId: string | undefined,
  ): (() => Promise<ChromeCaller>) => {
    let pending: Promise<ChromeCaller> | null = null;
    return () => (pending ??= resolveChromeClient(method, ctx, workspaceId));
  };

  // ── Protected panes: the upstream gate (every browser.* method) ─────────
  //
  // Wraps router.register, so no handler below can be registered around it.
  // On an install where no pane was ever protected `hasAnyHistory()` is false
  // and the gate returns before it touches anything else — no pane lookup, no
  // renderer IPC, no CDP. Otherwise it resolves the CALLING pane from main's
  // own attestation (callerPaneOf → resolvePaneForPty) and, for a protected
  // pane, refuses what that pane may not do before the handler runs.
  // What the operator's schedule grant reads to capture a browser identity:
  // the same policy store and profile bindings this gate resolves against.
  // A rebind or a move leaves the pane protected but unconfirmed: its memory
  // namespace is retired right then, so even a rebind back to the same
  // profile starts a fresh one.
  if (browserPolicy?.store.onChange) {
    const store = browserPolicy.store;
    const retire = () => {
      for (const paneId of Object.keys(browserPolicy.paneBindings())) {
        if (store.entryFor(paneId)?.needsConfirm === true) void getProfileNamespaceStore().retire(paneId);
      }
    };
    store.onChange?.(retire);
  }
  if (browserPolicy && chromeRegistry) {
    const registry = chromeRegistry;
    setBrowserIdentitySources({
      entryFor: (paneId) => browserPolicy.store.entryFor(paneId),
      profileFor: (workspaceId, paneId) => registry.profileFor(workspaceId, paneId),
      paneBindings: () => browserPolicy.paneBindings(),
    });
  }
  const protectedDecisions = new WeakMap<RpcContext, Extract<PanePolicyDecision, { kind: 'protected' }>>();
  /** Per call: the relay sweep mark and policy epoch at its start (a relay grant's basis check). */
  const grantMarks = new WeakMap<RpcContext, { sweep: number; epoch: number | undefined }>();
  /**
   * After a relay token is minted for `identity`: if what the caller was
   * resolved on went away while it was made (the policy moved, its workspace
   * or pane closed, a hold landed, its claim changed), the sweep for that
   * (relayClientTriggers) ran before the token existed, so the token goes now
   * and the call fails.
   */
  const withdrawIfBasisChanged = (method: string, ctx: RpcContext | undefined, identity: CallerIdentity): void => {
    const mark = ctx ? grantMarks.get(ctx) : undefined;
    if (!mark) return;
    const epochNow = browserPolicy?.store.epoch?.();
    if (relaySweptSince(mark.sweep, identity) || (epochNow !== undefined && epochNow !== mark.epoch)) {
      closeRelayClients((id) => id === identity, 'grant basis changed during the grant');
      throw new Error(`${method}: what this caller was resolved on changed while the relay token was made; ask again`);
    }
  };
  /** The attested pane behind a recorded protected decision (memory namespace). */
  const protectedPanes = new WeakMap<RpcContext, { workspaceId: string; paneId: string }>();

  const protectedGate = async (
    method: string,
    params: Record<string, unknown>,
    ctx: RpcContext | undefined,
  ): Promise<void> => {
    // A context may outlive one call; a decision is good for this call only.
    if (ctx) {
      protectedDecisions.delete(ctx);
      protectedPanes.delete(ctx);
    }
    const store = browserPolicy?.store;
    if (!store || (!store.hasAnyHistory() && !isRunCaller(ctx))) return;
    if (PROTECTED_GATE_EXEMPT.has(method) || !ctx) return;
    const decision = callerScope(ctx, params);
    // A refused caller is refused by the handler's own scopeFor, with its audit.
    if (decision.kind === 'rejected') return;
    const workspaceId = decision.workspaceId;
    const ptyId = callerPaneOf(ctx);
    // The human at the UI and an approved in-process plugin are not any pane's
    // agent; with no pane to speak for they act as the workspace, which can
    // never reach a protected pane's exclusive profile.
    if ((ctx.operator === true || isHostedCaller(ctx)) && !ptyId) return;
    if (!workspaceId) return;
    // A scheduled run acting as a protected pane's browser: its pane is the
    // one its live run's signed identity names (the daemon answers only for a
    // live run of its current incarnation), never whatever the renderer says
    // about the run's PTY.
    const runCaller = isRunCaller(ctx);
    let run: LiveRunIdentity | null = null;
    let paneId: string | null = null;
    if (ptyId && runCaller) {
      ({ run, paneId } = await identityRunPane(method, ptyId, workspaceId));
    } else if (ptyId) {
      try {
        paneId = await resolvePaneForPty(getWindow, ptyId, workspaceId);
      } catch {
        paneId = null;
      }
    }
    if (!paneId) {
      // Same meaning as PANE_PROFILE_UNRESOLVED: in a workspace that has (or
      // had) a protected pane, an unidentified caller could be that pane's
      // agent (an `auto-<runId>` PTY, a workspace-only claim). Never widen it
      // to the workspace default.
      if (runCaller || store.workspaceHasHistory(workspaceId)) {
        throw new Error(policyDeniedMessage(method, 'the calling pane could not be identified in a workspace with a protected browser pane'));
      }
      return;
    }
    const currentProfile = chromeRegistry?.profileFor(workspaceId, paneId);
    const binding = browserPolicy?.paneBindings()[paneId];
    const ownsProfile =
      !!currentProfile
      && !!binding
      && binding.workspaceId === workspaceId
      && binding.profile.toLowerCase() === currentProfile.toLowerCase();
    const pd = store.decisionFor(paneId, workspaceId, currentProfile, !!binding);
    if (run && waitsOnPerson(method, params)) {
      // Nobody is at the desk for a scheduled run: never leave it waiting.
      noteRunBrowserRefusal(run.runId, 'browser_needs_consent');
      throw new Error(needsConsentMessage(method, 'a scheduled run cannot wait for a person to answer in the browser'));
    }
    if (run) {
      // The run acts only under the identity the operator granted: the same
      // profile, still protected and confirmed, and that pane's policy as it
      // was (a change to another pane does not matter). Any change since
      // needs a new grant — refused now, recorded on the run,
      // never waited on.
      const why = staleRunIdentity(run, pd, currentProfile, store.entryFor(paneId), binding?.profile);
      if (why && pd.kind !== 'denied') {
        noteRunBrowserRefusal(run.runId, 'browser_needs_consent');
        throw new Error(needsConsentMessage(method, `${why}; grant the schedule again in wmux`));
      }
    }
    try {
      if (pd.kind === 'legacy') return;
      if (pd.kind === 'denied') throw new Error(policyDeniedMessage(method, pd.why));
      if (backend() !== 'chrome') {
        throw new Error(policyDeniedMessage(method, 'a protected pane runs only on the Chrome browser backend'));
      }
      if (!ownsProfile) {
        throw new Error(policyDeniedMessage(method, 'a protected pane needs a Chrome profile bound to that pane alone'));
      }
      if (PROTECTED_DENIED_METHODS.has(method)) {
        throw new Error(policyDeniedMessage(method, PROTECTED_DENIED_METHODS.get(method) as string));
      }
      // A named surface that lives anywhere but this pane's own Chrome — an
      // in-app browser tab (not behind the proxy, live or discarded) or another
      // profile's Chrome tab — is refused before any handler resolves it. An id
      // nothing knows falls through to the handler's own not-found answer.
      const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : '';
      const surfaceOwner = surfaceId ? chromeRegistry?.ownerOfSurface(surfaceId) : null;
      const elsewhere = surfaceOwner
        ? surfaceOwner.profile.toLowerCase() !== currentProfile?.toLowerCase()
        : !!surfaceId && (!!webviewCdpManager.getTarget(surfaceId, undefined) || webviewCdpManager.isDiscarded(surfaceId));
      if (elsewhere) {
        throw new Error(policyDeniedMessage(method, "that surface is not a tab of this pane's own protected Chrome"));
      }
      const target = protectedNavigationTarget(method, params);
      if (target !== null) {
        const verdict = navigationVerdict(compileHostPolicy(pd.hosts), target);
        if (!verdict.allowed) {
          throw new Error(policyDeniedMessage(method, navigationRefusal(verdict.reason, pd.confirmed)));
        }
      }
    } catch (err) {
      if (run) noteRunBrowserRefusal(run.runId, 'browser_policy_denied');
      throw err;
    }
    protectedDecisions.set(ctx, pd);
    protectedPanes.set(ctx, { workspaceId, paneId });
  };

  /** The protected decision the gate recorded for this call, if any. */
  const protectedDecisionOf = (ctx: RpcContext | undefined) => (ctx ? protectedDecisions.get(ctx) : undefined);

  // Computer use asks the same gate: from a protected pane its agent could
  // drive the pane's own Chrome window — DevTools, the address bar, a
  // javascript: URL — around every check above.
  browserPolicy?.exposeCallerProtection?.(async (method, ctx) => {
    const store = browserPolicy?.store;
    if (!store || !store.hasAnyHistory()) return null;
    if (!ctx) return 'the caller could not be identified';
    // The gate leaves an unscoped caller to the handler's own refusal; here
    // nothing else would refuse it, and it could be a protected pane's agent.
    if (callerScope(ctx, {}).kind === 'rejected') {
      return 'the calling pane could not be identified while a browser pane is protected';
    }
    try {
      await protectedGate(method, {}, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return message.startsWith(`${method}: `) ? message.slice(method.length + 2) : message;
    }
    const decided = protectedDecisionOf(ctx);
    protectedDecisions.delete(ctx);
    return decided ? "this pane's browser is protected" : null;
  });

  /**
   * A browser worker's call, held to its bot's own tabs. The tab it names (or,
   * naming none, its newest one) must run in the session of that bot's own
   * profile, checked here on every call before the handler sees it.
   */
  const botTabTasks = new Map<string, string>();
  /** Whether the window still holds a sleeping tab; a closed one is forgotten,
   *  so no call waits for it to wake. */
  const stillOpen = async (surfaceId: string, workspaceId: string): Promise<boolean> => {
    const rows = await sendToRenderer(getWindow, 'surface.list', { workspaceId, includeStashed: true }).catch(() => null);
    if (!Array.isArray(rows) || rows.some((r: { id?: unknown }) => r.id === surfaceId)) return true;
    webviewCdpManager.forget(surfaceId);
    return false;
  };
  const botTabCall = async (
    method: RpcMethod,
    params: Record<string, unknown>,
    grant: BrowserWorkerGrant,
  ): Promise<{ params: Record<string, unknown> } | { answer: unknown }> => {
    if (backend() !== 'builtin') {
      throw new Error(`${method}: a bot browses only in the built-in browser, and the app is set to another one (Settings, Browser). Do not retry; report it in your task.`);
    }
    if (!botPagesSupported()) throw new Error(`${method}: a bot browses only on macOS for now. Do not retry; report it in your task.`);
    if (params['private'] === true) throw new Error(`${method}: private tabs are not available to a browser worker.`);
    // The clipboard is the owner's: a page's paste event would hand it over.
    if (method === 'browser.press.cdp' && isPasteKey(String(params['key'] ?? ''))) {
      throw new Error(`${method}: pasting is not available to a browser worker; type the text with browser_type.`);
    }
    const { workspaceId, partition, botId, taskId } = grant;
    const own = (target: { surfaceId: string; webContentsId: number }): { params: Record<string, unknown> } | null => {
      if (!runsInPartition(webContents.fromId(target.webContentsId), partition)) return null;
      botTabTasks.delete(target.surfaceId);
      botTabTasks.set(target.surfaceId, taskId);
      if (botTabTasks.size > MAX_LIFECYCLE_TARGETS) botTabTasks.delete(botTabTasks.keys().next().value as string);
      return { params: { ...params, surfaceId: target.surfaceId } };
    };
    const notOwn = new Error(`${method}: BROWSER_NOT_OWNED: that tab is not one of this bot's own. Do not retry; use a tab from browser_tabs list.`);
    const named = typeof params['surfaceId'] === 'string' && params['surfaceId'] ? params['surfaceId'] : undefined;
    if (named) {
      let asleep = webviewCdpManager.isDiscarded(named);
      // Before the wake: a sleeping tab that is not this bot's stays asleep.
      if (asleep && (webviewCdpManager.botOfTab(named) !== botId || webviewCdpManager.workspaceOfTab(named) !== workspaceId)) throw notOwn;
      if (asleep) asleep = await stillOpen(named, workspaceId);
      const hold = agentControl?.refusal(named, method);
      if (hold) throw hold;
      const live = webviewCdpManager.getTarget(named, workspaceId);
      // A tab that closed: its last events, when it was this task's.
      if (method === 'browser.lifecycle.get' && !live && !asleep) {
        return botTabTasks.get(named) === taskId ? { params } : { answer: { entries: [] } };
      }
      // One just opened registers shortly.
      const target = live ?? (asleep
        ? await webviewCdpManager.ensureAwake(named, workspaceId)
        : await webviewCdpManager.waitForTarget(named, 3000, workspaceId).catch(() => null));
      if (!target) throw new Error(`${method}: BROWSER_NO_TARGET: that tab is closed or still loading. See browser_tabs list.`);
      const checked = own(target);
      if (!checked) throw notOwn;
      return checked;
    }
    // A question about policy only, not about a tab.
    if (NO_TAB_METHODS.has(method) || (method === 'browser.lease.acquire' && params['authorize'] === true)) return { params };
    const live = webviewCdpManager.listTargets().filter((t) => t.workspaceId === workspaceId && t.botId === botId).pop();
    const checked = live && own(live);
    if (checked) return checked;
    if (method === 'browser.lifecycle.get') {
      const last = [...botTabTasks].filter(([, task]) => task === taskId).pop()?.[0];
      return last ? { params: { ...params, surfaceId: last } } : { answer: { entries: [] } };
    }
    let sleeping = webviewCdpManager.sleepingBotTab(botId, workspaceId);
    while (sleeping && !(await stillOpen(sleeping, workspaceId))) sleeping = webviewCdpManager.sleepingBotTab(botId, workspaceId);
    const woken = sleeping ? await webviewCdpManager.ensureAwake(sleeping, workspaceId) : null;
    const wokenOwn = woken && own(woken);
    if (wokenOwn) return wokenOwn;
    // Asked before the first tab exists: nothing to lease.
    if (method === 'browser.lease.acquire') return { answer: { token: null } };
    throw new Error(`${method}: BROWSER_NO_TARGET: this bot has no browser tab open. Open one with browser_open first.`);
  };

  /** A link or a redirect may lead where the worker could not open a page
   *  itself: it neither acts nor looks there. One answer per address serves a
   *  while, since a wait asks many times a second. */
  const addressVerdicts = new Map<string, { at: number; refuse: string | null }>();
  const addressStop = async (method: RpcMethod, params: Record<string, unknown>, grant: BrowserWorkerGrant, until: number): Promise<void> => {
    // What it asks to open: this computer's own pages too are not a browser
    // task's. Any other verdict is the handler's to give.
    const asked = typeof params['url'] === 'string' && BOT_OPEN_METHODS.has(method) ? params['url'] : '';
    if (asked && (await settlesBy(until, leadsToThisComputer(asked), false))) throw new Error(`${method}: ${LOOPBACK_REFUSED}`);
    if (!BOT_INPUT_METHODS.has(method) && !BOT_LOOK_METHODS.has(method)) return;
    const target = webviewCdpManager.getTarget(typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined, grant.workspaceId);
    const url = (target && webContents.fromId(target.webContentsId))?.getURL() ?? '';
    if (!/^https?:/i.test(url)) return;
    let origin: string;
    try { origin = new URL(url).origin; } catch { return; }
    let verdict = addressVerdicts.get(origin);
    if (!verdict || Date.now() - verdict.at > ADDRESS_VERDICT_MS) {
      const late = Symbol('late');
      const r = await settlesBy<Awaited<ReturnType<typeof validateResolvedNavigationUrl>> | typeof late>(until, validateResolvedNavigationUrl(origin, navigationPolicy()), late);
      const own = r === late ? late : await settlesBy<boolean | typeof late>(until, leadsToThisComputer(origin), late);
      if (r === late || own === late) throw new Error(`${method}: BROWSER_PAGE_BUSY: the page's address could not be checked in time, so nothing was done. Try again.`);
      // An address that does not resolve now shows no page of its own.
      verdict = { at: Date.now(), refuse: own ? LOOPBACK_REFUSED : r.valid || r.unresolved ? null : `BROWSER_ADDRESS_REFUSED: the page led to an address a browser worker may not open (${r.reason ?? 'not allowed'}). Go back, or open another page.` };
      addressVerdicts.delete(origin);
      addressVerdicts.set(origin, verdict);
      if (addressVerdicts.size > MAX_LIFECYCLE_TARGETS) addressVerdicts.delete(addressVerdicts.keys().next().value as string);
    }
    if (verdict.refuse) throw new Error(`${method}: ${verdict.refuse}`);
  };

  /** On a page that takes a payment a browser worker's input is refused and
   *  the owner is asked to finish there. It never sees a card number: it does
   *  not look at the tab while they do, nor while a card field holds
   *  something, and takes no picture of such a page (a payment form of
   *  another site cannot be read, so whether it is filled is not known). */
  /** Tabs that showed a payment (paymentPageOf `strict`). */
  const paidTabs = new Set<string>();
  const paymentStop = async (method: RpcMethod, params: Record<string, unknown>, grant: BrowserWorkerGrant, ctx: RpcContext, until = Date.now() + WORKER_STOP_MS, wait = true): Promise<void> => {
    // A yes prepared for the page's next question acts as a press does.
    const input = BOT_INPUT_METHODS.has(method) || (method === 'browser.evaluate' && params['input'] === true)
      || (method === 'browser.dialog.arm' && params['accept'] === true);
    // Leaving or closing the page would cut the owner's payment off half way.
    const leaves = BOT_LEAVE_METHODS.has(method) || (method === 'browser.tabs' && params['action'] === 'close');
    if (!input && !leaves && !BOT_LOOK_METHODS.has(method)) return;
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : '';
    const { workspaceId } = grant;
    const stop = (): Error => new Error(`${method}: BROWSER_PAYMENT_PAGE: this page takes a payment, so it is the owner's to finish, and wmux asked them. Do not retry; call browser_request_help, which waits for their answer, then take a new snapshot.`);
    if (helpRequests.pendingPayment(workspaceId, surfaceId)) throw stop();
    if (leaves) return;
    const target = webviewCdpManager.getTarget(surfaceId, workspaceId);
    const wc = target ? webContents.fromId(target.webContentsId) : undefined;
    if (!wc || wc.isDestroyed()) return; // the handler says so
    const send = cdpSendOf(wc);
    const look = () => settlesBy(until, paymentPageOf({
      addresses: () => wc.mainFrame.framesInSubtree.map((f) => f.url),
      topFrameId: async () => ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id,
      send,
      worlds: frameWorldsOf(wc),
      strict: paidTabs.has(surfaceId),
      others: frameSessionsOf(wc).all().map((id): CdpSend => (m, p) => wc.debugger.sendCommand(m, p, id) as Promise<unknown>),
    }), { found: 'unknown' as const, ageMs: 0 });
    let { found, ageMs } = await look();
    // A payment form is often added a moment after the page: input waits until
    // the page has been there a while, then looks again. Past `until` nothing
    // is sent: the caller may have given up on this call and try again.
    while (wait && input && found === 'none' && ageMs < PAGE_SETTLE_MS && Date.now() + PAGE_SETTLE_MS - ageMs < until) {
      await new Promise((resolve) => setTimeout(resolve, PAGE_SETTLE_MS - ageMs));
      ({ found, ageMs } = await look());
    }
    if (input && found === 'none' && ageMs < PAGE_SETTLE_MS) found = 'unknown';
    if (found === 'none' || (found === 'payment' && !input && method !== 'browser.screenshot')) return;
    if (found === 'unknown') throw new Error(`${method}: BROWSER_PAGE_BUSY: the page did not answer or has just changed, so nothing was sent to it. Take a new snapshot, then try again.`);
    if (!input) {
      throw new Error(`${method}: BROWSER_PAYMENT_PAGE: ${found === 'filled'
        ? 'a card field of this page is filled in, so the page is not shown to you. Go on from another page, or report where you stopped.'
        : 'no picture is taken of a page that takes a payment. Read it with browser_snapshot.'}`);
    }
    const origin = browserHelpOrigin(wc.getURL());
    paidTabs.add(surfaceId);
    try {
      helpRequests.create({
        workspaceId,
        surfaceId,
        kind: 'payment',
        prompt: BROWSER_HELP_PAYMENT_PROMPT,
        ...(grant.fromOutside && { outside: true as const }),
        timeoutMs: BROWSER_HELP_MAX_TIMEOUT_MS,
        ...(callerPaneOf(ctx) !== undefined && { requesterPtyId: callerPaneOf(ctx) }),
        ...(origin !== undefined && { origin }),
      });
    } catch (err) {
      // Another request of this tab is open: the owner is asked already.
      if (!(err instanceof HelpAlreadyPendingError)) throw err;
      throw stop();
    }
    void revealHelpSurface(workspaceId, surfaceId, BROWSER_HELP_PAYMENT_PROMPT, () => Promise.reject(new Error('built-in only')));
    throw stop();
  };

  /** What stops a browser worker's call. The address is read again after the
   *  payment check, whose wait is long enough for a page to lead elsewhere. */
  const workerStop = async (method: RpcMethod, params: Record<string, unknown>, grant: BrowserWorkerGrant, ctx: RpcContext, stopMs = WORKER_STOP_MS, wait = true): Promise<void> => {
    const until = Math.min(Date.now() + stopMs, inputDeadline(ctx));
    await addressStop(method, params, grant, until);
    await paymentStop(method, params, grant, ctx, until, wait);
    await addressStop(method, params, grant, until);
  };
  /** Once more right before a press, whose way to the target takes a moment.
   *  No waiting here: a page that is new by now is not the one the target was
   *  found on, so nothing is pressed. `onTarget`: the page may also have
   *  moved under the point meanwhile (a banner came in). */
  const pressStop = async (method: RpcMethod, params: Record<string, unknown>, surfaceId: string, ctx: RpcContext | undefined, onTarget: () => Promise<boolean>): Promise<void> => {
    if (!ctx?.browserWorker) return;
    await workerStop(method, { ...params, surfaceId }, ctx.browserWorker, ctx, PRESS_STOP_MS, false);
    if (!(await onTarget())) throw new Error(`${method}: the target moved, or something came over it, so nothing was pressed. Take a new snapshot, then try again.`);
    inputInTime(method, ctx);
  };

  /** A call that names a bot's tab and is not that bot's worker's (which
   *  botTabCall answers) nor the owner's: null, or its refusal. */
  const botTabRefusal = (method: RpcMethod, params: Record<string, unknown>, ctx: RpcContext | undefined): Error | null => {
    const named = params['surfaceId'];
    if (ctx?.operator === true || typeof named !== 'string' || !named || !webviewCdpManager.botOfTab(named)) return null;
    return new Error(`${method}: BROWSER_NOT_OWNED: that tab is a bot's own. Do not retry; use a tab from browser_tabs list.`);
  };

  /** The live pages of the bot a worker works for. */
  const botPagesNow = (grant: BrowserWorkerGrant): WebContents[] => webviewCdpManager.listTargets()
    .filter((t) => webviewCdpManager.botOfTab?.(t.surfaceId) === grant.botId)
    .flatMap((t) => webContents.fromId(t.webContentsId) ?? []);

  /** The person types or taps in a bot's tab from their phone: what they put in
   *  is theirs, as in the window (BotPages.show). Before the input. */
  const personInTab = (method: RpcMethod, params: Record<string, unknown>, ctx: RpcContext | undefined): void => {
    if (!ctx?.person || !BOT_INPUT_METHODS.has(method)) return;
    const target = webviewCdpManager.getTarget(typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined, typeof params['workspaceId'] === 'string' ? params['workspaceId'] : undefined);
    const page = target && webviewCdpManager.botOfTab?.(target.surfaceId) ? webContents.fromId(target.webContentsId) : undefined;
    if (!target || !page || page.isDestroyed()) return;
    personActs(page);
    noteOwnerActedInTab(target.surfaceId);
  };

  const router: Pick<RpcRouter, 'register'> = {
    register: (method, handler) =>
      rawRouter.register(method, (params, ctx) => {
        if (ctx?.browserWorker) {
          inputDeadlines.set(ctx, Date.now() + WORKER_INPUT_MS);
          return botTabCall(method, params, ctx.browserWorker)
            .then(async (own) => {
              if (!('answer' in own)) await workerStop(method, own.params, ctx.browserWorker as BrowserWorkerGrant, ctx);
              return own;
            })
            // The browser_tabs tool shows a thrown error as a passing fault.
            .catch((err) => {
              if (method !== 'browser.tabs') throw err;
              return { answer: browserTabsError('BROWSER_TABS_SCOPE_REFUSED', err instanceof Error ? err.message : String(err)) };
            })
            .then((own) => {
              if ('answer' in own) return own.answer;
              const asked = Object.entries(own.params).some(([key, s]) => /selector$/i.test(key) && typeof s === 'string' && asksWhatIsTyped(s));
              if (asked && botPagesNow(ctx.browserWorker as BrowserWorkerGrant).some(readsMasked)) throw new Error(`${method}: BROWSER_FIELD_MASKED: the user had this page open, so a selector cannot ask what a field holds. Use a ref from browser_snapshot.`);
              if (typeof own.params['surfaceId'] === 'string') passwordTabOf.set(ctx, own.params['surfaceId']);
              return handler(own.params, ctx);
            })
            .then((answer) => withoutTypedAddress(answer, botPagesNow(ctx.browserWorker as BrowserWorkerGrant)));
        }
        const answerRefused = (refused: Error): Promise<unknown> => (method === 'browser.tabs'
          ? Promise.resolve(browserTabsError('BROWSER_TABS_SCOPE_REFUSED', refused.message))
          : Promise.reject(refused));
        const refused = botTabRefusal(method, params, ctx);
        if (refused) return answerRefused(refused);
        personInTab(method, params, ctx);
        // Before anything this call resolves: what browser.cdp.info checks a relay grant against.
        if (ctx) grantMarks.set(ctx, { sweep: relaySweepMark(), epoch: browserPolicy?.store.epoch?.() });
        // Legacy (nothing ever protected): call straight through, not even a
        // microtask later than before. A scheduled run with a browser identity
        // is always gated: its grant names a protected pane.
        if (!browserPolicy?.store.hasAnyHistory() && !isRunCaller(ctx)) return handler(params, ctx);
        return protectedGate(method, params, ctx).then(() => {
          const late = botTabRefusal(method, params, ctx);
          return late ? answerRefused(late) : handler(params, ctx);
        });
      }),
  };

  /** The opener-verdict view of a resolved caller. */
  const openerCaller =(openerKey: string | undefined, chrome?: ChromeProfileChoice): OpenerCaller => ({
    ...(openerKey && { openerKey }),
    ...(chrome?.callerPtyId && { ptyId: chrome.callerPtyId }),
    ...(chrome?.paneBound && { paneBound: true }),
  });

  // -- Live-Chrome agent window (write scope) --------------------------------
  //
  // On the live backend an agent READS the whole browser and WRITES only to the
  // tabs it opened, plus the tabs the user lends it. Enforced in two places
  // because there are two lanes: here, and in the MCP Playwright lane (which
  // drives fill/select/upload over CDP without passing through main at all).
  // Neither is a substitute for the other.

  /** The operator setting, read lazily per call like every other one here. The
   *  method call stays optional because an older wiring (and several test
   *  harnesses) hand in a store that only knows about the backend; absent means
   *  the default, which is the narrow grant. */
  const liveWriteScopeSetting = () => backendStore?.liveWriteScope?.() ?? DEFAULT_LIVE_WRITE_SCOPE;

  /** The navigation policy's inputs, read per call like the scope above, so a
   *  Settings toggle reaches the very next navigation. Same optional-method
   *  posture: a store that predates the setting means the default, off. */
  const navigationPolicy = () => navigationPolicyOptions(backendStore?.allowPrivateNetwork?.() === true);

  /**
   * The write-scope policy in force for this caller, or null when there is none
   * to apply: a non-chrome backend, a dedicated Chrome (where every addressable
   * tab is one wmux opened), or the operator's 'all' opt-out.
   *
   * Resolving the client is what decides live-vs-dedicated — `writeScope` exists
   * only on LiveChromeClient — so this never has to know about profile names.
   * The client is the caller's RESOLVED one: a pane bound to a dedicated
   * profile inside a live-bound workspace drives its own Chrome, where the
   * live policy has nothing to say.
   */
  const liveWritePolicy = (client: ChromeBackendClient) => {
    if (liveWriteScopeSetting() !== 'agent') return null;
    return client.writeScope ?? null;
  };

  /** Who owns a live tab, for the reply rows. 'agent' on every other backend:
   *  there, an addressable tab is by construction one wmux opened. */
  const liveOwnerOf = (
    client: ChromeBackendClient,
    surfaceId: string,
    workspaceId: string | undefined,
  ): LiveTabOwner => client.writeScope?.ownerOf(surfaceId, workspaceId) ?? 'agent';

  /**
   * Refuse a WRITE aimed at a live tab this workspace does not own, before the
   * handler runs.
   *
   * Only a call that NAMES a surface is gated: a write with no surfaceId cannot
   * be pointed at the user's tab, because the only thing main does with one on
   * this backend is open a fresh tab (browser.navigate's chrome fallback) — and
   * a tab wmux just opened is agent-owned. The MCP lane's default pin comes from
   * browser.cdp.info, which lists owned and lent tabs only.
   */
  const guardLiveWrite = async (
    method: string,
    params: Record<string, unknown>,
    scope: string | undefined,
    chrome: () => Promise<ChromeCaller>,
  ): Promise<void> => {
    if (!LIVE_WRITE_RPC_METHODS.has(method)) return;
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : '';
    if (!surfaceId) return;
    // browser.cookies is a read on 'get' and a write on set/clear. The method is
    // in the write set for the latter; letting the read through keeps live
    // reads exactly as open as they were.
    if (method === 'browser.cookies' && params['action'] === 'get') return;
    // Every cheap exit runs before the client is resolved, so a call this gate
    // has nothing to say about never pays for a pane lookup.
    if (backend() !== 'chrome' || !chromeRegistry) return;
    if (liveWriteScopeSetting() !== 'agent') return;
    // MIXED MODE: a manually opened builtin pane still exists under the chrome
    // backend, and its surface is not a live Chrome tab at all — the live policy
    // has nothing to say about it, and refusing it would break a pane the user
    // opened themselves. Exact-match on the id (getTarget answers a default
    // lookup too) and count a DISCARDED guest as builtin, since the handler is
    // about to wake it. Both are pure lookups: no wake, no dispatch.
    if (
      webviewCdpManager.getTarget(surfaceId, scope)?.surfaceId === surfaceId
      || webviewCdpManager.isDiscarded(surfaceId)
    ) {
      return;
    }
    const policy = liveWritePolicy((await chrome()).client);
    if (!policy) return;
    if (policy.ownerOf(surfaceId, scope) !== 'user') return;
    throw new Error(agentWindowScopeMessage(method, surfaceId));
  };

  /**
   * The VERDICT about who opened a surface, from the asking caller's point of
   * view — never the key itself.
   *
   * A key identifies a connection, and one caller has no use for another's:
   * shipping it would let any approved client collect the identities of every
   * agent on the machine and present one as its own. The three answers a
   * caller actually needs are mine, somebody else's, and nobody's, and the
   * third is the absence of the field.
   */
  const withOpener = (
    surfaceId: string,
    caller: OpenerCaller | string | undefined,
  ): { opener?: 'mine' | 'other' } => {
    const verdict = surfaceOpeners.verdict(
      surfaceId,
      typeof caller === 'string' ? { openerKey: caller } : (caller ?? {}),
    );
    return verdict ? { opener: verdict } : {};
  };

  /**
   * The calling connection's opener key, when it sent one.
   *
   * Bounded and typed here rather than trusted: it is an opaque id from the
   * MCP process that only ever gets compared for equality, so anything that is
   * not a plausible id is simply "no key" — which degrades to the pre-opener
   * behavior instead of refusing a working call. It says which CONNECTION is
   * calling, never which workspace: routing stays `scopeFor`'s job.
   */
  const openerKeyOf = (params: Record<string, unknown>): string | undefined => {
    const raw = params['openerKey'];
    return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 ? raw : undefined;
  };

  /** Is this surface free for the asking caller to claim? */
  const isUnclaimedBy = (surfaceId: string, caller: OpenerCaller | string): boolean =>
    surfaceOpeners.verdict(surfaceId, typeof caller === 'string' ? { openerKey: caller } : caller) !== 'other';

  /**
   * Stamp openers onto a builtin `browser.tabs` reply, and record the opener of
   * a tab this call created.
   *
   * The renderer answers from the pane tree and knows nothing about MCP
   * connections, so ownership is attached here rather than threaded through
   * IPC. Anything that is not a recognized success shape passes through
   * untouched — an error result, or a renderer too old to answer in this shape,
   * must not be rewritten on its way to the caller.
   */
  const applyBuiltinOpeners = (reply: unknown, openerKey: string | undefined): unknown => {
    const result = reply as
      | { ok?: unknown; action?: unknown; tabs?: unknown; tab?: unknown; closed?: unknown }
      | null
      | undefined;
    if (!result || result.ok !== true) return reply;
    const stamp = (tab: unknown) => {
      const descriptor = tab as { surfaceId?: unknown } | null | undefined;
      if (!descriptor || typeof descriptor.surfaceId !== 'string') return tab;
      return { ...(descriptor as object), ...withOpener(descriptor.surfaceId, openerKey) };
    };
    if (result.action === 'list' && Array.isArray(result.tabs)) {
      return { ...result, tabs: result.tabs.map(stamp) };
    }
    if (result.action === 'new') {
      const created = result.tab as { surfaceId?: unknown } | undefined;
      if (openerKey && typeof created?.surfaceId === 'string') {
        surfaceOpeners.note(created.surfaceId, openerKey);
      }
      return { ...result, tab: stamp(result.tab) };
    }
    if (result.action === 'select') return { ...result, tab: stamp(result.tab) };
    if (result.action === 'close') {
      const closed = stamp(result.closed);
      const gone = result.closed as { surfaceId?: unknown } | undefined;
      if (typeof gone?.surfaceId === 'string') surfaceOpeners.forget(gone.surfaceId);
      return { ...result, closed };
    }
    return reply;
  };

  /**
   * Which builtin surface this caller may reuse, and whether the answer is
   * trustworthy.
   *
   * The renderer reuses the first browser surface in pane-tree order and lists
   * tabs in that same order (both walk `getLeafPanes`), so the list is what
   * the reuse decision has to be made against. Three answers matter:
   *
   *  - `mine` — the first surface this caller may take. Not merely the first
   *    surface: a caller whose own tab sits second must reuse THAT rather than
   *    be handed a third pane on every open.
   *  - `blocked` — surfaces exist and every one of them belongs to somebody
   *    else, so a plain open would navigate one of theirs.
   *  - `unknown` — the list could not be read. Treated like `blocked`: opening
   *    anyway is the failure mode this guard exists to prevent, and creating a
   *    surface that turns out to be unnecessary costs a pane, not a page.
   */
  const reusableBuiltinSurface = async (
    workspaceId: string,
    callerKey: string,
    wantPrivate: boolean,
    botId: string | undefined,
  ): Promise<
    | { kind: 'mine'; surfaceId: string; url: string; first: boolean }
    | { kind: 'empty' }
    | { kind: 'blocked' }
  > => {
    let listed:
      | { ok?: unknown; action?: unknown; tabs?: Array<{ surfaceId?: unknown; url?: unknown; private?: unknown; botId?: unknown }> }
      | undefined;
    try {
      listed = (await sendToRenderer(getWindow, 'browser.tabs', {
        action: 'list',
        workspaceId,
      })) as typeof listed;
    } catch {
      return { kind: 'blocked' };
    }
    if (listed?.ok !== true || listed.action !== 'list' || !Array.isArray(listed.tabs)) {
      return { kind: 'blocked' };
    }
    // Only tabs of the requested kind are candidates: a private open never
    // reuses a normal tab and a normal open never reuses a private one, nor a
    // tab of a bot's own profile, which only that bot's worker reuses — the
    // same split the renderer's own reuse makes, so `first` still means "the
    // one the renderer would pick".
    const tabs = listed.tabs.filter(
      (tab): tab is { surfaceId: string; url?: unknown } =>
        typeof tab?.surfaceId === 'string' && (tab.private === true) === wantPrivate && tab.botId === botId,
    );
    if (tabs.length === 0) return { kind: 'empty' };
    const index = tabs.findIndex((tab) => isUnclaimedBy(tab.surfaceId, callerKey));
    if (index < 0) return { kind: 'blocked' };
    const tab = tabs[index];
    return {
      kind: 'mine',
      surfaceId: tab.surfaceId,
      url: typeof tab.url === 'string' ? tab.url : '',
      first: index === 0,
    };
  };

  /** BrowserTabDescriptor for a chrome tab — paneId is synthetic (no pane).
   *  surfaceId is the launcher's STABLE id, never the CDP targetId (which
   *  Chrome may swap under the tab at any time). */
  const chromeTabDescriptor = (
    t: { surfaceId: string; url: string; title?: string; owner?: LiveTabOwner },
    caller?: OpenerCaller,
  ) => ({
    surfaceId: t.surfaceId,
    paneId: `chrome:${t.surfaceId}`,
    url: t.url,
    title: t.title ?? '',
    selected: false,
    ...withOpener(t.surfaceId, caller),
    // Live only: whether this workspace may WRITE to the tab. `opener` above is
    // about the calling CONNECTION and is only ever a routing default; this one
    // is the permission, and the two disagree often (an agent's own tab opened
    // by another connection is agent-owned but not "mine").
    ...(t.owner !== undefined && { owner: t.owner }),
  });

  /** Origin of a tab URL for the borrow prompt, '' when it has none
   *  (about:blank, a chrome:// page). The human needs to see WHICH site they are
   *  handing over, and a title alone does not say. */
  const originOf = (url: string): string => {
    try {
      const parsed = new URL(url);
      return parsed.origin === 'null' ? '' : parsed.origin;
    } catch {
      return '';
    }
  };

  const delegateExternal = async (url: string, method: string): Promise<ExternalOpenResult> => {
    await validateUrl(url, method, navigationPolicy());
    await shell.openExternal(url);
    return { backend: 'external', opened: true, url };
  };

  // External mode must never resolve the workspace-blind DEFAULT target:
  // getTarget(undefined)/ensureAwake(undefined) fall back to "any surface",
  // which in external mode can be another workspace's manually-opened pane —
  // a call without a surfaceId would then automate a pane its caller does not
  // own instead of delegating/failing closed (codex P1). With an explicit
  // surfaceId both lookups are exact-match, so mixed mode still works.
  const resolveTargetSurface = async (
    surfaceId: string | undefined,
    workspaceId: string | undefined,
    method: string,
    control: typeof agentControl | null = agentControl,
  ): Promise<string | undefined> => {
    // Non-builtin backends never own builtin surfaces: without an explicit
    // surfaceId the default-target lookup must not grab another workspace's
    // pane ('external' fire-and-forget; 'chrome' tabs live outside webviews).
    if (backend() !== 'builtin' && !surfaceId) return undefined;
    // A named tab the user paused or took over is refused before the wake
    // below, so a discarded tab is not reloaded just to be refused.
    const namedHold = surfaceId ? control?.refusal(surfaceId, method) : null;
    if (namedHold) throw namedHold;
    let resolved = webviewCdpManager.getTarget(surfaceId, workspaceId)?.surfaceId;
    if (!resolved) {
      resolved = (await webviewCdpManager.ensureAwake(surfaceId, workspaceId))?.surfaceId;
    }
    return resolved;
  };

  /**
   * The single place a target-resolving browser handler learns which workspace
   * to look a surface up in.
   *
   *        callerScope(ctx, params)
   *                 │
   *      ┌──────────┴────────────┐
   *   rejected                 allowed / scoped
   *      │                        │
   *   audit-log                   └─► decision.workspaceId
   *      │                            (the verified binding — the pinned,
   *      └─► throw                     hosted or claim workspace — never the
   *          (no lookup, wake,         request's own field)
   *          lease, or URL
   *          validation runs)
   *
   * `mcp.mode` does not change the answer. Shadow mode used to hand back the
   * request's `workspaceId` on every lane; the workspace now comes only from
   * the verified identity in both modes, so the scope (and, in phase 1, the
   * per-workspace backend) is decided the same way on dev and packaged builds.
   * The permission enforcer still reads `mcp.mode` for its own rollback.
   *
   * The audit write is best-effort: telemetry must never break a browser call.
   * It happens BEFORE the throw, so a refusal is still evidence.
   */
  const scopeFor = (
    method: RpcMethod,
    params: Record<string, unknown>,
    ctx: RpcContext | undefined,
  ): string | undefined => {
    const decision = callerScope(ctx, params);

    if (decision.kind === 'rejected') {
      if (browserScopeShadowSink) {
        try {
          browserScopeShadowSink({
            clientName: ctx?.clientName,
            method,
            reason: decision.reason,
            ...(decision.requestedWorkspaceId && {
              requestedWorkspaceId: decision.requestedWorkspaceId,
            }),
            ...(decision.pinnedWorkspaceId && {
              pinnedWorkspaceId: decision.pinnedWorkspaceId,
            }),
            ...(decision.hostedWorkspaceId && {
              hostedWorkspaceId: decision.hostedWorkspaceId,
            }),
            ...(decision.verifiedWorkspaceId && {
              verifiedWorkspaceId: decision.verifiedWorkspaceId,
            }),
          });
        } catch {
          /* browser scope audit logging must never affect dispatch */
        }
      }
      throw scopeRefusalError(method, decision.reason);
    }

    return decision.workspaceId;
  };

  // Resolve the guest webview's WebContents for a CDP-backed handler, throwing a
  // method-tagged error if no target is registered or the WebContents is gone.
  // Shared by the #111 state handlers (cookies / resize / emulate) which all
  // drive the page over `wc.debugger.sendCommand`.
  // Single choke point for the external-backend contract error: a miss while the
  // backend is 'external' means the caller is asking for deep automation that
  // external mode cannot provide — say so explicitly instead of "no target".
  /**
   * "No target" has two causes with opposite right answers, and they used to
   * share one sentence (#756): a caller could not tell a permanent refusal
   * (the surface belongs to another workspace — #695) from a transient,
   * actionable absence (this workspace has no browser open yet).
   *
   * The scoped lookup returns null for both, so re-run it unscoped: if that
   * finds a target, ownership is what failed. Neither message names the other
   * workspace or its URL — only that the caller does not own it, which is the
   * minimum needed to stop the caller from retrying forever.
   */
  const noTargetError = (
    method: string,
    surfaceId: string | undefined,
    workspaceId: string | undefined,
  ): Error => {
    if (workspaceId && webviewCdpManager.getTarget(surfaceId, undefined)) {
      return new Error(
        `${method}: BROWSER_NOT_OWNED: the requested browser surface is not owned by ` +
          `the calling workspace. Do not retry — address a surface from this workspace instead.`,
      );
    }
    return new Error(
      `${method}: BROWSER_NO_TARGET: no browser surface is open in this workspace. ` +
        `Open one with browser_open first.`,
    );
  };

  const resolveWc = (
    surfaceId: string | undefined,
    method: string,
    workspaceId?: string,
  ): Electron.WebContents => {
    // Same default-target rule as resolveTargetSurface: external + no
    // surfaceId must not grab another workspace's pane via the default lookup.
    const target = backend() !== 'builtin' && !surfaceId
      ? null
      : webviewCdpManager.getTarget(surfaceId, workspaceId);
    if (!target) {
      if (backend() === 'external') throw new Error(EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE);
      if (backend() === 'chrome') throw new Error(CHROME_BACKEND_RPC_UNSUPPORTED_MESSAGE);
      throw noTargetError(method, surfaceId, workspaceId);
    }
    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error(`${method}: WebContents unavailable`);
    return wc;
  };

  // Tear down capture listeners whenever a surface's CDP session is unregistered.
  // unregister() fires only on real guest departure (destroyed / different-guest
  // replacement — same-guest re-register skips it), so record it as a close for
  // the lifecycle drain.
  webviewCdpManager.setCaptureCleanup((webContentsId) => {
    captureManager.drop(webContentsId, { closed: true });
    forgetAgentControlIfClosed(webContentsId);
  });

  // Start capture as soon as a guest registers (#1081) — did-attach, before the
  // page has loaded — so the load-time error an agent goes looking for is
  // already in the buffer by the time it asks. ensure() is idempotent, so the
  // dom-ready re-registration is a no-op. Fire-and-forget: registration must
  // not wait on (or fail with) the CDP domain enable.
  // A bot's page a person has: ordinary tabs are as before.
  const personHas = (surfaceId: string): boolean => !!webviewCdpManager.botOfTab?.(surfaceId) && agentControl?.get(surfaceId).mode === 'user';
  captureManager.personHolds = (webContentsId) => readsMasked(webContents.fromId(webContentsId))
    || webviewCdpManager.listTargets().some((t) => t.webContentsId === webContentsId && personHas(t.surfaceId));
  webviewCdpManager.setDialogNoteSink?.((webContentsId, note) => captureManager.noteDialog(webContentsId, note));
  webviewCdpManager.setCaptureAttach((webContentsId) => {
    void captureManager.ensure(webContentsId).catch(() => {
      // A guest that cannot be captured still automates fine; the drain
      // handlers report the miss when someone actually reads.
    });
  });

  // A tab's agent control (paused / taken over) is dropped once its guest is gone
  // for good. unregister() also runs for a discard (the tab stays, asleep) and
  // for a remount (a pane moved), so a discarded guest is kept, and the rest are
  // forgotten only if the surface has not registered again after a grace.
  function forgetAgentControlIfClosed(webContentsId: number): void {
    if (!agentControl) return;
    const target = webviewCdpManager.listTargets().find((t) => t.webContentsId === webContentsId);
    if (!target || webviewCdpManager.isDiscarded(target.surfaceId)) return;
    const surfaceId = target.surfaceId;
    const timer = setTimeout(() => {
      if (webviewCdpManager.getTarget(surfaceId) || webviewCdpManager.isDiscarded(surfaceId)) return;
      // The window closed with its pages: a bot's tab comes back with it.
      if (target.botId && !getWindow()) return;
      agentControl.forget(surfaceId);
    }, AGENT_CONTROL_CLOSE_GRACE_MS);
    timer.unref?.();
  }

  // browser.lifecycle.get target-tolerance: remember the last webContentsId a
  // scope drained from, so a close can still be reported after the target is
  // gone (getTarget() then returns null and pendingClosures is keyed by the
  // departed webContentsId).
  const lastLifecycleTarget = new Map<string, number>();
  const MAX_LIFECYCLE_TARGETS = 64; // scope keys are per caller×surface — bound the map (review)

  // #517 lightweight mode: every automation op that drives the guest must hold
  // an AutomationLease for its duration so a hidden, throttled guest runs
  // full-speed while being automated (#353 — otherwise background screenshots
  // come back stale/blank with no error). registerLeased wraps a handler with
  // a per-op lease on the RESOLVED target surface. When no target is
  // registered yet, the handler runs unleased and fails with its own
  // "no webview target" error as before.
  // The leased handlers take the resolved workspace as an argument rather than
  // re-deriving it: `scopeFor` is the enforcement point, so a handler that
  // forgot to call it used to silently keep the old workspace-blind lookup
  // (#810). Threading it in makes that a type error instead of a quiet hole,
  // and guarantees one decision — and at most one audit entry — per RPC.
  const registerLeased = (
    method: Parameters<RpcRouter['register']>[0],
    handler: (
      params: Record<string, unknown>,
      scope: string | undefined,
      ctx?: RpcContext,
    ) => Promise<unknown>,
    // #517 backend fork: what to do when no builtin target resolves while the
    // backend is 'external'. Default is the fail-closed contract error; the
    // open-shaped handlers (navigate) pass a delegate instead.
    externalFallback?: (params: Record<string, unknown>) => Promise<unknown>,
    // 'chrome' analog: what to do when no builtin target resolves under the
    // chrome backend. Default is the chrome contract error — tools ride the
    // Playwright path there, so an RPC-fallback hit means resolution failed.
    chromeFallback?: (
      params: Record<string, unknown>,
      scope: string | undefined,
      chrome: () => Promise<ChromeCaller>,
      ctx?: RpcContext,
    ) => Promise<unknown>,
  ): void => {
    router.register(method, async (params, ctx) => {
      // Before any work: a refused caller must not reach URL validation, the
      // external-backend delegate, or a wake. Throwing here is the whole point.
      const scope = scopeFor(method, params, ctx);
      const chrome = chromeCallerOf(method, ctx, scope);
      // Before URL validation, before the wake, before the lease: a write aimed
      // at somebody else's live tab must not touch the page at all.
      await guardLiveWrite(method, params, scope, chrome);
      const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
      // Memory relief (#517 slice C): automation targeting a discarded guest
      // wakes it (renderer remounts + page reloads) before taking the lease,
      // so hidden-guest automation keeps working instead of "no target".
      // With NO surfaceId in builtin mode: ensureAwake falls back to any
      // discarded surface, matching getTarget()'s default-target contract
      // (codex P1 — otherwise the default MCP path fails once the only pane is
      // discarded). In EXTERNAL mode the default lookup is blocked entirely —
      // see resolveTargetSurface.
      // The person on their phone is not an agent: a tab they paused or took
      // over is theirs to use.
      const control = ctx?.person ? undefined : agentControl;
      const resolved = await resolveTargetSurface(surfaceId, scope, method, control ?? null);
      // The user paused or took over this tab: refuse before the lease, so the
      // refused call never lights the "agent is driving" marker either.
      const userHold = resolved ? control?.refusal(resolved, method) : null;
      if (userHold) throw userHold;
      // A named tab that has not registered yet can be taken over all the same.
      const watched = resolved ?? surfaceId;
      const stopped = watched ? control?.watch(watched) : undefined;
      const run = () => (stopped ? stoppedInCall.run(stopped, () => handler(params, scope, ctx)) : handler(params, scope, ctx));
      if (!resolved) {
        if (backend() === 'external') {
          if (externalFallback) return externalFallback(params);
          throw new Error(EXTERNAL_BACKEND_UNSUPPORTED_MESSAGE);
        }
        if (backend() === 'chrome') {
          if (chromeFallback) return chromeFallback(params, scope, chrome, ctx);
          throw new Error(CHROME_BACKEND_RPC_UNSUPPORTED_MESSAGE);
        }
        return run();
      }
      return webviewCdpManager.withAutomationLease(resolved, async () => {
        // A dialog this input raises may use the answer the agent armed for it.
        const endDispatch = DIALOG_RAISING_METHODS.has(method)
          ? webviewCdpManager.beginDialogDispatch?.(resolved)
          : undefined;
        try {
          return await run();
        } finally {
          endDispatch?.();
        }
      });
    });
  };

  // ── browser_request_help (browser.help.*) ───────────────────────────────
  //
  // Login walls, CAPTCHAs, OTP fields, payment confirmations and consent
  // screens end a browser flow with nothing the agent can do. These three
  // methods are the hand-off: `request` opens one row, focuses the surface and
  // returns immediately; `status` is what the tool polls on its ~1s cadence
  // (the client RPC timeout is 10s, so a single long-held call could never
  // carry a five-minute wait); `cancel` withdraws.
  //
  // The DEADLINE lives here, in main, not in the renderer and not in the
  // agent: a renderer that reloads or is never looked at must not be able to
  // leave a request open forever, and the tool's own timeout is a client-side
  // guess about a process it does not own.

  /**
   * Which workspace a help request belongs to, resolved fail-closed in BOTH
   * enforcement modes — the same call `cacheWorkspace` makes, for the same
   * reason. `scopeFor` deliberately falls back to the caller-supplied
   * workspaceId while `mcp.mode` is 'shadow', which is the right trade for the
   * browser methods that already work that way. It is the wrong trade here:
   * this store is brand new, so there is no working behaviour to preserve, and
   * the fallback would let an unidentified caller read — or cancel — another
   * workspace's open help request just by naming it.
   */
  const helpWorkspace = (
    method: RpcMethod,
    params: Record<string, unknown>,
    ctx?: RpcContext,
  ): string => {
    const decision = callerScope(ctx, params);
    const workspaceId =
      decision.kind === 'scoped'
        ? decision.workspaceId
        : decision.kind === 'allowed' && decision.lane === 'operator'
          ? decision.workspaceId
          : undefined;
    if (!workspaceId) {
      throw new Error(
        `${method}: a help request belongs to one workspace and this caller's workspace ` +
          'could not be verified. Send the workspaceId of the workspace you are calling from.',
      );
    }
    return workspaceId;
  };

  /**
   * Run one expression in the guest that backs a help request.
   *
   * Mirrors `browser.evaluate`'s mechanism (CDP `Runtime.evaluate`, falling
   * back to `executeJavaScript`) rather than calling it: that handler is
   * registered through `registerLeased` and is not reachable as a function, and
   * the help probes must not take a second automation lease — the tool already
   * holds one for the whole wait.
   *
   * Returns null whenever the page cannot be read at all: a non-builtin backend
   * has no guest webview, and a departed WebContents has no page. Null is not a
   * failure of the request — Done, Cancel and the deadline all still work; only
   * `url` and the completion condition go unanswered.
   */
  const evaluateForHelp = async (
    route: { workspaceId: string; surfaceId: string | undefined },
    expression: string,
  ): Promise<unknown> => {
    if (backend() !== 'builtin') return null;
    const target = webviewCdpManager.getTarget(route.surfaceId, route.workspaceId);
    if (!target) return null;
    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) return null;
    // Bounded, for the same reason browser.screenshot bounds its CDP call
    // (#529): a command sent to a guest whose main thread is wedged can wait
    // forever. Two things hang off this — the request's own RPC reply (the MCP
    // client gives up after 10s) and the row's removal at settle — so an
    // unbounded read would strand both.
    const run = async (): Promise<unknown> => {
      if (readsMasked(wc)) {
        try {
          const send = cdpSendOf(wc);
          const top = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
          const read = await evaluateInFrame(send, maskedWorldsOf(wc, send), top, expression);
          return 'value' in read ? read.value : null;
        } catch {
          return null;
        }
      }
      try {
        const cdpResult = (await wc.debugger.sendCommand('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
        if (cdpResult.exceptionDetails) return null;
        return cdpResult.result?.value ?? null;
      } catch {
        try {
          return await wc.executeJavaScript(expression);
        } catch {
          return null;
        }
      }
    };
    return Promise.race([
      run(),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), HELP_EVALUATE_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  };

  const helpRequests = new HelpRequests({
    open: (info) => {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      try {
        win.webContents.send(IPC.BROWSER_HELP_OPEN, info);
      } catch {
        /* renderer might be mid-reload — the deadline still settles the row */
      }
    },
    close: (requestId) => {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      try {
        win.webContents.send(IPC.BROWSER_HELP_CLOSED, { requestId });
      } catch {
        /* see open() */
      }
    },
    probe: async (record) => {
      const value = await evaluateForHelp(record, buildHelpProbeExpression(record.completion));
      if (!value || typeof value !== 'object') return null;
      const shaped = value as BrowserHelpProbe;
      return {
        ...(typeof shaped.url === 'string' && { url: shaped.url }),
        matched: shaped.matched === true,
      };
    },
    finished: (surfaceId) => {
      noteOwnerActedInTab(surfaceId);
      noteOwnerLeftTab(surfaceId);
    },
    clearHighlight: async (record) => {
      if (record.ref === undefined) return;
      await evaluateForHelp(record, buildHelpUnhighlightExpression(record.ref));
    },
  });

  /**
   * Put the surface the human has to act on in front of them.
   *
   * On `builtin` that is the pane: `surface.focus` sets the owning workspace's
   * active pane and surface (and is non-yank, so it does not steal another
   * workspace's screen). On `chrome`/`live` there is no in-window webview at
   * all, so the Chrome tab is raised where the backend can do it, and an OS
   * notification carries the ask — the pane the operator is looking at has
   * nothing to show. Both are best-effort: a focus that did not land must not
   * fail a request whose row is already up.
   */
  const revealHelpSurface = async (
    workspaceId: string,
    surfaceId: string | undefined,
    prompt: string,
    chromeCaller: () => Promise<ChromeCaller>,
  ): Promise<void> => {
    // The surfaceId is caller-supplied and the request store never resolves it,
    // so it is checked here against what the workspace can be PROVEN to hold
    // before anything is focused or raised: a help request must not become the
    // one path by which an agent brings another workspace's pane — or, on
    // live, any of the user's own Chrome tabs — to the front. A surface that
    // does not check out is simply not revealed; the row, the inbox entry and
    // the notification still carry the ask.
    if (backend() === 'builtin') {
      if (!surfaceId) return;
      try {
        const owned =
          webviewCdpManager.getTarget(surfaceId, workspaceId) ??
          (await webviewCdpManager.ensureAwake(surfaceId, workspaceId));
        if (!owned) return;
        await sendToRenderer(getWindow, 'surface.focus', { id: surfaceId }, {
          timeoutMs: HELP_REVEAL_TIMEOUT_MS,
        });
      } catch {
        /* the row and the Fleet inbox still carry the ask */
      }
      return;
    }
    if (surfaceId) {
      try {
        // The caller's own Chrome: a pane with its own profile raises its own
        // tab. Resolution failing (no registry, unidentified pane) lands in the
        // catch below and skips the raise; the notification still goes out.
        const launcher = (await chromeCaller()).client;
        const reachable = launcher
          ? (await launcher.cdpInfoTargets(workspaceId)).some(
              (t) => t.surfaceId === surfaceId || t.targetId === surfaceId,
            )
          : false;
        if (reachable && launcher?.selectSurface) {
          // Bounded like every other page-touching call here: a live-Chrome
          // endpoint that stops answering must not hold the RPC reply.
          await Promise.race([
            launcher.selectSurface(surfaceId),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, HELP_REVEAL_TIMEOUT_MS);
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
        }
      } catch {
        /* the tab may be gone; the notification below is the fallback */
      }
    }
    try {
      // Gate before isSupported(), which already runs Electron's toast setup (#2964).
      if (!osToastsAllowed() || !Notification.isSupported()) return;
      const notification = new Notification({
        title: 'wmux — the browser needs you',
        body: prompt,
        silent: false,
      });
      logNotificationFailure(notification, 'browser.help.request');
      notification.show();
    } catch {
      /* notifications are unavailable on some Linux desktops */
    }
  };

  /**
   * browser.help.request — open one help request for the caller's surface.
   * params: { workspaceId, surfaceId?, prompt, ref?, timeoutMs?, completion? }
   * returns: { requestId, deadlineAt, highlighted: boolean | null }
   *
   * `highlighted` is tri-state on purpose: null means no ref was asked for,
   * false means one was and could not be resolved. The tool says so in its
   * result rather than silently dropping the pointer the agent meant to give
   * the human.
   */
  router.register('browser.help.request', async (params, ctx) => {
    const workspaceId = helpWorkspace('browser.help.request', params, ctx);
    // 'external' delegates every open to the OS browser, so there is no surface
    // to focus, no page to read and nothing this feature can point at. Permanent
    // by definition — the same contract the other tools state (#517).
    if (backend() === 'external') {
      throw new Error(
        'browser.help.request: not_supported: this workspace delegates browser opens to the ' +
          'OS browser, so wmux cannot show a help request against a page it does not host.',
      );
    }
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    // On builtin every surface is a pane some workspace owns, so a surface this
    // workspace cannot be proven to own is another workspace's pane — and a
    // request against it would paint the Done/Cancel bar on THEIR pane and let
    // their click settle this agent's wait. Refused at the door. (Live is
    // different on purpose: asking the human to act on a tab the agent cannot
    // write to is the feature; that lane only never raises such a tab.)
    // The tab's origin now, pinned on the request for its whole life: a phone
    // types into this request's tab only while it is still at this origin.
    // Unknown here stays unknown.
    let origin: string | undefined;
    if (backend() === 'builtin' && surfaceId) {
      const owned =
        webviewCdpManager.getTarget(surfaceId, workspaceId) ??
        (await webviewCdpManager.ensureAwake(surfaceId, workspaceId));
      if (!owned) {
        throw new Error(
          `browser.help.request: BROWSER_SURFACE_NOT_REGISTERED: surface "${surfaceId}" is not a ` +
            'browser pane of this workspace. Pass one of your own surfaces, or omit surfaceId.',
        );
      }
      const wc = webContents.fromId(owned.webContentsId);
      origin = wc && !wc.isDestroyed() ? browserHelpOrigin(wc.getURL()) : undefined;
    }
    // A dedicated Chrome profile holds only tabs wmux opened, each recorded
    // against a workspace, so the same rule holds there: the tab must be one
    // this workspace opened. An unattributed tab does not count. Live Chrome
    // (the client with a writeScope) keeps the behaviour described above.
    // Resolved once and shared with the reveal below.
    const chromeCaller = chromeCallerOf('browser.help.request', ctx, workspaceId);
    if (backend() === 'chrome' && surfaceId) {
      const { client } = await chromeCaller();
      const tab = client.writeScope
        ? undefined
        : (await client.cdpInfoTargets(workspaceId)).find(
          // A raw CDP targetId still names a tab here, as in browser.tabs and close.
          (t) => (t.surfaceId === surfaceId || t.targetId === surfaceId) && t.workspaceId === workspaceId,
        );
      origin = tab ? browserHelpOrigin(tab.url) : undefined;
      if (!client.writeScope && !tab) {
        throw new Error(
          `browser.help.request: BROWSER_SURFACE_NOT_REGISTERED: surface "${surfaceId}" was not found ` +
            "among this workspace's open tabs in its Chrome (that Chrome may not be running). Pass the " +
            'surfaceId of a tab this workspace opened, or open one with browser_open first.',
        );
      }
    }
    // A browser worker stopped at a payment waits on the request main opened.
    const paying = ctx?.browserWorker && surfaceId ? helpRequests.pendingPayment(workspaceId, surfaceId) : null;
    if (paying) return { ...paying, highlighted: null };
    const rawRef = params['ref'];
    const refRequested = typeof rawRef === 'string' && rawRef.length > 0;
    const ref = isHelpRef(rawRef) ? rawRef : undefined;
    const rawCompletion = params['completion'];
    const completion =
      rawCompletion && typeof rawCompletion === 'object' && !Array.isArray(rawCompletion)
        ? (rawCompletion as BrowserHelpCompletion)
        : undefined;

    // The outline goes on BEFORE the record exists, so every settle path is
    // guaranteed to run against an outline that is already there. The other
    // order has a real hole: `create` arms the deadline timer, and a request
    // that settles while this read is in flight would clear an outline that has
    // not been drawn yet — leaving a permanent red box on the page.
    const route = { workspaceId, surfaceId };
    let highlighted: boolean | null = refRequested ? false : null;
    if (ref !== undefined) {
      highlighted = (await evaluateForHelp(route, buildHelpHighlightExpression(ref))) === 'ok';
    }

    let info;
    try {
      info = helpRequests.create({
        workspaceId,
        ...(surfaceId !== undefined && { surfaceId }),
        prompt: typeof params['prompt'] === 'string' ? params['prompt'] : '',
        ...(ctx?.browserWorker?.fromOutside && { outside: true as const }),
        ...(ref !== undefined && { ref }),
        ...(typeof params['timeoutMs'] === 'number' && { timeoutMs: params['timeoutMs'] }),
        ...(completion !== undefined && { completion }),
        ...(callerPaneOf(ctx) !== undefined && { requesterPtyId: callerPaneOf(ctx) }),
        ...(origin !== undefined && { origin }),
      });
    } catch (err) {
      // A refusal (already pending, unusable prompt) means nothing will ever
      // settle this request, so the outline just drawn has no owner. Take it
      // back before the refusal leaves.
      if (ref !== undefined && highlighted) {
        await evaluateForHelp(route, buildHelpUnhighlightExpression(ref));
      }
      throw err;
    }

    await revealHelpSurface(workspaceId, surfaceId, info.prompt, chromeCaller);
    return { requestId: info.requestId, deadlineAt: info.deadlineAt, highlighted };
  });

  /**
   * browser.help.status — the tool's poll. params: { workspaceId, requestId }
   * returns: { state, url? }
   */
  router.register('browser.help.status', async (params, ctx) => {
    const workspaceId = helpWorkspace('browser.help.status', params, ctx);
    const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
    if (!requestId) throw new Error('browser.help.status: missing required param "requestId".');
    const status = await helpRequests.status(requestId, workspaceId);
    // An id that belongs to another workspace is answered exactly as an unknown
    // one, so this cannot be used to probe for other workspaces' requests.
    if (!status) throw new Error(`browser.help.status: no help request ${requestId} in this workspace.`);
    return status;
  });

  /** browser.help.cancel — withdraw the ask. params: { workspaceId, requestId } */
  router.register('browser.help.cancel', async (params, ctx) => {
    const workspaceId = helpWorkspace('browser.help.cancel', params, ctx);
    const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
    if (!requestId) throw new Error('browser.help.cancel: missing required param "requestId".');
    // A payment is the owner's to end, not the worker's.
    const status = ctx?.browserWorker && helpRequests.isPayment(requestId)
      ? await helpRequests.status(requestId, workspaceId)
      : await helpRequests.cancel(requestId, workspaceId);
    if (!status) throw new Error(`browser.help.cancel: no help request ${requestId} in this workspace.`);
    return status;
  });

  // ── Browser action cache RPC (browser_replay) ───────────────────────────
  //
  // Plain `router.register`, NOT registerLeased: these methods touch a JSON
  // file and never drive a page, so requiring a live CDP target would make the
  // cache unreadable exactly when it is most useful — before a browser is open,
  // when the agent is deciding whether it needs one at all.
  //
  // Scope is resolved here rather than through `scopeFor`, and it is
  // fail-closed IN BOTH ENFORCEMENT MODES. `scopeFor` deliberately falls back
  // to the caller-supplied workspaceId while `mcp.mode` is 'shadow', which is
  // the right trade for the existing browser methods — the alternative there is
  // breaking automation that works today. It is the wrong trade here: this
  // store is brand new, so there is no working behaviour to preserve, and the
  // fallback would let a caller read and overwrite another workspace's recorded
  // flows just by naming it in params. A cache miss costs a replay; a
  // cross-workspace hit hands one agent another agent's actions.
  const actionCache = getActionCacheStore();
  const promotedSkills = getPromotedSkillStore();

  const profileNamespaces = getProfileNamespaceStore();

  const cacheWorkspace = async (
    method: RpcMethod,
    params: Record<string, unknown>,
    ctx?: RpcContext,
  ): Promise<string> => {
    const decision = callerScope(ctx, params);
    // 'scoped' is a workspace wmux itself resolved for this caller. The
    // operator lane is the renderer, which is wmux. Everything else — the
    // 'legacy' lane included — is refused rather than trusted with a
    // workspaceId it supplied itself.
    const workspaceId =
      decision.kind === 'scoped'
        ? decision.workspaceId
        : decision.kind === 'allowed' && decision.lane === 'operator'
          ? decision.workspaceId
          : undefined;
    if (!workspaceId) {
      throw new Error(
        `${method}: the browser action cache is per-workspace and this caller's workspace ` +
          'could not be verified. Recorded flows are never served on an unverified scope.',
      );
    }
    // A protected pane remembers into its own per-account namespace, resolved
    // from the gate's attestation (workspace, pane, profile) — never from
    // anything the caller sent. Everyone else keeps the bare workspace key.
    const pd = protectedDecisionOf(ctx);
    const pane = ctx ? protectedPanes.get(ctx) : undefined;
    if (!pd) {
      // Only a protected scope ever names an epoch: a completion that does,
      // arriving after the pane stopped being protected, belongs to the
      // account namespace it was recorded in, never the workspace's.
      if (isMemoryCompletion(method, params) && params['policyEpoch'] !== undefined) {
        throw new Error(policyDeniedMessage(method, "this pane's browser identity changed since the action was recorded"));
      }
      return workspaceId;
    }
    if (!pd.confirmed || !pane || pane.workspaceId !== workspaceId) {
      throw new Error(policyDeniedMessage(method, "this pane's memory is unavailable until the user confirms its site list again"));
    }
    // A write recorded under an earlier policy epoch (the pane was rebound,
    // moved or re-confirmed since) belongs to an identity that is gone.
    if (isMemoryCompletion(method, params) && params['policyEpoch'] !== pd.epoch) {
      throw new Error(policyDeniedMessage(method, "this pane's browser identity changed since the action was recorded"));
    }
    const key = await profileNamespaces.namespaceFor(workspaceId, pane.paneId, pd.profileId);
    if (!key) {
      throw new Error(policyDeniedMessage(method, "this pane's memory namespace could not be established"));
    }
    return key;
  };

  router.register('browser.actionCache.list', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.list', params, ctx);
    const urlKey = typeof params['urlKey'] === 'string' ? params['urlKey'] : undefined;
    const traces = actionCache.list(workspaceId);
    return { traces: urlKey ? traces.filter((t) => t.urlKey === urlKey) : traces };
  });

  router.register('browser.actionCache.get', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.get', params, ctx);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    return { trace: actionCache.get(workspaceId, name) };
  });

  router.register('browser.actionCache.put', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.put', params, ctx);
    return actionCache.put(workspaceId, params['trace']);
  });

  router.register('browser.actionCache.stats', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.stats', params, ctx);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const failedStep = Number.isInteger(params['failedStep'])
      ? (params['failedStep'] as number)
      : undefined;
    const trace = await actionCache.stats(workspaceId, name, {
      ok: params['ok'] === true,
      ...(failedStep !== undefined && { failedStep }),
      ...(params['inconclusive'] === true && { inconclusive: true }),
    });
    // Usage for the promoted store rides on the stats call because it is the
    // one point EVERY replay passes through, whether the trace came from the
    // cache or was restored from a promoted copy. A no-op unless the flow is
    // actually promoted, and never allowed to fail the run: a lost counter
    // costs an archive decision months from now, a thrown error costs the
    // agent its replay right now.
    try {
      const record = promotedSkills.getByName(workspaceId, name);
      if (record) {
        // A FAILED run counts too. The counter answers "is this flow still
        // part of the agent's life", and a flow being reached for weekly and
        // failing is being used — archiving it would delete the record whose
        // failures are the signal that it needs re-recording.
        await promotedSkills.touch(workspaceId, record.slug, recordPromotedRun(record));
      }
    } catch {
      /* usage is bookkeeping; it never fails a replay */
    }
    return { trace };
  });

  router.register('browser.actionCache.forget', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.forget', params, ctx);
    const name = typeof params['name'] === 'string' ? params['name'] : undefined;
    return { removed: await actionCache.forget(workspaceId, name) };
  });

  // ── Promotion (track D) ─────────────────────────────────────────────────
  //
  // Promotion writes a SEPARATE, permanent store, so it goes through the same
  // fail-closed cacheWorkspace() gate as the cache: a caller whose workspace
  // wmux did not itself resolve gets nothing. The stakes are higher here than
  // for the cache — a promoted flow is announced on every landing and survives
  // the cache that produced it — so there is no shadow-mode fallback either.

  router.register('browser.actionCache.promote', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.promote', params, ctx);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const trace = actionCache.get(workspaceId, name);
    if (!trace) return { ok: false, reason: `no flow named "${name}" in this workspace` };

    const blocked = promoteBlockedReason(trace);
    if (blocked) return { ok: false, reason: blocked };

    const slug = toPromotedSlug(trace.name);
    if (!slug) {
      return {
        ok: false,
        reason:
          'the flow name has no letters or digits to build a file name from. ' +
          'Save it under a name containing at least one',
      };
    }
    const record = buildPromotedRecord(trace, {
      workspaceId,
      slug,
      fingerprint: stepsFingerprint(trace.steps),
    });
    return promotedSkills.put(record);
  });

  router.register('browser.actionCache.demote', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.demote', params, ctx);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    // Resolved by NAME, not by slug: the agent knows the flow by the name it
    // saved it under, and asking it to work out the slug would be asking it to
    // reimplement toPromotedSlug.
    const record = promotedSkills.getByName(workspaceId, name);
    if (!record) return { ok: false, reason: `"${name}" is not promoted in this workspace` };
    const removed = await promotedSkills.remove(workspaceId, record.slug);
    return removed ? { ok: true } : { ok: false, reason: 'the promoted flow could not be removed' };
  });

  router.register('browser.actionCache.promoted', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.actionCache.promoted', params, ctx);
    const urlKey = typeof params['urlKey'] === 'string' ? params['urlKey'] : undefined;
    const records = urlKey
      ? promotedSkills.listForUrlKey(workspaceId, urlKey)
      : promotedSkills.list(workspaceId);
    return { promoted: records };
  });

  // ── Per-site procedural memory ──────────────────────────────────────────
  //
  // Same fail-closed cacheWorkspace() gate as the cache and the promoted
  // store: a caller whose workspace wmux did not itself resolve gets nothing.
  // The store holds what went wrong on a domain, and serving one workspace's
  // record to another would hand an agent another agent's browsing history.

  const siteMemory = getSiteMemoryStore();
  /** Default ON: only an explicit persisted false turns the feature off. */
  const siteMemoryOn = (): boolean => readSiteMemoryEnabled() !== false;

  router.register('browser.siteMemory.list', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.siteMemory.list', params, ctx);
    // OFF serves nothing — the hint pipe's whole input is this call, so an
    // empty result IS the feature being off.
    if (!siteMemoryOn()) return { records: [], memory: null };
    const domain = typeof params['domain'] === 'string' ? params['domain'] : undefined;
    if (!domain) return { records: siteMemory.list(workspaceId), memory: null };
    return { records: [], memory: siteMemory.get(workspaceId, domain) };
  });

  // ── Site guide pointers ─────────────────────────────────────────────────
  //
  // Read here rather than in the MCP process so a remote MCP host still reads
  // this app's own wmuxDir. The guides directory is not per-workspace, but the
  // call still goes through the fail-closed workspace gate: an unverified
  // caller learns nothing about which local notes exist.

  const siteGuides = getSiteGuideStore();
  let siteGuidesWereOn = false;

  router.register('browser.siteGuides.match', async (params, ctx) => {
    await cacheWorkspace('browser.siteGuides.match', params, ctx);
    // Titles and home-relative paths of local notes are local-only data, so
    // the same disclosure gate as the CDP attach info applies: a third-party
    // wire client or a hosted plugin gets the answer an off setting gives.
    if (!canDiscloseBrowserAttachInfo(ctx)) return { guides: [] };
    // Bounded at entry, before the setting read or any matching.
    const url = typeof params['url'] === 'string' ? params['url'] : '';
    if (!url || url.length > SITE_GUIDE_MAX_URL_CHARS) return { guides: [] };
    // Default OFF: only an explicit persisted true opts in. Off touches no file.
    if (readSiteGuidesEnabled() !== true) {
      siteGuidesWereOn = false;
      return { guides: [] };
    }
    // Just turned on: a listing cached before the user wrote their first
    // note must not hide it for the rest of the TTL.
    if (!siteGuidesWereOn) {
      siteGuides.invalidateListing();
      siteGuidesWereOn = true;
    }
    return { guides: siteGuides.match(url) };
  });

  router.register('browser.siteMemory.record', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.siteMemory.record', params, ctx);
    // OFF is a SILENT no-op, not an error. Every write hook here is
    // fire-and-forget with a `.catch(() => {})`, so an error would be consumed
    // by nobody and would only ever show up as a puzzling log line.
    if (!siteMemoryOn()) return { ok: true, skipped: true };
    const domain = typeof params['domain'] === 'string' ? params['domain'] : '';
    if (!domain) return { ok: false, reason: 'no domain' };
    const kind = typeof params['kind'] === 'string' ? params['kind'] : 'failure';
    const now = Date.now();

    if (kind === 'success') {
      // Counter only, and never allowed to create a file: see recordSuccess.
      return { ok: await siteMemory.recordSuccess(workspaceId, domain, now) };
    }
    if (kind === 'note') {
      const built = buildNoteEntry(params['note'], now);
      if (!built.ok) {
        if (built.reason !== 'empty') siteMemory.noteRefusal(built.reason);
        return { ok: false, reason: built.reason };
      }
      return {
        ok: await siteMemory.recordNote(workspaceId, domain, built.entry, now),
        entryId: built.entry.id,
      };
    }
    const source = params['source'];
    const built = buildFailureEntry(
      {
        // Normalised HERE, never trusted from the caller. The store's whole
        // reason for believing a urlKey carries no credential is that
        // normalizeUrlKey dropped the query and the userinfo — and a caller
        // that simply sends a raw href would defeat that by handing over a
        // string those rules were never applied to. The path is screened
        // separately, by safeStorableUrlKey inside buildFailureEntry.
        urlKey:
          typeof params['urlKey'] === 'string' ? normalizeUrlKey(params['urlKey']) : '',
        what: typeof params['what'] === 'string' ? params['what'] : '',
        cause: typeof params['cause'] === 'string' ? params['cause'] : '',
        tryInstead: typeof params['tryInstead'] === 'string' ? params['tryInstead'] : '',
        source: source === 'navigate' || source === 'agent' ? source : 'replay',
      },
      now,
    );
    if (!built.ok) {
      if (built.reason !== 'empty') siteMemory.noteRefusal(built.reason);
      return { ok: false, reason: built.reason };
    }
    return {
      ok: await siteMemory.recordFailure(workspaceId, domain, built.entry, now),
      entryId: built.entry.id,
    };
  });

  router.register('browser.siteMemory.forget', async (params, ctx) => {
    const workspaceId = await cacheWorkspace('browser.siteMemory.forget', params, ctx);
    // Deliberately NOT gated on the flag. Someone who turns the feature off
    // must still be able to delete what it recorded before they did — a
    // forget that only worked while recording was enabled would be a trap.
    const domain = typeof params['domain'] === 'string' ? params['domain'] : '';
    if (!domain) return { removed: 0 };
    const entryId = typeof params['entryId'] === 'string' ? params['entryId'] : undefined;
    return siteMemory.forget(workspaceId, domain, entryId);
  });

  // ── Automation lease RPC (#517) ─────────────────────────────────────────
  // Out-of-process automation (Playwright in the MCP process) drives the guest
  // directly over CDP, bypassing the browser.* handlers above — it takes a
  // TTL-bounded lease around each tool invocation instead, renewing during
  // long waits.
  router.register('browser.lease.acquire', async (params, ctx) => {
    const scope = scopeFor('browser.lease.acquire', params, ctx);
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    // The MCP lane's per-operation authorization for protected panes. The gate
    // above has already refused a pane it must refuse; what is left is to say
    // whether this caller IS protected, so the lane applies its own checks
    // (evaluate, cookies, downloads, memory) to the operation. Asked with no
    // surfaceId it is authorization only: an unnamed acquire would otherwise
    // lease the workspace's first live session, which may be somebody else's.
    if (params['authorize'] === true) {
      const pd = protectedDecisionOf(ctx);
      const policy: BrowserPolicyAuthorization = pd
        ? { protected: true, epoch: pd.epoch, hosts: pd.hosts }
        : { protected: false };
      if (!surfaceId) return { token: null, policy };
      const resolvedForAuth = await resolveTargetSurface(surfaceId, scope, 'browser.lease.acquire');
      const userHold = resolvedForAuth ? agentControl?.refusal(resolvedForAuth, 'browser.lease.acquire') : null;
      if (userHold) throw userHold;
      return { token: resolvedForAuth ? webviewCdpManager.acquireRpcLease(resolvedForAuth) : null, policy };
    }
    // Wake a discarded guest so out-of-process (Playwright) automation gets a
    // live target under its lease (#517 slice C). Without surfaceId this
    // defaults to any discarded surface in builtin mode; external mode blocks
    // the default lookup (see resolveTargetSurface).
    const resolved = await resolveTargetSurface(surfaceId, scope, 'browser.lease.acquire');
    if (!resolved) return { token: null };
    const userHold = agentControl?.refusal(resolved, 'browser.lease.acquire');
    if (userHold) throw userHold;
    return { token: webviewCdpManager.acquireRpcLease(resolved) };
  });
  // `waitMs` parks the call until the lease is revoked or released (at most
  // LEASE_WATCH_MAX_MS), so the holder hears about a Stop at once instead of
  // polling. The reply says `watched: true` when it waited; a holder that does
  // not see it is talking to a main that ignores waitMs and paces itself.
  router.register('browser.lease.renew', async (params, ctx) => {
    const token = typeof params['token'] === 'string' ? params['token'] : '';
    const waitMs = typeof params['waitMs'] === 'number' && Number.isFinite(params['waitMs'])
      ? Math.min(Math.max(0, params['waitMs']), LEASE_WATCH_MAX_MS)
      : 0;
    const userEnded = () => {
      const revoked = webviewCdpManager.rpcLeaseRevocation(token);
      if (revoked) throw new Error(`browser.lease.renew: ${revoked.message}`);
    };
    userEnded();
    const ok = webviewCdpManager.renewRpcLease(token);
    if (!ok || waitMs === 0) return { ok };
    const signal = ctx?.signal;
    await untilAborted(webviewCdpManager.watchRpcLease(token, waitMs), signal);
    // The holder hung up while parked (its process died): no final renew, so
    // the lease lapses at the TTL the park started with instead of being
    // carried another full TTL by a caller that is gone.
    if (signal?.aborted) return { ok: false, watched: true };
    userEnded();
    return { ok: webviewCdpManager.renewRpcLease(token), watched: true };
  });
  router.register('browser.lease.release', async (params) => {
    const token = typeof params['token'] === 'string' ? params['token'] : '';
    return { ok: webviewCdpManager.releaseRpcLease(token) };
  });

  /**
   * browser.tabs
   * Workspace-exact control-plane operations for the browser_tabs MCP tool.
   * params: { action, workspaceId, surfaceId?, url? }
   *
   * This is deliberately a wmux.internal RPC: workspaceId is resolved by the
   * bundled MCP server, not trusted from an arbitrary capability-bearing
   * plugin. The renderer re-checks ownership at the mutation boundary.
   */
  router.register('browser.tabs', async (params, ctx) => {
    const actionValue = typeof params['action'] === 'string' ? params['action'] : 'list';
    if (!(BROWSER_TABS_ACTIONS as readonly string[]).includes(actionValue)) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `Unknown browser_tabs action "${actionValue}".`,
      );
    }
    const action = actionValue as BrowserTabsAction;
    // #922 PR-C — the last method that read the workspace straight out of the
    // body now decides it the same way its siblings do. `select` and `close`
    // act on a surface, so leaving it outside the table meant one method could
    // still be pointed anywhere the lane rules would have refused.
    //
    // What this does NOT close, and what did: `browser.tabs` is
    // `wmux.internal`, which no plugin can declare — but `PermissionEnforcer`
    // used to allow an envelope-less caller BEFORE it looked at the capability,
    // so a legacy caller reached this method at all. Scoping here confines the
    // identified lanes; under ruling (c) the legacy lane still accepts the
    // workspace such a caller names. That lane was closed at the gate by
    // #1111 (enforce mode refuses it before this runs), not by this table.
    const scoped = scopeFor('browser.tabs', params, ctx);
    const workspaceId = scoped && scoped.length > 0 ? scoped : '';
    if (!workspaceId) {
      return browserTabsError(
        'BROWSER_TABS_WORKSPACE_UNRESOLVED',
        'The calling workspace is unavailable.',
      );
    }

    const surfaceId =
      typeof params['surfaceId'] === 'string' && params['surfaceId'].length > 0
        ? params['surfaceId']
        : undefined;
    const url = typeof params['url'] === 'string' ? params['url'] : undefined;
    const listScope = isBrowserTabsScope(params['scope'])
      ? params['scope']
      : DEFAULT_BROWSER_TABS_SCOPE;
    if (params['scope'] !== undefined && !isBrowserTabsScope(params['scope'])) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `browser_tabs scope must be one of ${BROWSER_TABS_SCOPES.join(', ')}.`,
      );
    }
    if (action !== 'list' && params['scope'] !== undefined) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `browser_tabs ${action} does not accept scope.`,
      );
    }
    if (
      (action === 'select' || action === 'close' || action === 'borrow' || action === 'return')
      && !surfaceId
    ) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `browser_tabs ${action} requires a surfaceId returned by browser_tabs list.`,
      );
    }
    if ((action === 'list' || action === 'new') && surfaceId) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `browser_tabs ${action} does not accept surfaceId.`,
      );
    }
    if (action !== 'new' && url !== undefined) {
      return browserTabsError(
        'BROWSER_TABS_INVALID_ARGUMENT',
        `browser_tabs ${action} does not accept url.`,
      );
    }

    // Phase 2 'chrome' backend: all four actions operate on the dedicated
    // Chrome instance's wmux-opened tabs (registry-scoped by workspace).
    if (backend() === 'chrome') {
      const chrome = await resolveChromeClient('browser.tabs', ctx, workspaceId);
      const launcher = chrome.client;
      const caller = openerCaller(openerKeyOf(params), chrome);
      if (action === 'new') {
        if (url) {
          try {
            await validateUrl(url, 'browser.tabs', navigationPolicy());
          } catch (error) {
            return browserTabsError(
              'BROWSER_TAB_URL_BLOCKED',
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        try {
          const opened = await keepForCaller(await launcher.openTab(url ?? 'about:blank', workspaceId), launcher, ctx, 'browser.tabs');
          // Before the descriptor is built, so the reply already reports this
          // caller as the opener of the tab it just asked for.
          if (caller.openerKey) surfaceOpeners.note(opened.surfaceId, caller.openerKey, chrome.callerPtyId);
          return { ok: true, action: 'new', tab: chromeTabDescriptor(opened, caller) };
        } catch (error) {
          return browserTabsError(
            'BROWSER_TAB_CREATE_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      const targets = await launcher.listTargets(workspaceId);
      // The label every row carries on live, and what borrow/return act on.
      const ownerOf = (id: string) => liveOwnerOf(launcher, id, workspaceId);
      // Is the write gate actually in force? Labels are reported either way -
      // they are facts about who opened a tab — but a FILTER whose meaning is
      // "what you may write to" reports the wrong set under the 'all' opt-out,
      // where the answer is everything.
      const gated = !!liveWritePolicy(launcher);
      if (action === 'list') {
        const rows = targets.map((t) => ({
          ...t,
          // Only live has a distinction to report. On a dedicated instance the
          // field stays absent rather than being stamped 'agent' everywhere,
          // which would imply a policy that backend does not have.
          ...(launcher.writeScope && { owner: ownerOf(t.surfaceId) }),
        }));
        const filtered =
          listScope === 'all' || !gated
            ? rows
            : rows.filter((t) =>
                listScope === 'agent' ? t.owner !== 'user' : t.owner === 'user',
              );
        return {
          ok: true,
          action: 'list',
          tabs: filtered.map((t) => chromeTabDescriptor(t, caller)),
        };
      }
      const match =
        targets.find((t) => t.surfaceId === surfaceId) ??
        // transitional: accept a raw CDP targetId as a surfaceId (pre-stable-id
        // handles agents may still be holding); remove next release.
        targets.find((t) => t.targetId === surfaceId);
      if (!match) {
        return browserTabsError(
          'BROWSER_TAB_NOT_FOUND',
          `browser_tabs ${action}: no wmux-opened Chrome tab with surfaceId "${surfaceId}" in this workspace — ` +
            'the Chrome tab that held this surface may have been replaced or closed by Chrome; open a new one.',
        );
      }
      if (action === 'borrow' || action === 'return') {
        const scopeApi = launcher.writeScope;
        if (!scopeApi) {
          return browserTabsError(
            'BROWSER_TAB_BORROW_UNSUPPORTED',
            `browser_tabs ${action} applies to Live Chrome only. On this backend every tab an ` +
              'agent can address is one wmux opened, so there is nothing to lend.',
          );
        }
        if (action === 'return') {
          const returned = scopeApi.returnBorrow(match.surfaceId, workspaceId);
          return { ok: true, action: 'return', surfaceId: match.surfaceId, returned };
        }
        // Already writable: answer with the grant rather than asking the user a
        // question whose answer cannot change anything. Two ways that happens -
        // the tab is already ours or lent to us, or the operator turned the gate
        // off entirely, in which case a prompt would train them to click Approve
        // for permission they had already granted in the settings file.
        if (!gated || ownerOf(match.surfaceId) !== 'user') {
          return {
            ok: true,
            action: 'borrow',
            result: 'borrowed',
            tab: chromeTabDescriptor({ ...match, owner: ownerOf(match.surfaceId) }, caller),
          };
        }
        if (!requestBorrowApproval) {
          return browserTabsError(
            'BROWSER_TAB_BORROW_REFUSED',
            'user_denied: there is no way to ask the user for this tab in this build, and a tab ' +
              'is never lent without them saying so.',
          );
        }
        // The pending slot is taken BEFORE the prompt opens, so a second
        // request cannot slip in between the check and the dialog.
        if (!scopeApi.beginBorrow(match.surfaceId, workspaceId)) {
          return browserTabsError(
            'BROWSER_TAB_BORROW_REFUSED',
            `borrow_pending: the user is already being asked about "${match.surfaceId}". ` +
              'Wait for that answer instead of asking again.',
          );
        }
        let outcome: BorrowApprovalOutcome;
        try {
          outcome = await requestBorrowApproval({
            workspaceId,
            surfaceId: match.surfaceId,
            title: match.title ?? '',
            origin: originOf(match.url),
          });
        } catch {
          // A prompt pipeline that failed did not produce a yes.
          outcome = 'denied';
        }
        // Released on every outcome, recording the grant only on an explicit
        // yes: a slot that leaked would leave the tab un-askable for the rest of
        // the session.
        scopeApi.settleBorrow(match.surfaceId, workspaceId, outcome === 'approved');
        if (outcome === 'approved') {
          return {
            ok: true,
            action: 'borrow',
            result: 'borrowed',
            tab: chromeTabDescriptor({ ...match, owner: 'borrowed' }, caller),
          };
        }
        return browserTabsError(
          'BROWSER_TAB_BORROW_REFUSED',
          outcome === 'timeout'
            ? `borrow_timeout: nobody answered within the deadline, so "${match.surfaceId}" stays ` +
                'the user\'s. Ask again when they are at the keyboard.'
            : `user_denied: the user did not lend "${match.surfaceId}".`,
        );
      }
      if (action === 'select') {
        // Real tab focus where the backend supports it: live attach, and
        // dedicated instances since "Show in Chrome" (the same activation the
        // automation's own bringToFront performs).
        if (launcher.selectSurface) await launcher.selectSurface(match.surfaceId);
        return {
          ok: true,
          action: 'select',
          tab: chromeTabDescriptor(
            { ...match, ...(launcher.writeScope && { owner: ownerOf(match.surfaceId) }) },
            caller,
          ),
        };
      }
      // action === 'close'. Closing a tab is a write, so it goes through the
      // same gate the leased write RPCs do — browser_tabs must not be the way
      // round the policy.
      const closeOwner = ownerOf(match.surfaceId);
      if (gated && closeOwner === 'user') {
        return browserTabsError(
          'BROWSER_TABS_SCOPE_REFUSED',
          agentWindowScopeMessage('browser_tabs close', match.surfaceId),
        );
      }
      const closed = await launcher.closeSurface(match.surfaceId);
      if (!closed) {
        return browserTabsError('BROWSER_TABS_UNAVAILABLE', 'browser_tabs close: Chrome did not close the tab.');
      }
      // Descriptor first, then forget: the reply still reports who owned the
      // tab, and no later surface can inherit the ownership of a dead id.
      const closedTab = chromeTabDescriptor(
        { ...match, ...(launcher.writeScope && { owner: closeOwner }) },
        caller,
      );
      surfaceOpeners.forget(match.surfaceId);
      return { ok: true, action: 'close', closed: closedTab };
    }

    // borrow / return are live-only. Every other backend reaches here, where
    // there is no user tab to lend: builtin surfaces are wmux's own panes and an
    // external open is fire-and-forget. Refusing is the honest answer — falling
    // through to the renderer would have it reject an action it never heard of.
    if (action === 'borrow' || action === 'return') {
      return browserTabsError(
        'BROWSER_TAB_BORROW_UNSUPPORTED',
        `browser_tabs ${action} applies to Live Chrome only. On this backend every tab an agent ` +
          'can address is one wmux opened, so there is nothing to lend.',
      );
    }

    // #517 backend fork: 'new' is an open-shaped action, so external mode
    // delegates it like browser.open. list/select/close keep operating on
    // builtin surfaces only (external opens are fire-and-forget, untracked).
    if (action === 'new' && backend() === 'external') {
      if (!url) {
        return browserTabsError(
          'BROWSER_TABS_INVALID_ARGUMENT',
          `browser_tabs new requires a url when the browser backend is 'external'.`,
        );
      }
      // URL validation failure is a URL_BLOCKED error; a failed OS launch is a
      // CREATE_FAILED — the two must not share a code (agents branch on it).
      try {
        await validateUrl(url, 'browser.tabs', navigationPolicy());
      } catch (error) {
        return browserTabsError(
          'BROWSER_TAB_URL_BLOCKED',
          error instanceof Error ? error.message : String(error),
        );
      }
      try {
        const opened = await delegateExternal(url, 'browser.tabs');
        // BrowserTabsResult external variant — the MCP consumer validates the
        // response shape (isBrowserTabsResult), so a raw ExternalOpenResult
        // would be rejected after the tab already opened, and retries would
        // spawn duplicate tabs (codex P1).
        return { ok: true, action: 'new', backend: 'external', opened: true, url: opened.url };
      } catch (error) {
        return browserTabsError(
          'BROWSER_TAB_CREATE_FAILED',
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (action === 'new' && url !== undefined) {
      try {
        await validateUrl(url, 'browser.tabs', navigationPolicy());
      } catch (error) {
        return browserTabsError(
          'BROWSER_TAB_URL_BLOCKED',
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    // Closing a tab the user paused or took over is an agent action on it like
    // any other, and the one that would end the user's hold for good.
    // Answered as a tabs error rather than thrown: the tool relabels a thrown
    // error "temporarily unavailable", which would invite a retry.
    if (action === 'close' && surfaceId) {
      const userHold = agentControl?.refusal(surfaceId, 'browser_tabs close');
      if (userHold) return browserTabsError('BROWSER_TABS_SCOPE_REFUSED', userHold.message);
    }
    const rendered = await sendToRenderer(getWindow, 'browser.tabs', {
      action,
      workspaceId,
      ...(surfaceId && { surfaceId }),
      ...(url !== undefined && { url }),
      ...(action === 'new' && { partition: partitionFor(ctx) }),
      ...((action === 'select' || action === 'close') && botTabsOf(ctx)),
    });
    // A bot's tabs are listed to that bot's worker and the owner, and the
    // worker sees no other.
    const listed = (rendered as { tabs?: Array<{ botId?: unknown; surfaceId?: unknown; url?: unknown }> } | null | undefined)?.tabs;
    if (action === 'list' && ctx?.operator !== true && Array.isArray(listed)) {
      return applyBuiltinOpeners({ ...(rendered as object), tabs: listed.filter((t) => t.botId === ctx?.browserWorker?.botId)
        .map((t) => (typeof t.surfaceId === 'string' && typeof t.url === 'string' && (personHas(t.surfaceId) || sleepsMasked(t.surfaceId, t.url)) ? { ...t, url: addressWithoutQuery(t.url) } : t)) }, openerKeyOf(params));
    }
    // The renderer owns the pane tree; main owns who opened what. Stamping the
    // opener on the way back is what lets `browser_tabs list` mark a row as the
    // caller's own — and records the tab a `new` just created as theirs.
    return applyBuiltinOpeners(rendered, openerKeyOf(params));
  });

  /**
   * browser.surface.adopt
   * Claim a browser surface nobody owns for the calling connection.
   * params: { workspaceId, surfaceId, openerKey }
   *
   * The unsaid-target fallback lets a connection that has opened nothing use a
   * surface nobody claims — one restored after a restart, or opened by a
   * person. Without recording that claim, EVERY such connection resolves to
   * the same surface and they overwrite each other's page: the exact defect
   * this routing exists to fix, one level down.
   *
   * First claim wins, and only over an unowned surface: a caller cannot take a
   * surface from the connection that opened it, so the method is a claim on
   * something free rather than a transfer. Answering `{ ok: true, owner }` for
   * both outcomes keeps the loser's call cheap — it reads the verdict rather
   * than an error it would have to interpret.
   */
  router.register('browser.surface.adopt', async (params, ctx) => {
    const workspaceId = scopeFor('browser.surface.adopt', params, ctx);
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : '';
    const openerKey = openerKeyOf(params);
    if (!workspaceId || !surfaceId || !openerKey) {
      throw new Error('browser.surface.adopt: workspaceId, surfaceId and openerKey are required.');
    }
    // A Chrome surface is judged by the same rule `browser.cdp.info` reported
    // it with, so a restarted agent can re-claim its pane's tab.
    const chrome =
      backend() === 'chrome' ? await resolveChromeClient('browser.surface.adopt', ctx, workspaceId) : undefined;
    // Only a tab the caller could have been offered: one its own Chrome holds
    // for this workspace. Without this, a claim on any id — another pane's,
    // another workspace's — would be recorded and later read back as `mine`.
    if (chrome) {
      const offered = await chrome.client.cdpInfoTargets(workspaceId);
      if (!offered.some((t) => t.surfaceId === surfaceId && t.workspaceId === workspaceId)) {
        throw new Error(
          `browser.surface.adopt: "${surfaceId}" is not a Chrome tab of this workspace in the calling ` +
            "pane's browser profile.",
        );
      }
    }
    // A tab still loading, which main does not know yet: the window says whether it is a bot's.
    if (backend() === 'builtin' && ctx?.operator !== true && !ctx?.browserWorker && !webviewCdpManager.getTarget(surfaceId, workspaceId)) {
      const listed = (await sendToRenderer(getWindow, 'browser.tabs', { action: 'list', workspaceId }).catch(() => null)) as { tabs?: Array<{ surfaceId?: unknown; botId?: unknown }> } | null | undefined;
      if (Array.isArray(listed?.tabs) && listed.tabs.some((t) => t.surfaceId === surfaceId && t.botId)) {
        throw new Error('browser.surface.adopt: BROWSER_NOT_OWNED: that tab is a bot\'s own. Do not retry; use a tab from browser_tabs list.');
      }
    }
    if (!isUnclaimedBy(surfaceId, openerCaller(openerKey, chrome))) {
      return { ok: true, owner: 'other' as const };
    }
    surfaceOpeners.note(surfaceId, openerKey, callerPaneOf(ctx));
    return { ok: true, owner: 'mine' as const };
  });

  /**
   * browser.open
   * Opens a new browser surface in the active pane.
   * params: { url?: string, private?: boolean }
   */
  router.register('browser.open', async (params, ctx) => {
    const url = typeof params['url'] === 'string' ? params['url'] : undefined;
    // A private tab lives on the one in-memory partition every private tab
    // shares. It is chosen by this flag, never by a caller-named partition.
    const wantPrivate = params['private'] === true;
    // #922 PR-C — `browser.open` joins the lane table its siblings already use.
    //
    // It was left out on purpose while `declared` accepted any named workspace:
    // folding it in then would have newly refused an approved wire caller that
    // omits `workspaceId`, which #922 held for this track. Now the omission has
    // an answer — a caller that claimed resolves through the `verified` lane —
    // and the refusal that remains is the one every other `browser.*` method
    // already gives. So this does not tighten a rule; it stops one method from
    // being the exception to it.
    //
    // Applied on the 'external' branch too. The OS browser belongs to no
    // workspace, but the call still comes from one: the caller's identity is
    // verified the same way as on every other backend, and the backend for a
    // call is chosen from that workspace (per-workspace backends build on it).
    const workspaceId = scopeFor('browser.open', params, ctx);
    const openerKey = openerKeyOf(params);
    if (wantPrivate && backend() === 'chrome') {
      throw new Error('browser.open: private tabs need the builtin browser backend.');
    }
    if (backend() === 'chrome') {
      // Dedicated-Chrome open: a tracked tab with a real handle — unlike
      // 'external', about:blank is a valid open here (auto-open path). Always a
      // NEW tab, so there is no reuse question to answer on this backend.
      const { client: launcher, callerPtyId } = await resolveChromeClient('browser.open', ctx, workspaceId);
      if (url) await validateUrl(url, 'browser.open', navigationPolicy());
      const opened = await keepForCaller(await launcher.openTab(url ?? 'about:blank', workspaceId), launcher, ctx, 'browser.open');
      if (openerKey) surfaceOpeners.note(opened.surfaceId, openerKey, callerPtyId);
      // The launcher's stable surfaceId keeps the engine's auto-open→pin
      // contract AND survives Chrome swapping the target behind the tab.
      return { ok: true, backend: 'chrome', surfaceId: opened.surfaceId, url: opened.url };
    }
    // A private open on the 'external' backend stays in the app: the OS
    // browser cannot honour "private", and the builtin webview always exists.
    if (backend() === 'external' && !wantPrivate) {
      // Missing url is an argument error, not the backend contract error —
      // conflating them makes agents "work around" a tool that would succeed
      // with a url (GLM P3). There is no about:blank to open externally.
      if (!url) {
        throw new Error(
          `browser.open: a url is required when the browser backend is 'external' (nothing to open in the OS browser without one).`,
        );
      }
      return delegateExternal(url, 'browser.open');
    }
    if (url) await validateUrl(url, 'browser.open', navigationPolicy());
    // Builtin reuse, re-decided now that main knows who opened what.
    //
    // The renderer reuses the workspace's FIRST browser surface in pane-tree
    // order whenever one exists. That is right for one agent and wrong for two:
    // agent B's browser_open navigated agent A's pane and handed B A's
    // surfaceId, so every later unsaid call of B's landed there too. So a
    // surface another connection opened is left alone and B gets its own pane;
    // a surface nobody claims is still reused — and ADOPTED, the same rule the
    // unsaid-target fallback uses — and so is one this connection opened, even
    // when it is not the first in the tree. A caller with no opener key (the
    // CLI, a person's pane button) keeps the old behavior exactly.
    if (ctx?.browserWorker) {
      // The tab this open would take the page of, when the owner has it.
      const mine = await reusableBuiltinSurface(ctx.browserWorker.workspaceId, openerKey ?? '', false, ctx.browserWorker.botId);
      const hold = mine.kind === 'mine' ? agentControl?.refusal(mine.surfaceId, 'browser.open') : null;
      if (hold) throw hold;
      if (mine.kind === 'mine') await paymentStop('browser.navigate', { surfaceId: mine.surfaceId }, ctx.browserWorker, ctx);
    }
    if (openerKey && workspaceId) {
      const reusable = await reusableBuiltinSurface(workspaceId, openerKey, wantPrivate, ctx?.browserWorker?.botId);
      if (reusable.kind === 'blocked' || (reusable.kind === 'mine' && !reusable.first)) {
        // `blocked` also covers a list we could not read: opening blind is
        // exactly the case this guard exists for, so it fails CLOSED.
        //
        // A reusable surface that is not first cannot be reached through the
        // renderer's open (it always takes the first), so it is driven
        // directly instead — same surface, same navigation, no new pane.
        if (reusable.kind === 'mine') {
          surfaceOpeners.note(reusable.surfaceId, openerKey);
          if (url) {
            const navigated = await sendToRenderer(getWindow, 'browser.navigate', {
              url,
              workspaceId,
              surfaceId: reusable.surfaceId,
              ...botTabsOf(ctx),
            });
            // Reported, not swallowed: the pane may have been closed or
            // unmounted between the list and this call, and answering `ok`
            // with a url the surface never loaded is the kind of quiet lie
            // that costs an agent a whole flow.
            const failure = (navigated as { error?: unknown } | null | undefined)?.error;
            if (typeof failure === 'string') return { error: failure };
          }
          return { ok: true, surfaceId: reusable.surfaceId, url: url ?? reusable.url, reused: true };
        }
        const created = await sendToRenderer(getWindow, 'browser.tabs', {
          action: 'new',
          workspaceId,
          ...(url !== undefined && { url }),
          partition: wantPrivate ? PRIVATE_BROWSER_PARTITION : partitionFor(ctx),
        });
        const tab = (created as { ok?: unknown; tab?: { surfaceId?: unknown; url?: unknown } })?.ok === true
          ? (created as { tab?: { surfaceId?: unknown; url?: unknown } }).tab
          : undefined;
        if (typeof tab?.surfaceId !== 'string') {
          // Falling through to the reuse path here would open the very surface
          // this branch exists to protect, so the failure is reported instead.
          return {
            error:
              'browser.open: could not create a browser surface for this caller ' +
              '(the workspace already holds another agent\'s browser and a new pane could not be opened).',
          };
        }
        surfaceOpeners.note(tab.surfaceId, openerKey);
        return { ok: true, surfaceId: tab.surfaceId, url: typeof tab.url === 'string' ? tab.url : url };
      }
    }
    const opened = await sendToRenderer(getWindow, 'browser.open', {
      partition: wantPrivate ? PRIVATE_BROWSER_PARTITION : partitionFor(ctx),
      ...(url && { url }),
      // A person's new tab (`wmux open --new`). An agent (opener key) gets its
      // own tab through browser_tabs new; adding one to the first browser pane
      // could land in another agent's pane.
      ...(params['newTab'] === true && !openerKey && { newTab: true }),
      // The workspace now comes from `scopeFor` above, not straight from the
      // request. It is still dropped when absent, and the renderer then falls
      // back to the UI-active workspace — but under `mcp.mode: enforce` an
      // absent value means the lane table ALLOWED an unscoped caller (operator,
      // or legacy naming a workspace), never that an identified one forgot to
      // say. In shadow the old request-derived value is passed through
      // unchanged, so the rollback lever still restores the previous behaviour.
      ...(workspaceId && { workspaceId }),
      // #3123 — the caller's terminal, only as main attested it (callerPaneOf): a tab opened in its
      // pane keeps it in the split's terminal column. Never a request field.
      ...((() => { const source = callerPaneOf(ctx); return source ? { sourcePtyId: source } : {}; })()),
    });
    // Whatever came back — a fresh surface, or the unclaimed one just adopted —
    // now belongs to this caller, so its unsaid calls stay on it. Never a
    // surface somebody else already owns: the guard above should have kept us
    // away from those, and re-stamping one here would be how a race turns into
    // a stolen tab.
    const openedSurfaceId = (opened as { surfaceId?: unknown } | null | undefined)?.surfaceId;
    if (
      openerKey
      && typeof openedSurfaceId === 'string'
      && openedSurfaceId
      && isUnclaimedBy(openedSurfaceId, openerKey)
    ) {
      surfaceOpeners.note(openedSurfaceId, openerKey);
    }
    return opened;
  });

  /**
   * browser.close
   * Closes the browser panel.
   * params: { surfaceId?: string, workspaceId?: string }
   */
  router.register('browser.close', async (params, ctx) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    // #922 PR-C — both branches now resolve through the lane table.
    //
    // `scopeFor` used to run on the chrome branch alone, because folding the
    // builtin one in would have refused an approved wire caller that omits
    // `workspaceId` before that omission had an answer. The `verified` lane is
    // that answer, so the two branches stop disagreeing about who owns the
    // surface being torn down — and a close is a teardown, which is the worst
    // place for the two to differ. Called ONCE: `scopeFor` writes an audit
    // entry, and one decision should leave one record.
    const workspaceId = scopeFor('browser.close', params, ctx);
    const chrome = chromeCallerOf('browser.close', ctx, workspaceId);
    // Not a registerLeased method (it closes a surface rather than driving one),
    // so it takes the live write gate itself. Closing somebody's tab is a write
    // by any reading of the word.
    await guardLiveWrite('browser.close', params, workspaceId, chrome);
    // Chrome tabs live outside the renderer entirely, so the bridge send below
    // was a silent no-op for them — browser_close simply never worked on the
    // chrome backend. Close them here instead.
    if (backend() === 'chrome') {
      const scope = workspaceId;
      const caller = await chrome();
      const launcher = caller.client;
      if (surfaceId) {
        // Ownership first, exactly like browser.tabs close: a launcher is
        // shared by every workspace bound to its profile, so closeSurface()
        // alone would let workspace A tear down workspace B's tab. Scoping
        // through listTargets is the same check browser_tabs already makes
        // (an undefined scope stays unfiltered, preserving shadow-mode
        // semantics). The transitional raw-targetId handle folds in here.
        const own = await launcher.listTargets(scope);
        const match =
          own.find((t) => t.surfaceId === surfaceId) ??
          // transitional: the caller may still hold a raw CDP targetId from
          // before stable surface ids; map it once. Remove next release.
          own.find((t) => t.targetId === surfaceId);
        if (match && (await launcher.closeSurface(match.surfaceId))) {
          surfaceOpeners.forget(match.surfaceId);
          return { ok: true, backend: 'chrome', closed: true, surfaceId: match.surfaceId };
        }
        // Second chance: the surface may belong to another PROFILE's launcher
        // (the caller's workspace binding changed since the tab was opened).
        // Only the owning workspace may close it — a cross-workspace close is
        // exactly the tear-down-someone-else's-browser hazard #810 exists for.
        const owner = chromeRegistry?.ownerOfSurface(surfaceId);
        const sameWorkspace =
          !!owner && (scope === undefined || (owner.workspaceId !== undefined && owner.workspaceId === scope));
        // A pane's exclusive Chrome is that pane's alone, in both directions:
        // a pane-bound caller may not reach into the workspace's Chrome, and
        // nobody else may reach into a pane's. The old cross-profile fallback
        // (a workspace whose binding changed) survives only when neither side
        // is pane-bound.
        const crossesPane =
          !!owner
          && owner.profile !== caller.profile
          && (caller.paneBound || !!chromeRegistry?.isPaneBound(owner.profile));
        if (owner && crossesPane && sameWorkspace) {
          // Said plainly rather than folded into "not found": the caller can
          // see this tab in its workspace and would otherwise retry forever.
          throw new Error(
            scope === undefined && !!chromeRegistry?.isPaneBound(owner.profile)
              ? `browser.close: Chrome tab "${surfaceId}" is in a pane's own Chrome profile and this call ` +
                  'names no workspace, so it cannot be shown to come from that pane. Close it from the pane ' +
                  'that owns it.'
              : `browser.close: Chrome tab "${surfaceId}" is in another pane's Chrome profile; only that ` +
                  'pane can close it. Do not retry.',
          );
        }
        // An undefined scope (shadow mode, caller sent no workspaceId) closes
        // unfiltered — the same meaning the primary path's listTargets(scope)
        // gives it — so an unbound/stale handle stays retirable there too.
        if (owner && !crossesPane && sameWorkspace) {
          if (await owner.client.closeSurface(surfaceId)) {
            surfaceOpeners.forget(surfaceId);
            return { ok: true, backend: 'chrome', closed: true, surfaceId };
          }
        }
        throw new Error(
          `browser.close: no wmux-opened Chrome tab with surfaceId "${surfaceId}" in this workspace ` +
            '(it may already be closed, or belong to another workspace).',
        );
      }
      // No surfaceId: close this workspace's most recently opened tab. There
      // is no "active" chrome tab to fall back on, so closing all of them (or
      // an arbitrary one) would both be worse than one explicit pick. A caller
      // that says who it is closes its own newest, else the newest nobody
      // claims, and never another connection's (a tab its page opened is
      // that connection's too). One that does not keeps the newest.
      const own = await launcher.listTargets(scope);
      const openerKey = openerKeyOf(params);
      const who = openerCaller(openerKey, caller);
      const newestWhere = (verdict: 'mine' | undefined) => [...own].reverse().find((t) => surfaceOpeners.verdict(t.surfaceId, who) === verdict);
      const newest = openerKey ? newestWhere('mine') ?? newestWhere(undefined) : own[own.length - 1];
      if (!newest) {
        throw new Error(
          own.length > 0
            ? 'browser.close: every wmux Chrome tab in this workspace belongs to another agent; name one by surfaceId to close it.'
            : 'browser.close: this workspace has no open wmux Chrome tab to close.',
        );
      }
      await launcher.closeSurface(newest.surfaceId);
      surfaceOpeners.forget(newest.surfaceId);
      return { ok: true, backend: 'chrome', closed: true, surfaceId: newest.surfaceId };
    }
    // The renderer closes the named tab, or this workspace's browser tab when
    // none is named; refuse if that could be a tab the user paused or took over.
    // Unnamed, the held tabs are checked against the workspace's surfaces as the
    // renderer lists them: a discarded held tab has no live CDP target to find.
    if (surfaceId) {
      const userHold = agentControl?.refusal(surfaceId, 'browser.close');
      if (userHold) throw userHold;
    } else {
      for (const t of webviewCdpManager.listTargets()) {
        // An unnamed close never closes a bot's tab, so a hold on one does not stop it.
        if (t.botId || (workspaceId && t.workspaceId !== workspaceId)) continue;
        const userHold = agentControl?.refusal(t.surfaceId, 'browser.close');
        if (userHold) throw userHold;
      }
      const userHold = await heldBrowserSurfaceRefusal(getWindow, agentControl, 'browser.close', [workspaceId], (s) => !webviewCdpManager.botOfTab(s.id));
      if (userHold) throw userHold;
    }
    const closeResult = await sendToRenderer(getWindow, 'browser.close', {
      ...(surfaceId && { surfaceId }),
      // Same caller-workspace routing contract as browser.open above, and now
      // the same source: the decided scope rather than the raw request field.
      // Absent still falls back to the UI-active workspace in the renderer,
      // which under enforce means the table allowed an unscoped caller.
      ...(workspaceId && { workspaceId }),
      ...(surfaceId && botTabsOf(ctx)),
    });
    // A closed surface has no opener to report. Only the by-id shape names one
    // here; the "close this workspace's browser pane" shape resolves the
    // surface renderer-side, and a leftover entry there is inert — surface ids
    // are minted, never recycled, and the registry is capped.
    if (surfaceId && (closeResult as { ok?: unknown } | undefined)?.ok === true) {
      surfaceOpeners.forget(surfaceId);
    }
    return closeResult;
  });

  /**
   * browser.navigate
   * Navigates the active browser Surface to the given URL.
   * Tries CDP direct navigation first, falls back to renderer bridge.
   * params: { url: string, surfaceId?: string }
   */
  /**
   * Navigate and resolve once the guest has COMMITTED to the destination,
   * rather than once every subresource has finished loading (#756).
   *
   * `webContents.loadURL()` settles on full load, which has no upper bound: a
   * slow page kept the RPC open past the caller's deadline and the tool
   * reported a transport timeout for a navigation that was in fact fine. Commit
   * is the point at which the answer ("we went there") is actually known, and
   * it also releases the automation lease while the page finishes on its own.
   *
   *   loadURL() ─────────────────────────────────► full load  (unbounded)
   *        │
   *        ├── did-navigate (main frame committed) ──► resolve   ← we return here
   *        └── did-fail-load (main frame)          ──► reject
   */
  /**
   * The page itself refused to load, as opposed to the CDP plumbing failing.
   * The distinction decides whether the renderer-bridge fallback is allowed to
   * run: it is a second way to reach the SAME guest, so retrying a doomed
   * navigation there just fails again — and, because the bridge answers
   * `{ok:true}` once it has handed the URL over, it would report success for a
   * navigation that demonstrably failed.
   */
  class NavigationFailedError extends Error {}

  const navigateAwaitingCommit = (wc: Electron.WebContents, url: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        wc.off('did-navigate', onCommit);
        wc.off('did-fail-load', onFail);
      };
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err); else resolve();
      };
      function onCommit(): void { finish(); }
      function onFail(
        _event: unknown,
        errorCode: number,
        errorDescription: string,
        _validatedURL: string,
        isMainFrame: boolean,
      ): void {
        // Subframe failures are not this navigation's verdict.
        if (!isMainFrame) return;
        // ERR_ABORTED (-3) is what a superseding navigation looks like; the
        // caller's request was still issued, so do not call it a failure.
        if (errorCode === -3) return;
        finish(new NavigationFailedError(
          `browser.navigate: ${errorDescription} (${errorCode})`,
        ));
      }
      wc.on('did-navigate', onCommit);
      wc.on('did-fail-load', onFail);
      // Full load still resolves us if it beats the commit event (about:blank,
      // cached documents); a rejection here is a real navigation error.
      // Send the page we are leaving as the Referer when there is a real one,
      // which is what a click-through produces; see shared/referer for when
      // there is not (first load, about:blank, a browser-internal page).
      // getURL is guarded like getUserAgent below: a transport without it must
      // still navigate, just without a referer.
      const currentUrl = typeof wc.getURL === 'function' ? wc.getURL() : undefined;
      const referrer = refererFor(currentUrl, url);
      // Called with one argument when there is no referer, so the plain
      // navigation path keeps exactly the shape it had.
      const load = referrer ? wc.loadURL(url, { httpReferrer: referrer }) : wc.loadURL(url);
      load.then(
        () => finish(),
        (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))),
      );
    });

  const requireNavigateUrl = (params: Record<string, unknown>): string => {
    if (typeof params['url'] !== 'string' || params['url'].length === 0) {
      throw new Error('browser.navigate: missing required param "url"');
    }
    return params['url'];
  };
  registerLeased('browser.navigate', async (params, scope, ctx) => {
    const navUrl = requireNavigateUrl(params);
    await validateUrl(navUrl, 'browser.navigate', navigationPolicy());
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    // Asked again after the wait above: a bot's tab may have loaded meanwhile.
    const refused = ctx?.browserWorker ? null : botTabRefusal('browser.navigate', params, ctx);
    if (refused) throw refused;
    stopIfHeld();

    // Try CDP direct navigation first
    const target = webviewCdpManager.getTarget(surfaceId, scope);
    // It may be another tab than the one the call came in for, or one that has
    // only just registered.
    const held = target && !ctx?.person && agentControl?.refusal(target.surfaceId, 'browser.navigate');
    if (held) throw held;
    if (target) {
      try {
        const wc = webContents.fromId(target.webContentsId);
        if (wc && !wc.isDestroyed()) {
          await navigateAwaitingCommit(wc, navUrl);
          return { ok: true, url: navUrl };
        }
      } catch (err) {
        // A load the user stopped fails here too: not to be started again.
        stopIfHeld();
        // A page that would not load is the answer, not a reason to try the
        // other transport to the same guest — see NavigationFailedError.
        if (err instanceof NavigationFailedError) throw err;
        console.warn('[browser.navigate] CDP fallback to renderer:', err);
      }
    }

    // Fallback to the renderer bridge, which resolves a surface with no
    // workspace check of its own — it picks the caller-supplied id, or its own
    // default when there is none. Neither choice is safe to hand a scoped
    // caller unless this side has already proven ownership (#695).
    if (scope) {
      // No target means the scoped lookup refused one, or there is none to
      // own. Routing that to the bridge would reinstate exactly the
      // workspace-blind selection this change removes, so refuse instead.
      if (!target) throw noTargetError('browser.navigate', surfaceId, scope);
      // A target did resolve and CDP merely failed on it. Ownership is already
      // established, so the bridge is fine — but pin it to that exact surface.
      // Leaving the id absent would let the bridge choose its own default,
      // which is the workspace-blind pick all over again.
      return sendToRenderer(getWindow, 'browser.navigate', {
        url: params['url'],
        surfaceId: target.surfaceId,
        ...botTabsOf(ctx),
      });
    }
    return sendToRenderer(getWindow, 'browser.navigate', {
      url: params['url'],
      ...(surfaceId && { surfaceId, ...botTabsOf(ctx) }),
    });
  },
  // External backend + no builtin surface: navigate behaves exactly like open
  // (fire-and-forget delegate) instead of failing on a surface that was never
  // going to exist. A live builtin surface (manual pane) still wins above.
  (params) => delegateExternal(requireNavigateUrl(params), 'browser.navigate'),
  // Chrome backend + no builtin surface: pinned-tab navigation rides the
  // engine's Playwright path and never lands here; a bare navigate opens a
  // tracked tab like browser.open does.
  async (params, scope, chrome, ctx) => {
    // A pinned surfaceId reaching this fallback means the caller wanted to
    // navigate an EXISTING chrome tab through the RPC lane — opening a new
    // tab here would report success while the agent keeps reading the old
    // page (dogfood P1). Refuse loudly; the tool's Playwright lane is the
    // supported path for pinned chrome navigation.
    if (typeof params['surfaceId'] === 'string' && params['surfaceId'].length > 0) {
      throw new Error(
        'browser.navigate: cannot navigate an existing chrome tab over the RPC lane — ' +
          'page resolution failed upstream; retry (the tool navigates chrome tabs via CDP).',
      );
    }
    const navUrl = requireNavigateUrl(params);
    await validateUrl(navUrl, 'browser.navigate', navigationPolicy());
    // Owner = the caller-verified scope, never a body-supplied workspaceId
    // (#810 scope-coverage guard).
    const { client } = await chrome();
    const opened = await keepForCaller(await client.openTab(navUrl, scope), client, ctx, 'browser.navigate');
    return { ok: true, backend: 'chrome', surfaceId: opened.surfaceId, url: opened.url };
  });

  /**
   * browser.goBack
   * Navigate the active browser Surface back by one history entry.
   * params: { surfaceId?: string }
   */
  registerLeased('browser.goBack', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.goBack', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.goBack: WebContents unavailable');

    const navigationHistory = (wc as Electron.WebContents & {
      navigationHistory?: {
        canGoBack?: () => boolean;
        goBack?: () => void;
      };
      canGoBack?: () => boolean;
      goBack?: () => void;
    }).navigationHistory;

    const canGoBack = navigationHistory?.canGoBack?.() ?? wc.canGoBack?.() ?? false;
    if (!canGoBack) {
      return { ok: false, reason: 'no history entry' };
    }

    if (navigationHistory?.goBack) {
      navigationHistory.goBack();
    } else {
      wc.goBack();
    }

    return { ok: true };
  });

  // ── Session handlers ────────────────────────────────────────────────────

  /**
   * browser.session.start
   * Start a browser session with an optional profile.
   * params: { profile?: string }
   */
  router.register('browser.session.start', async (params, ctx) => {
    // Every browser method requires a verified caller, including the ones that
    // act on no surface: the scope is the same gate, its value unused here.
    scopeFor('browser.session.start', params, ctx);
    // Only the builtin backend runs an RPC-started Electron session (the
    // partition dance below). chrome/external never touch that partition, so
    // running it there and returning a port MISLED the agent into "a session
    // started" when nothing had (dogfood: a live-bound workspace got a
    // successful builtin session it could not use). Answer honestly instead —
    // no profileManager / portAllocator / renderer mutation — describing how
    // the real backend actually attaches.
    const kind = backend();
    if (kind !== 'builtin') {
      if (kind === 'external') {
        return {
          backend: kind,
          started: false,
          reason: 'URLs are handed to the OS browser; there is no session to start.',
        };
      }
      // chrome backend. session.start is GLOBAL — it has neither a workspace
      // nor an honored profile arg, so it CANNOT know whether the caller is
      // bound to dedicated Chrome or Live Chrome. A reason that assumed one
      // binding would be false for the other (and could contradict a
      // workspace-scoped session.status). So the reason addresses BOTH
      // audiences and states the fact it does know: whether the live
      // remote-debugging endpoint is reachable (a bounded TCP connect behind
      // isLiveChromeReachable; a stale DevToolsActivePort left by a dead Chrome
      // does NOT count). NEVER launch the dedicated Chrome here: global start
      // would spawn the DEFAULT profile, not the caller's bound one.
      const remoteDebugging = await isLiveChromeReachable();
      return {
        backend: kind,
        started: false,
        remoteDebugging,
        reason:
          'This backend starts no RPC session (any profile argument is ignored). ' +
          'If this workspace is bound to Live Chrome: remote debugging is ' +
          (remoteDebugging
            ? // "Reachable" is only "something is listening": the probe is a bare
              // TCP connect, deliberately, so a status call never raises Chrome's
              // consent prompt. Promising the attach overstated that — the first
              // drive still has to get past the prompt, and saying so is what
              // sends the user to click it instead of waiting on a hang.
              'reachable, so the first browser tool call will try to attach. Chrome asks permission ' +
              'for every connection to it, so watch for its prompt and click Allow. '
            : 'not reachable — enable it once at chrome://inspect/#remote-debugging (Chrome 144+), then drive the browser. ') +
          'Otherwise the dedicated Chrome launches on demand on the first browser tool call.',
      };
    }
    const profileName = typeof params['profile'] === 'string'
      ? validateBrowserProfileName(params['profile'])
      : 'default';
    if (!isSelectableBrowserProfile(profileName)) {
      throw new Error(
        `browser.session.start: profile "${profileName}" is not available for RPC browser sessions`,
      );
    }
    const profile = profileManager.getProfile(profileName);
    if (!profile) {
      throw new Error(`browser.session.start: profile "${profileName}" does not exist`);
    }
    profileManager.setActiveProfile(profileName);
    await sendToRenderer(getWindow, 'browser.session.applyProfile', {
      partition: profile.partition,
    });
    const port = await portAllocator.allocate();
    return {
      profile: profile.name,
      partition: profile.partition,
      persistent: profile.persistent,
      port,
    };
  });

  /**
   * browser.session.stop
   * Stop the active browser session and release resources.
   */
  router.register('browser.session.stop', async (params, ctx) => {
    scopeFor('browser.session.stop', params, ctx);
    // Symmetric with session.start: only the builtin backend has an RPC session
    // to stop. On chrome/external the mutations below (active-profile reset +
    // renderer applyProfile) would "tear down" a session that never existed —
    // the very partition the start-side gate refuses to touch — so gate them
    // out and answer honestly. builtin path stays byte-identical.
    const kind = backend();
    if (kind !== 'builtin') {
      return { backend: kind, stopped: false, reason: 'This backend has no RPC session to stop.' };
    }
    const port = portAllocator.getPort();
    if (port !== null) {
      portAllocator.release(port);
    }
    profileManager.setActiveProfile('default');
    await sendToRenderer(getWindow, 'browser.session.applyProfile', {
      partition: getActivePartition(),
    });
    return { stopped: true };
  });

  /**
   * browser.session.status
   * Return the active profile and CDP port information.
   */
  router.register('browser.session.status', async (params, ctx) => {
    const kind = backend();
    // Chrome backend: the Electron-session fields below describe a session the
    // chrome backend does not use, so reporting them alone made the status
    // useless for diagnosis (dogfood P2: "partition persist:wmux-default,
    // port null" while a real Chrome was up on its CDP port). Report the
    // chrome facts instead — via a pure read that never launches Chrome.
    if (kind === 'chrome' && chromeRegistry) {
      // Scoped only here: this branch reports one workspace's Chrome. The
      // builtin answer below is the app-wide session, the same for everyone.
      const ws = scopeFor('browser.session.status', params, ctx);
      // The profile only: a status probe must never create a launcher.
      const { profile } = await resolveChromeProfile('browser.session.status', ctx, ws || undefined);
      const status = await chromeRegistry.statusForProfile(profile);
      return {
        backend: kind,
        profile: status.profile,
        partition: null,
        persistent: null,
        // The port is an attach primitive that would skip every check the lane
        // applies, so it follows browser.cdp.info's disclosure rule, and a
        // protected pane never sees it.
        port: protectedDecisionOf(ctx) || !canDiscloseBrowserAttachInfo(ctx) ? null : status.cdpPort,
        running: status.running,
        // How main reaches the running Chrome: 'pipe', 'port', or 'port (weaker)'
        // for a protected profile on the port. Absent while none runs.
        ...(status.transport !== undefined && { transport: status.transport }),
        // Only the live profile sets liveAttach (running there = remote-debugging
        // reachable), so the agent reads running:false as "enable it at
        // chrome://inspect", not "call session.start". Additive: absent elsewhere.
        ...(status.liveAttach !== undefined && { liveAttach: status.liveAttach }),
      };
    }
    const active = profileManager.getActiveProfile();
    const port = portAllocator.getPort();
    return {
      backend: kind,
      profile: active.name,
      partition: active.partition,
      persistent: active.persistent,
      port,
    };
  });

  /**
   * browser.navigationPolicy.get
   * The navigation policy's switch as main decides it (the Settings toggle or
   * main's environment variable). The MCP server runs the same policy as a
   * preflight in the agent's process, which can see neither, so it asks here
   * on every navigation — one answer for one URL (#1359), and a toggle reaches
   * the next navigation on both sides. Nothing to scope: it is app-wide.
   */
  router.register('browser.navigationPolicy.get', async () => ({
    allowPrivateNetwork: navigationPolicy().allowPrivateNetwork,
  }));

  /**
   * browser.session.list
   * Return all available profiles.
   */
  router.register('browser.session.list', async () => {
    // The names of the configured profiles, the same for every caller: a probe
    // with nothing to scope.
    const profiles = profileManager.listProfiles().map((p) => ({
      name: p.name,
      partition: p.partition,
      persistent: p.persistent,
    }));
    return { profiles };
  });

  // ── Human-like typing handler ─────────────────────────────────────────

  /**
   * browser.type.humanlike
   * Generate a human-like typing schedule for the given text.
   * The schedule (array of per-keystroke delays) is returned so that the
   * caller (e.g. Playwright MCP) can execute the actual key presses.
   * params: { text: string, selector?: string }
   */
  router.register('browser.type.humanlike', async (params, ctx) => {
    scopeFor('browser.type.humanlike', params, ctx);
    if (typeof params['text'] !== 'string' || params['text'].length === 0) {
      throw new Error('browser.type.humanlike: missing required param "text"');
    }
    const text: string = params['text'];
    const selector = typeof params['selector'] === 'string' ? params['selector'] : undefined;

    // The gaps alone describe a typist who presses and releases every key in
    // the same millisecond. `holds` is how long each key stays down, so a
    // caller driving the keyboard from this schedule produces a real dwell
    // time rather than a biometric giveaway. Both are drawn against one
    // budget — a caller reserving `totalDuration` has to be told the time the
    // holds spend too, or it plans for a schedule shorter than the one it got.
    const { delays, holds } = humanBehavior.generateKeystrokeSchedule(text);
    const config = humanBehavior.getConfig();

    return {
      text,
      ...(selector && { selector }),
      delays,
      holds,
      totalDuration:
        delays.reduce((sum, d) => sum + d, 0) + holds.reduce((sum, h) => sum + h, 0),
      config: {
        typingDelay: config.typingDelay,
      },
    };
  });

  /**
   * browser.cdp.info
   * Returns the CDP port and minimal target metadata required for Playwright attachment.
   * params: { workspaceId?: string }
   *
   * When a caller passes its resolved `workspaceId`, `targets` is filtered to
   * that workspace server-side and `targetsScoped: true` is set (#580, Option
   * 1). `cdpPort` and `shellUrl` are more powerful: together they expose the raw
   * browser attach path, so #810 returns them only to the renderer operator,
   * server-pinned callers, and source-qualified first-party wire clients.
   * Approved third-party and legacy callers still receive target metadata, but
   * not the primitive that bypasses the tool-layer capability and lease checks.
   *
   * A dedicated Chrome on a debugging pipe has no port: a caller that may
   * attach and asks with `relay: true` (the engine, only when it is about to
   * connect) gets `relay`, the relay's endpoint and a one-time token for it,
   * minted for this caller on every such call.
   */
  router.register('browser.cdp.info', async (params, ctx) => {
    // Refuse before disclosing anything, including whether CDP is enabled.
    const callerWorkspaceId = scopeFor('browser.cdp.info', params, ctx);
    // Only ever compared against what main already recorded; never echoed.
    const callerOpenerKey = openerKeyOf(params);

    // Phase 2 'chrome' backend: report the dedicated Chrome's CDP endpoint.
    // Deliberately BEFORE the Electron-CDP gate below — chrome mode works even
    // when Electron's own remote debugging is disabled. No shellUrl: there is
    // no app shell in that instance, and the engine's localhost heuristics
    // must not hide the user's dev-server tabs.
    if (backend() === 'chrome') {
      const chrome = await resolveChromeClient('browser.cdp.info', ctx, callerWorkspaceId || undefined);
      const launcher = chrome.client;
      const ep = await launcher.endpoint();
      // Both client kinds seed only wmux-opened tabs (live additionally
      // reaches pre-existing tabs via browser_tabs + engine-side direct
      // match; a random user tab still never becomes the default pin).
      const chromeTargets = await launcher.cdpInfoTargets(callerWorkspaceId || undefined);
      const disclose = canDiscloseBrowserAttachInfo(ctx);
      const decision = protectedDecisionOf(ctx);
      // Every field from the authenticated caller and main's own resolution,
      // never from params.
      const identity: CallerIdentity = {
        ...(callerWorkspaceId && { workspaceId: callerWorkspaceId }),
        profile: chrome.profile,
        ...(decision && { protectedEpoch: decision.epoch }),
        // The operator lane: with grants (C3b), every target, as on the port.
        ...(ctx?.operator === true && { everyTarget: true }),
        ...(chrome.callerPtyId && { ptyId: chrome.callerPtyId }),
        lane: relayLaneOf(ctx),
      };
      const wantsRelay = disclose && ep.piped && params.relay === true && !!launcher.relayGrant;
      // What the caller was resolved on must still be there before a token
      // is minted for it: a sweep that ran before this call began never sees it.
      const refusal = wantsRelay ? relayAdmissionRefusal(identity) : null;
      if (refusal !== null) throw new Error(`browser.cdp.info: no relay token: ${refusal}; ask again`);
      const relay = wantsRelay && launcher.relayGrant ? await launcher.relayGrant(identity) : undefined;
      // What the caller was resolved on went away while the token was made
      // (the policy moved, its workspace or pane closed, a hold landed): the
      // sweep for it (relayClientTriggers) ran before this token existed, so
      // the token goes now.
      if (relay) withdrawIfBasisChanged('browser.cdp.info', ctx, identity);
      // A protected pane's caller never gets the port or its WebSocket, on
      // either transport: on the pipe it reaches Chrome through the relay (held
      // to the profile's rules); on the port there is no such route for it.
      const attach = disclose && !decision;
      return {
        ...(attach && ep.cdpPort !== undefined && { cdpPort: ep.cdpPort }),
        ...(attach && ep.wsEndpoint && { wsEndpoint: ep.wsEndpoint }),
        ...(relay && { relay }),
        // Reached through the relay: an engine checking a live connection asks
        // again with relay: true only when this is set.
        ...(disclose && ep.piped && { piped: true }),
        ...(callerWorkspaceId && { targetsScoped: true }),
        workspaceBackend: 'chrome' as const,
        // The profile this caller resolved to (its pane's own, its workspace's,
        // or 'default'). The engine keys its CDP connection on it, so a pane
        // that changes profile reconnects to that profile's Chrome.
        profile: chrome.profile,
        // Protected panes: the policy epoch this connection is good for. The
        // engine drops its connection (and every cached Page) when it moves,
        // which is how a rebind or a protection change reaches the MCP lane.
        ...(decision && { protected: true, policyEpoch: decision.epoch }),
        // Live only: the write-scope policy in force, so the MCP lane can apply
        // the SAME gate on the writes it drives over CDP without main seeing
        // them. Disclosed unconditionally, unlike wsEndpoint/cdpPort — it is a
        // policy fact, not an attach primitive, and a caller that cannot read it
        // would silently skip the gate.
        ...(launcher.writeScope && { liveWriteScope: liveWriteScopeSetting() }),
        // The two ids differ for dedicated instances: the engine matches the
        // registry on surfaceId and then dials CDP with targetId, so shipping
        // the CURRENT targetId here is what keeps a stable handle drivable
        // after Chrome swaps the target (PlaywrightEngine needs no change).
        targets: chromeTargets.map((t) => ({
          surfaceId: t.surfaceId,
          targetId: t.targetId,
          ...(t.workspaceId && { workspaceId: t.workspaceId }),
          // Whether the ASKING caller opened it, so a call that names no
          // surfaceId resolves to its own tab instead of the workspace's
          // newest. A verdict, never anyone's key.
          ...withOpener(t.surfaceId, openerCaller(callerOpenerKey, chrome)),
          // Live only: whether this workspace may write to the tab. The rows a
          // live client seeds here are its own and its lent ones, so a target
          // MISSING from this list is exactly the case the MCP lane refuses.
          ...(t.owner !== undefined && { owner: t.owner }),
        })),
      };
    }

    // The user's off switch, not a missing port: with no port up yet, targets
    // are still real and callers work over the RPC lane.
    if (webviewCdpManager.isCdpDisabled?.()) {
      throw new Error(
        'CDP remote debugging is unavailable: ' + (webviewCdpManager.getCdpFailureReason?.() ?? 'disabled') + '. ' +
          'Enable it via ~/.wmux/config.json (browser.cdp.enabled = true) and restart wmux, ' +
          'or unset the WMUX_DISABLE_CDP environment variable.',
      );
    }
    const cdpPort = webviewCdpManager.getCdpPort();
    // Main runs a browser worker's every action itself: no connection to attach with.
    const discloseAttachInfo = !ctx?.browserWorker && canDiscloseBrowserAttachInfo(ctx);

    const grant = ctx?.browserWorker;
    const listRelevantTargets = () => {
      const targets = webviewCdpManager.listTargets()
        // A bot's tab is offered to that bot's worker only.
        .filter((t) => t.botId === grant?.botId);
      // Server-side workspace scoping. An untagged target (older registration
      // path) is dropped from a scoped response rather than leaked, since it
      // cannot be proven to belong to the caller.
      return callerWorkspaceId
        ? targets.filter((t) => t.workspaceId === callerWorkspaceId)
        : targets;
    };
    let scopedTargets = listRelevantTargets();

    // If the caller has no relevant builtin target yet, wait briefly for an
    // in-flight registration. A foreign workspace target must not suppress
    // this grace period. Only 'external' skips the wait — it is the one backend
    // that never registers a builtin target, so waiting could add latency to a
    // guaranteed miss. Any other value waits, which costs at most the grace
    // period; skipping costs a duplicate surface.
    if (backend() !== 'external' && scopedTargets.length === 0) {
      await new Promise((r) => setTimeout(r, 1500));
      scopedTargets = listRelevantTargets();
    }

    // Read after the wait, not before: the Settings UI can flip the backend
    // over IPC while the grace period is pending, and a stale 'builtin' here
    // would send the caller into target-miss retries when the honest answer is
    // the external-backend contract error. The wait decision is the entry
    // value's to make; the reported value is the current one.
    const workspaceBackend = backend();

    // Expose the actual runtime URL of the main-window webContents (the app
    // shell) so the Playwright engine can recognize the shell by exact-match
    // instead of guessing from build-path shape. dev → http://localhost:..,
    // packaged → file:///.../.vite/renderer/main_window/index.html. The guest
    // <webview> is a separate webContents and never appears here. Suppress an
    // empty URL (window still mid-load) so the engine keeps any prior value.
    let shellUrl: string | undefined;
    if (discloseAttachInfo) {
      try {
        const url = getWindow()?.webContents.getURL();
        if (url && url.length > 0) shellUrl = url;
      } catch { /* window destroyed — omit shellUrl */ }
    }

    return {
      ...(discloseAttachInfo && cdpPort > 0 && { cdpPort }),
      ...(discloseAttachInfo && shellUrl && { shellUrl }),
      // Lets a scoped caller tell "I own no live targets" (empty + scoped) from
      // "legacy main that can't scope" (empty + unscoped). The engine gates its
      // leniency fallback on this.
      ...(callerWorkspaceId && { targetsScoped: true }),
      // #517 backend fork: with zero targets + 'external' the engine returns
      // the shared contract error instead of the generic target-miss (which
      // would send agents into pointless retry loops).
      workspaceBackend,
      targets: scopedTargets.map((t) => ({
        surfaceId: t.surfaceId,
        targetId: t.targetId,
        // Owning workspace (#554) — lets the read path scope page selection to
        // the calling session's workspace instead of the first surface globally.
        ...(t.workspaceId && { workspaceId: t.workspaceId }),
        // Whether the ASKING caller opened it — lets it scope further, to its
        // own surface instead of the workspace's newest. A verdict, never a key.
        ...withOpener(t.surfaceId, callerOpenerKey),
      })),
    };
  });

  /** browser.cdp.grant's mint per pane, one after another (the tail of each pane's chain). */
  const paneGrants = new Map<string, Promise<unknown>>();
  const onePaneAtATime = <T>(ptyId: string, run: () => Promise<T>): Promise<T> => {
    const before = paneGrants.get(ptyId) ?? Promise.resolve();
    const next = before.then(run, run);
    const tail = next.catch(() => undefined);
    paneGrants.set(ptyId, tail);
    void tail.then(() => { if (paneGrants.get(ptyId) === tail) paneGrants.delete(ptyId); });
    return next;
  };

  /**
   * The workspace of every surface the user holds (Stop or Take over), with
   * undefined for one main cannot place.
   */
  const heldSurfaceWorkspaces = (): Array<string | undefined> => (agentControl?.list() ?? [])
    .filter((state) => state.mode !== 'agent')
    .map((state) => webviewCdpManager.getTarget(state.surfaceId)?.workspaceId ?? chromeRegistry?.ownerOfSurface(state.surfaceId)?.workspaceId);

  /**
   * browser.cdp.grant
   * A one-time relay token for a script running in a wmux pane: it connects
   * to the Chrome of the calling pane (its own profile, else its workspace's)
   * on the debugging pipe, and sees only the targets it opens. Everything that
   * decides the grant comes from main: the caller's pane claim, main's walk
   * from the connection's peer process to that pane, the pane's profile, and
   * the profile's protection. Params narrow nothing and choose nothing.
   * params: {} (a `workspaceId` other than the pane's, or any `profile`, is refused)
   */
  router.register('browser.cdp.grant', async (params, ctx) => {
    const method = 'browser.cdp.grant';
    const refusal = paneScriptGrantRefusal(ctx);
    if (refusal !== null) throw new Error(`${method}: ${refusal}`);
    const claim = (ctx as RpcContext).workspaceClaim as { kind: 'bound'; workspaceId: string; ptyId: string };
    const { workspaceId, ptyId } = claim;
    // A workspaceId in params only narrows, as on every browser call: one that
    // is not the claim's is refused there.
    if (scopeFor(method, params, ctx) !== workspaceId) {
      throw new Error(`${method}: the grant is for the calling pane's own workspace; it takes no other`);
    }
    if (params['profile'] !== undefined) {
      throw new Error(`${method}: the Chrome profile is the calling pane's; it takes no profile`);
    }
    // Windows reads no peer process for a pipe connection, so a claim there
    // is taken as sent: nothing could check that this process is the pane's.
    if (process.platform === 'win32') throw new Error(`${method}: not available on Windows yet: wmux can't verify which process asked`);
    const peer = await paneOfPeer(ctx as RpcContext);
    if (!peer) throw new Error(`${method}: wmux could not trace this process to a wmux pane; run it from a wmux pane terminal`);
    if (peer.ptyId !== ptyId || peer.workspaceId !== workspaceId) {
      throw new Error(`${method}: this process does not run in the pane its claim names`);
    }
    if (backend() !== 'chrome') throw new Error(`${method}: the browser backend is not Chrome`);
    const held = heldSurfaceWorkspaces();
    if (held.some((w) => w === undefined || w === workspaceId)) {
      throw new Error(`${method}: a browser tab in this workspace is paused or taken over; hand it back first`);
    }
    const chrome = await resolveChromeClient(method, ctx, workspaceId);
    const launcher = chrome.client;
    const ep = await launcher.endpoint();
    if (!ep.piped || !launcher.relayGrant) {
      throw new Error(`${method}: the pane's Chrome is not on the debugging pipe`);
    }
    const decision = protectedDecisionOf(ctx);
    // On a protected pane a connection runs page scripts, so it needs the
    // standing consent browser.evaluate needs there (dangerousActionConsent).
    if (decision) {
      const pane = protectedPanes.get(ctx as RpcContext);
      const standing = pane ? browserPolicy?.store.grantsFor?.(pane.paneId, workspaceId, decision.profileId) : null;
      if (!standing || !grantCovers(standing.grants, { action: 'evaluate', hosts: [] })) {
        throw new Error(policyDeniedMessage(method, "on a protected pane this needs the user's consent for page scripts first: when wmux asks to run a script on this pane, choose Always on this pane"));
      }
    }
    const identity: CallerIdentity = {
      workspaceId,
      profile: chrome.profile,
      ...(decision && { protectedEpoch: decision.epoch }),
      ptyId,
      lane: 'pane-script',
    };
    if (launcher.narrowedFor?.(identity) !== true) {
      throw new Error(`${method}: the pane's Chrome does not keep each client to its own tabs; this is opt-in for now: start wmux with WMUX_CDP_TARGET_GRANT=1`);
    }
    const admission = relayAdmissionRefusal(identity);
    if (admission !== null) throw new Error(`${method}: no relay token: ${admission}; ask again`);
    // One grant at a time per pane, so the newest token is always the one left.
    const relayGrant = launcher.relayGrant.bind(launcher);
    const grant = await onePaneAtATime(ptyId, async () => {
      const minted = await relayGrant(identity);
      withdrawIfBasisChanged(method, ctx, identity);
      // One unspent token per pane: an earlier one this pane has not used goes.
      revokeRelayTokens((id) => id !== identity && id.lane === 'pane-script' && id.ptyId === ptyId);
      return minted;
    });
    const transport = grant.endpoint.startsWith('ws+unix:') ? 'unix socket' : 'loopback tcp';
    console.log(`[browser.cdp.grant] pane ${ptyId} profile ${chrome.profile} protected ${decision ? 'yes' : 'no'} transport ${transport}`);
    return {
      endpoint: grant.endpoint,
      headers: grant.headers,
      proofKey: grant.proofKey,
      ...(grant.bootstrapTargetId !== undefined && { bootstrapTargetId: grant.bootstrapTargetId }),
      profile: chrome.profile,
      ...(decision && { protected: true }),
    };
  });

  /**
   * browser.screenshot
   * Capture a screenshot of the webview, or of one element cropped to its box.
   * params: { surfaceId?: string, fullPage?: boolean, selector?: string }
   */
  registerLeased('browser.screenshot', async (params, scope, ctx) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const fullPage = params['fullPage'] === true;
    const selector = params['selector'];
    if (selector !== undefined && (typeof selector !== 'string' || selector.length === 0 || selector.length > 2048)) {
      throw new Error('browser.screenshot: "selector" must be a non-empty CSS selector');
    }
    if (selector !== undefined && fullPage) {
      throw new Error('browser.screenshot: "selector" and "fullPage" cannot be combined');
    }
    // Re-encode knobs (browser_screenshot's downscale ladder). Pixels for this
    // lane exist only here, so the shrink has to happen in the main process;
    // the caller gets mimeType back and treats a missing/png answer as "this
    // daemon has no knob" rather than as a failure.
    const wantsJpeg = params['format'] === 'jpeg';
    const quality = clampScreenshotQuality(params['quality']);
    const scale = clampScreenshotScale(params['scale']);

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.screenshot', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.screenshot: WebContents unavailable');
    // Hiding what was typed would miss some of it (a page's own animations, parts it keeps closed).
    // The person themself sees it on their phone.
    if (!ctx?.person && readsMasked(wc)) throw new Error(NO_PICTURE);

    if (typeof selector === 'string') {
      return captureElement(wc, selector, { jpeg: wantsJpeg, quality, scale });
    }

    // CDP first — it is the only path that supports captureBeyondViewport.
    // But its compositor-path capture is unreliable for <webview> guests
    // (#529): the command can wait forever on a frame that never comes, and
    // WHICH visibility state hangs varies by machine/GPU session (measured
    // both "hidden hangs" and "visible hangs" on the same box). So the call
    // is bounded, with Electron's capturePage() — a different, synchronous
    // readback path — as the fallback.
    const cdpCapture = wc.debugger
      .sendCommand('Page.captureScreenshot', {
        format: 'png',
        ...(fullPage && { captureBeyondViewport: true }),
      })
      // The abandoned promise may settle (or reject on detach) long after the
      // timeout below — never let it surface as an unhandled rejection.
      .catch(() => null);
    const timeoutMarker = Symbol('cdp-screenshot-timeout');
    const raced = await Promise.race([
      cdpCapture,
      new Promise<typeof timeoutMarker>((resolve) => {
        const t = setTimeout(() => resolve(timeoutMarker), CDP_SCREENSHOT_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
    if (raced !== timeoutMarker && raced && typeof (raced as { data?: unknown }).data === 'string') {
      const png = (raced as { data: string }).data;
      return wantsJpeg
        ? reencodeCapture(Buffer.from(png, 'base64'), quality, scale)
        : { data: png };
    }

    // Fallback: viewport-only, so a fullPage request degrades to the viewport
    // — still strictly better than hanging for the caller. capturePage rides
    // the same surface-copy machinery and hangs for the same guests (measured
    // live), so it gets its own bound.
    const fallback = await Promise.race([
      wc.capturePage().catch(() => null),
      new Promise<typeof timeoutMarker>((resolve) => {
        const t = setTimeout(() => resolve(timeoutMarker), CAPTURE_PAGE_TIMEOUT_MS);
        t.unref?.();
      }),
    ]);
    if (fallback !== timeoutMarker && fallback && !fallback.isEmpty()) {
      return wantsJpeg
        ? reencodeNativeImage(fallback, quality, scale)
        : { data: fallback.toPNG().toString('base64') };
    }
    // No capture path can produce pixels for this guest right now. Typical
    // cause: the pane's workspace is hidden and the compositor has stopped
    // producing frames for the guest (#529 — no CDP-side lever unblocks this;
    // reveal tricks, bringToFront and lifecycle overrides were all measured
    // ineffective). Fail fast with the workarounds instead of hanging.
    throw new Error(
      'browser.screenshot: the guest is not producing frames (its pane is likely in a hidden workspace — #529). ' +
      'Bring the workspace to front (workspace.focus / pane_focus) and retry, or use browser_snapshot / browser_extract_text for content without pixels.',
    );
  });

  /**
   * browser.evaluate
   * Execute JavaScript in the webview and return the result.
   * params: { expression: string, surfaceId?: string, timeoutMs?: number }
   * `timeoutMs` ends a script that runs longer, and it is not run a second time.
   */
  registerLeased('browser.evaluate', async (params, scope, ctx) => {
    const expression = typeof params['expression'] === 'string' ? params['expression'] : '';
    if (!expression) throw new Error('browser.evaluate: missing "expression"');
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.evaluate', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.evaluate: WebContents unavailable');

    if (params['input'] === true) inputInTime('browser.evaluate', ctx);

    // A frame is read in its own isolated world, never in the top document:
    // no executeJavaScript fallback here, which would run in the wrong one.
    // An unreachable frame (another process) is an answer, not an error.
    const frame = frameParam(params);
    if (frame) return evaluateInFrame(cdpSendOf(wc), readWorldsOf(wc), frame.frameId, expression, frame.loaderId);

    const timeoutMs = params['timeoutMs'];
    const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? Math.min(timeoutMs, 60_000) : undefined;

    if (readsMasked(wc)) {
      const send = cdpSendOf(wc);
      const top = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
      const read = await evaluateInFrame(send, maskedWorldsOf(wc, send), top, expression, undefined, timeout);
      // Never the page's own world instead: that one shows everything.
      if ('unreachable' in read) throw new Error(`browser.evaluate: BROWSER_PAGE_BUSY: the page could not be read (${read.unreachable}). Take a new snapshot, then try again.`);
      return read;
    }

    // Use CDP Runtime.evaluate for reliable execution (executeJavaScript can fail silently)
    try {
      const cdpResult = await wc.debugger.sendCommand('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        ...(timeout !== undefined && { timeout }),
      }) as { result: { value?: unknown; description?: string; type: string }; exceptionDetails?: { text: string; exception?: { description?: string } } };

      if (cdpResult.exceptionDetails) {
        const errMsg = cdpResult.exceptionDetails.exception?.description
          || cdpResult.exceptionDetails.text
          || 'Unknown script error';
        throw new Error(errMsg);
      }

      return { value: cdpResult.result?.value ?? null };
    } catch (err) {
      if (timeout !== undefined) throw new Error(`evaluate failed: ${err instanceof Error ? err.message : String(err)}`);
      // Fallback to executeJavaScript
      stopIfHeld();
      try {
        const result = await wc.executeJavaScript(expression);
        return { value: result };
      } catch (fallbackErr) {
        throw new Error(`evaluate failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`);
      }
    }
  });

  /**
   * browser.frames.tree
   * The guest's in-process child frames, to depth 5, in tree order: frameId,
   * loaderId (the document a later call must still find), parent, depth and
   * origin. The name attribute is the page's own text.
   * params: { surfaceId?: string }
   */
  registerLeased('browser.frames.tree', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.frames.tree', surfaceId, scope);
    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.frames.tree: WebContents unavailable');
    return { frames: await listChildFrames(cdpSendOf(wc)) };
  });

  /**
   * browser.frames.read
   * List in-process frames' documents for the RPC lane's snapshot, all in one
   * call: each frame is read in its own isolated world with the DOM listing's
   * frame mode, which main builds (no caller code runs). An element `prior`
   * names keeps its number; new ones are numbered on from `seed`, frame after
   * frame. Each answer is the listing, or unreachable, gone (navigated or
   * removed) or failed, with no error text, or unread when the byte `budget`
   * or main's deadline was spent first. At most 20 frames per call.
   * params: { frames: [{ frameId, loaderId, prior? }], seed, filter?, budget?, surfaceId? }
   */
  registerLeased('browser.frames.read', async (params, scope, ctx) => {
    const req = framesReadParams(params);
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.frames.read', surfaceId, scope);
    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.frames.read: WebContents unavailable');
    return readFrameListings(wc, req, ctx?.signal);
  });

  /**
   * browser.console.get
   * Drain captured console messages for the webview (the RPC lane of the MCP
   * browser_console tool, #106). Capture is enabled when the guest
   * registers (#1081); ensure() here only covers a guest that registered before
   * the hook existed, or one whose debugger was stolen and dropped.
   * Also returns the collection window (since / missedBefore) so an empty
   * result can say which kind of empty it is.
   * params: { surfaceId?: string, clear?: boolean }
   */
  registerLeased('browser.console.get', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const clear = params['clear'] === true;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.console.get', surfaceId, scope);

    const state = await captureManager.ensure(target.webContentsId);
    if (!state) throw new Error('browser.console.get: capture unavailable (webContents gone)');

    const entries = captureManager.getConsole(target.webContentsId);
    // Read the window BEFORE the clear: it describes the entries being
    // returned, not the empty buffer the clear leaves behind.
    const window = captureManager.getConsoleWindow(target.webContentsId);
    if (clear) captureManager.clearConsole(target.webContentsId);
    return { entries, ...window };
  });

  /**
   * browser.lifecycle.get
   * Destructively drain browser lifecycle events (navigated/loaded/closed) for
   * inline injection into MCP tool results. Target-tolerant: a gone target is
   * answered from the pending-closure records of the scope's last-known guest
   * instead of erroring — a closed tab is exactly the case this must report.
   * params: { surfaceId?: string }
   */
  registerLeased('browser.lifecycle.get', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const scopeKey = `${scope ?? ''}|${surfaceId ?? ''}`;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) {
      const lastId = lastLifecycleTarget.get(scopeKey);
      if (lastId === undefined) return { entries: [] };
      lastLifecycleTarget.delete(scopeKey);
      return { entries: captureManager.drainLifecycle(lastId) };
    }

    lastLifecycleTarget.delete(scopeKey);
    lastLifecycleTarget.set(scopeKey, target.webContentsId);
    while (lastLifecycleTarget.size > MAX_LIFECYCLE_TARGETS) {
      const oldest = lastLifecycleTarget.keys().next().value;
      if (oldest === undefined) break;
      lastLifecycleTarget.delete(oldest);
    }
    const state = await captureManager.ensure(target.webContentsId);
    if (!state) return { entries: [] };
    return { entries: captureManager.drainLifecycle(target.webContentsId) };
  },
  undefined,
  // Chrome backend: no webContents-side capture exists; the snapshot URL
  // guard covers baseline invalidation, so an empty drain is honest.
  async () => ({ entries: [] }));

  /**
   * browser.network.get
   * Drain captured network request summaries for the webview (#106). Bodies are
   * fetched separately via browser.responseBody.get to keep this payload small.
   * params: { surfaceId?: string, clear?: boolean }
   */
  registerLeased('browser.network.get', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const clear = params['clear'] === true;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.network.get', surfaceId, scope);

    const state = await captureManager.ensure(target.webContentsId);
    if (!state) throw new Error('browser.network.get: capture unavailable (webContents gone)');

    const entries = captureManager.getNetwork(target.webContentsId);
    const window = captureManager.getNetworkWindow(target.webContentsId);
    if (clear) captureManager.clearNetwork(target.webContentsId);
    return { entries, ...window };
  });

  /**
   * browser.responseBody.get
   * Return the last captured response body whose URL matches the glob (#106).
   * params: { surfaceId?: string, urlPattern: string }
   */
  registerLeased('browser.responseBody.get', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const urlPattern = typeof params['urlPattern'] === 'string' ? params['urlPattern'] : '';
    if (!urlPattern) throw new Error('browser.responseBody.get: missing "urlPattern"');

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.responseBody.get', surfaceId, scope);

    const state = await captureManager.ensure(target.webContentsId);
    if (!state) throw new Error('browser.responseBody.get: capture unavailable (webContents gone)');

    const body = captureManager.getResponseBody(target.webContentsId, urlPattern);
    return { body };
  });

  /**
   * browser.type.cdp
   * Type text into the page's own focused element (pageTyping.ts).
   * This simulates real keyboard input, which works with React/controlled inputs.
   * params: { text: string, surfaceId?: string }
   */
  registerLeased('browser.type.cdp', async (params, scope, ctx) => {
    const text = typeof params['text'] === 'string' ? params['text'] : '';
    if (!text) throw new Error('browser.type.cdp: missing "text"');
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.type.cdp', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.type.cdp: WebContents unavailable');

    // As one insertion: handles CJK, React inputs, etc.
    await insertPageText(typingPageOf(wc, 'browser.type.cdp', ctx), text);
    return { ok: true, text };
  });

  /**
   * browser.click.cdp
   * Click at coordinates or on the focused element via CDP Input events.
   * With frameId (and the loaderId the snapshot saw), the selector is found in
   * that in-process frame's document and the press point is hit-checked first.
   * params: { x?: number, y?: number, selector?: string, frameId?: string, loaderId?: string, surfaceId?: string }
   */
  registerLeased('browser.click.cdp', async (params, scope, ctx) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const selector = typeof params['selector'] === 'string' ? params['selector'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.click.cdp', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.click.cdp: WebContents unavailable');

    let x = typeof params['x'] === 'number' ? params['x'] : 0;
    let y = typeof params['y'] === 'number' ? params['y'] : 0;

    // Under a touchscreen preset this is a tap, not a press, and a tap has no
    // pointer to walk to the target first.
    // A touchscreen has no double click, so one is pressed with the mouse.
    const presses = params['clickCount'] === 2 ? 2 : 1;
    const touch = presses === 1 && touchPresetActive(wc);

    let onTarget = async (): Promise<boolean> => true;
    const frame = frameParam(params);
    if (frame && !selector) throw new Error('browser.click.cdp: "frameId" needs a "selector"');
    if (frame && selector) {
      const point = await frameTargetPoint(wc, target.webContentsId, frame, selector, 'browser.click.cdp', !touch);
      onTarget = () => frameTargetHit(wc, frame, selector, point);
      x = point.x;
      y = point.y;
    } else if (selector) {
      // Walk the pointer to the target before pressing. A single mouseMoved
      // onto the exact spot, from a pointer that has never been anywhere else,
      // is not what a page sees from a person. The intermediate moves also keep
      // the original reason a move was here at all: some frameworks (React,
      // Vue) need hover state before a click registers on a hover-revealed
      // element. approachElement also scrolls the target into view, and refuses
      // rather than pressing on something that slid under the coordinates.
      const point = touch
        ? await touchTargetPoint(wc, selector, 'browser.click.cdp')
        : await approachElement(wc, target.webContentsId, selector, 'browser.click.cdp');
      onTarget = () => pointIsOnTarget(wc, selector, point);
      x = point.x;
      y = point.y;
    } else if (!touch) {
      await movePointerTo(wc, target.webContentsId, x, y);
    }

    await pressStop('browser.click.cdp', params, target.surfaceId, ctx, onTarget);

    if (touch) {
      try {
        await dispatchTouchTap(touchSenderFor(wc), { x, y });
        return { ok: true, x, y, dispatch: 'touch' };
      } catch {
        // Touch dispatch refused on this transport. A click that lands is worth
        // more than one that matches the emulated hardware, so fall through to
        // the mouse — including the approach that was skipped for the tap.
        await movePointerTo(wc, target.webContentsId, x, y);
      }
    }

    for (let clickCount = 1; clickCount <= presses; clickCount++) {
      await sendInput(wc, 'Input.dispatchMouseEvent', {
        // `buttons` is the bitmask of what is held DURING the event; a press with
        // buttons:0 says the left button is down and simultaneously not down.
        type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount,
      });
      await sendInput(wc, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount,
      });
    }

    return { ok: true, x, y, dispatch: 'mouse', clickCount: presses };
  });

  /**
   * browser.upload.cdp
   * Set a file input's files by path, so an upload works without a Playwright
   * page. Main checks every path itself and hands the page only what that
   * check returned; what the caller checked is not relied on.
   * params: { files: string[], selector?: string, near?: boolean, timeoutMs?: number, surfaceId?: string }
   * returns UploadOutcome
   */
  registerLeased('browser.upload.cdp', async (params, scope) => {
    const files = params['files'];
    if (!Array.isArray(files) || files.length === 0 || files.length > UPLOAD_MAX_FILES) {
      throw new Error(`browser.upload.cdp: "files" must hold 1 to ${UPLOAD_MAX_FILES} paths`);
    }
    const root = uploadRootIn(getWmuxDir());
    const safe = files.map((file: unknown) => {
      const checked = checkUploadPath(file, root);
      if (!checked.ok) throw new Error(`browser.upload.cdp blocked: ${uploadRefusalText(file, checked)}`);
      return checked.path;
    });
    const selector =
      typeof params['selector'] === 'string' && params['selector'] ? params['selector'] : DEFAULT_FILE_INPUT_SELECTOR;
    if (selector.length > UPLOAD_MAX_SELECTOR_CHARS) throw new Error('browser.upload.cdp: "selector" is too long');
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const asked = params['timeoutMs'];
    const timeoutMs =
      typeof asked === 'number' && Number.isFinite(asked) && asked >= 1
        ? Math.min(Math.floor(asked), UPLOAD_MAX_TIMEOUT_MS)
        : UPLOAD_DEFAULT_TIMEOUT_MS;
    const wc = resolveWc(surfaceId, 'browser.upload.cdp', scope);
    return setFilesInIsolatedWorld(
      (method, cmdParams) => wc.debugger.sendCommand(method, cmdParams),
      safe,
      selector,
      params['near'] === true,
      timeoutMs,
    );
  });

  /**
   * browser.hover.cdp
   * Hover an element via real CDP Input mouse moves.
   * The DOM-event fallback this replaces dispatched a synthetic MouseEvent, so
   * every handler on the page saw `isTrusted === false` — a single boolean that
   * separates our hover from every hover a person performs. `Input.*` events
   * enter through the browser's own input pipeline and carry no such marker.
   * params: { selector: string, surfaceId?: string }
   */
  registerLeased('browser.hover.cdp', async (params, scope, ctx) => {
    const selector = typeof params['selector'] === 'string' ? params['selector'] : '';
    if (!selector) throw new Error('browser.hover.cdp: missing "selector"');
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.hover.cdp', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.hover.cdp: WebContents unavailable');

    inputInTime('browser.hover.cdp', ctx);
    const point = await approachElement(wc, target.webContentsId, selector, 'browser.hover.cdp');
    // Still a mouse move under a touchscreen preset, deliberately: a hover has
    // no touch equivalent, and refusing would turn every hover-gated menu into
    // a silent failure. Reported so the caller is told rather than left to
    // assume the emulated device produced it.
    return { ok: true, x: point.x, y: point.y, touchPreset: touchPresetActive(wc) };
  });

  /**
   * browser.drag.cdp
   * Drag one element onto another via real CDP Input mouse events:
   * move to the source, press, move across in steps, release. The DOM-event
   * fallback this replaces synthesised DragEvents, which are untrusted and also
   * never reach anything built on pointer events rather than HTML5 drag-drop.
   * params: { sourceSelector: string, targetSelector: string, surfaceId?: string }
   */
  registerLeased('browser.drag.cdp', async (params, scope, ctx) => {
    const sourceSelector = typeof params['sourceSelector'] === 'string' ? params['sourceSelector'] : '';
    const targetSelector = typeof params['targetSelector'] === 'string' ? params['targetSelector'] : '';
    if (!sourceSelector || !targetSelector) {
      throw new Error('browser.drag.cdp: missing "sourceSelector" or "targetSelector"');
    }
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.drag.cdp', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.drag.cdp: WebContents unavailable');

    // One mechanism covers both kinds of drop target. Measured on Chrome 145:
    // a press/move/release sent as raw `Input.dispatchMouseEvent` — no
    // `Input.setInterceptDrags` — fires dragstart and drop on an HTML5
    // `draggable` element as well as mousedown/mousemove/mouseup on a
    // pointer-event one. Falling back to synthesised DragEvents for draggable
    // sources would trade real input for events carrying isTrusted === false,
    // which is the thing this handler exists to stop doing.
    const touch = touchPresetActive(wc);
    let { from, to } = await dragPoints(wc, sourceSelector, targetSelector);
    // Either end may move while the pointer walks: read both again after it,
    // and walk the rest of the way once if the source did.
    for (let walk = 0; !touch && walk < 2; walk++) {
      await movePointerTo(wc, target.webContentsId, from.x, from.y);
      const now = await dragPoints(wc, sourceSelector, targetSelector).catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : String(error)}${DRAG_POINTER_MOVED}`);
      });
      to = now.to;
      if (Math.hypot(now.from.x - from.x, now.from.y - from.y) < 1) break;
      if (walk === 0) from = now.from;
    }
    if (!(await pointIsOnTarget(wc, sourceSelector, from))) {
      throw new Error(
        `browser.drag.cdp: ${sourceSelector} is not the element at (${Math.round(from.x)}, ${Math.round(from.y)}) ` +
        `— it is moving, or something is covering it. Refusing to drag what is there instead.${touch ? '' : DRAG_POINTER_MOVED}`,
      );
    }

    await pressStop('browser.drag.cdp', params, target.surfaceId, ctx, async () => (await pointIsOnTarget(wc, sourceSelector, from)) && pointIsOnTarget(wc, targetSelector, to));

    // A drag under a touchscreen preset is a finger sliding across the glass:
    // the same three phases as below, on the input the emulated device has.
    if (touch) {
      try {
        await dispatchTouchDrag(touchSenderFor(wc), from, to);
        return { ok: true, from, to, dispatch: 'touch' };
      } catch {
        // Touch dispatch refused; the mouse drag below still performs the
        // gesture, and the pointer has to be walked to the source first.
        await movePointerTo(wc, target.webContentsId, from.x, from.y);
      }
    }

    await sendInput(wc, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1,
    });
    // Held-button moves: the drag itself, not a hover, so the button is named
    // on every intermediate event.
    try {
      for (const point of pointerPath(from, to)) {
        await sendInput(wc, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1,
        });
      }
      stopIfHeld();
    } catch (error) {
      await undoDrag(wc, from);
      setPointerPosition(wc, target.webContentsId, from);
      throw error;
    }
    await sendInput(wc, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1,
    });
    setPointerPosition(wc, target.webContentsId, to);

    return { ok: true, from, to, dispatch: 'mouse' };
  });

  /**
   * browser.dialog.arm
   * The answer for the next dialog an input of the agent's raises on this tab.
   * params: { accept: boolean, text?: string, surfaceId?: string }
   */
  registerLeased('browser.dialog.arm', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.dialog.arm', surfaceId, scope);
    const text = typeof params['text'] === 'string' ? params['text'] : undefined;
    webviewCdpManager.armDialog(target.surfaceId, params['accept'] === true, text);
    return { armed: true };
  });

  /**
   * browser.press.cdp
   * Press a keyboard key in the page (pageTyping.ts).
   * params: { key: string, holdMs?: number, surfaceId?: string }
   */
  registerLeased('browser.press.cdp', async (params, scope, ctx) => {
    const key = typeof params['key'] === 'string' ? params['key'] : '';
    if (!key) throw new Error('browser.press.cdp: missing "key"');
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    const target = webviewCdpManager.getTarget(surfaceId, scope);
    if (!target) throw noTargetError('browser.press.cdp', surfaceId, scope);

    const wc = webContents.fromId(target.webContentsId);
    if (!wc || wc.isDestroyed()) throw new Error('browser.press.cdp: WebContents unavailable');

    // Real keydown/keyup (printable chars, named keys, and modifier combos).
    // Unlike the old `char`-only path this synthesizes DOM keydown, and rejects
    // multi-char text with a pointer to browser.type.cdp (issue #353).
    // parsePageKey throwing surfaces as the RPC error.
    const holdMs = typeof params['holdMs'] === 'number' ? Math.min(Math.max(params['holdMs'], 0), 1_000) : 0;
    const seen = await pressPageKey(typingPageOf(wc, 'browser.press.cdp', ctx), parsePageKey(key), holdMs);

    return { ok: true, key, ...(!seen && { note: KEY_UNSEEN_NOTE }) };
  });

  /**
   * browser.cdp.target
   * Returns the CDP WebSocket URL for the active browser webview.
   * params: { surfaceId?: string }
   */
  router.register('browser.cdp.target', async (params, ctx) => {
    const scope = scopeFor('browser.cdp.target', params, ctx);
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;

    if (surfaceId) {
      try {
        // The wait itself carries the scope, so a live-but-foreign surface is
        // indistinguishable from one that never existed — same message, same
        // latency. Post-checking an unscoped wait would not achieve that: the
        // foreign case answers instantly and the missing case costs the full
        // timeout, and that difference is itself the disclosure.
        const target = await webviewCdpManager.waitForTarget(surfaceId, 5000, scope);
        // A bot's tab that was still loading when the call came in.
        if (target.botId && ctx?.operator !== true) throw new Error('not the caller\'s tab');
        // Refused before the target id is handed out. Page discovery attaches
        // with it; once attached, Playwright drives the page over CDP without
        // asking main, and only the op's own lease (revoked on Stop) and abort
        // signal stop it. So a held tab's id is never handed to a new attach.
        const userHold = agentControl?.refusal(target.surfaceId, 'browser.cdp.target');
        if (userHold) throw userHold;
        return {
          targetId: target.targetId,
          surfaceId: target.surfaceId,
        };
      } catch (err) {
        if (agentControlRefusal(err)) throw err;
        return { error: 'timeout waiting for webview CDP target' };
      }
    }

    const target = webviewCdpManager.getTarget(undefined, scope);
    if (!target) return { error: 'no active browser webview' };
    const userHold = agentControl?.refusal(target.surfaceId, 'browser.cdp.target');
    if (userHold) throw userHold;

    return {
      targetId: target.targetId,
      surfaceId: target.surfaceId,
    };
  });

  // ── State handlers (RPC lane for browser_cookies / _resize / _emulate, #111).
  //    playwright-core hands a guest <webview> back as a Page only when its
  //    connection predates the guest (the target attaches as a page and turns
  //    into a webview after); that is attach order, not dev versus packaged.
  //    Usually there is none, so these tools fall through to CDP over the page
  //    debugger — the same route browser.evaluate already uses.
  //    browser_storage needs no handler here: it routes through browser.evaluate.

  /**
   * browser.cookies
   * Get, set, or clear cookies via CDP Network domain.
   *   - get:   { action:'get', urls?: string[] }   -> { cookies: Network.Cookie[] }
   *   - set:   { action:'set', cookies: CookieParam[] } (url defaulted to page URL
   *            for entries lacking both url and domain) -> { ok: true }
   *   - clear: { action:'clear' } -> { ok: true }
   * params: { action, urls?, cookies?, surfaceId? }
   * Sensitive-domain redaction stays in the MCP tool (state.ts), not here.
   */
  registerLeased('browser.cookies', async (params, scope) => {
    const action = params['action'];
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const wc = resolveWc(surfaceId, 'browser.cookies', scope);

    if (action === 'get') {
      const urls = Array.isArray(params['urls'])
        ? (params['urls'] as unknown[]).filter((u): u is string => typeof u === 'string')
        : [];
      let result: { cookies: unknown[] };
      if (urls.length > 0) {
        result = await wc.debugger.sendCommand('Network.getCookies', { urls }) as { cookies: unknown[] };
      } else {
        // Whole-context read. Network.getAllCookies is deprecated in newer CDP
        // but still present in Electron's Chromium; fall back to a urls-less
        // getCookies (current-page frames) if it has been removed.
        try {
          result = await wc.debugger.sendCommand('Network.getAllCookies') as { cookies: unknown[] };
        } catch {
          result = await wc.debugger.sendCommand('Network.getCookies', {}) as { cookies: unknown[] };
        }
      }
      return { cookies: result.cookies };
    }

    if (action === 'set') {
      const raw = Array.isArray(params['cookies']) ? params['cookies'] as Record<string, unknown>[] : [];
      if (raw.length === 0) throw new Error('browser.cookies set: no cookies provided');
      const pageUrl = (() => { try { return wc.getURL(); } catch { return undefined; } })();
      const cookies = raw.map((c) => {
        const hasDomain = typeof c['domain'] === 'string' && (c['domain'] as string).length > 0;
        const hasUrl = typeof c['url'] === 'string' && (c['url'] as string).length > 0;
        // CDP Network.setCookies requires url OR domain. Default missing ones to
        // the live page URL so a bare { name, value } still lands.
        return (!hasDomain && !hasUrl && pageUrl) ? { ...c, url: pageUrl } : c;
      });
      await wc.debugger.sendCommand('Network.setCookies', { cookies });
      return { ok: true };
    }

    if (action === 'clear') {
      await wc.debugger.sendCommand('Network.clearBrowserCookies');
      return { ok: true };
    }

    throw new Error(`browser.cookies: unknown action "${String(action)}"`);
  });

  /**
   * browser.resize
   * Override the viewport size via CDP Emulation.setDeviceMetricsOverride.
   * params: { width: number, height: number, surfaceId? }
   */
  registerLeased('browser.resize', async (params, scope) => {
    const width = typeof params['width'] === 'number' ? params['width'] : NaN;
    const height = typeof params['height'] === 'number' ? params['height'] : NaN;
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw new Error('browser.resize: width and height must be numbers');
    }
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const wc = resolveWc(surfaceId, 'browser.resize', scope);
    // setDeviceMetricsOverride replaces the whole override, so sending the
    // desktop defaults here silently undid an active device preset's pixel
    // ratio and mobile flag while its UA and touch points stayed — the
    // contradiction the preset path exists to remove, reintroduced by a
    // resize. Carry the preset's values through instead.
    const preset = activePreset.get(wc);
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: preset?.deviceScaleFactor ?? 0,
      mobile: preset?.mobile ?? false,
      ...(preset?.screenWidth !== undefined && preset?.screenHeight !== undefined && {
        screenWidth: preset.screenWidth,
        screenHeight: preset.screenHeight,
      }),
    });
    // A size of the caller's own replaces a phone drawn larger to fill the
    // pane: the preset loses its scale, and is no longer the one that drew it.
    if (preset?.scale !== undefined || preset?.fill) {
      const rest = { ...preset };
      delete rest.scale;
      delete rest.fill;
      activePreset.set(wc, rest);
    }
    return { ok: true, width, height };
  });

  /**
   * browser.emulate
   * Apply emulation settings via CDP. The MCP tool (state.ts) resolves any
   * device preset to deviceMetrics + userAgent before calling, so this handler
   * never needs playwright-core's device table. Returns the list of applied
   * settings (including the "credentials unsupported over CDP" note) so the tool
   * can render an identical summary in both transports.
   * params: {
   *   offline?, headers?, credentialsRequested?, geo?(|null), media?(|null),
   *   timezone?(|null), locale?(|null), deviceMetrics?, userAgent?, deviceReset?,
   *   surfaceId?
   * }
   */
  registerLeased('browser.emulate', async (params, scope) => {
    const surfaceId = typeof params['surfaceId'] === 'string' ? params['surfaceId'] : undefined;
    const wc = resolveWc(surfaceId, 'browser.emulate', scope);
    const send = (method: string, p?: Record<string, unknown>): Promise<unknown> =>
      wc.debugger.sendCommand(method, p);
    const applied: string[] = [];
    const probe = () => probeDevice(send);

    if (typeof params['offline'] === 'boolean') {
      await send('Network.enable');
      await send('Network.emulateNetworkConditions', {
        offline: params['offline'], latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      });
      applied.push(`offline=${params['offline']}`);
    }

    if (params['headers'] && typeof params['headers'] === 'object' && !Array.isArray(params['headers'])) {
      const headers = params['headers'] as Record<string, string>;
      await send('Network.enable');
      await send('Network.setExtraHTTPHeaders', { headers });
      applied.push(`headers=${Object.keys(headers).length} header(s)`);
    }

    if (params['credentialsRequested'] === true) {
      applied.push(
        'credentials=failed (HTTP credentials require a Playwright context and are not available over the CDP fallback. Use browser_emulate headers with a Base64-encoded Authorization header instead.)',
      );
    }

    if ('geo' in params) {
      const geo = params['geo'] as { latitude: number; longitude: number; accuracy?: number } | null;
      if (geo) {
        await send('Emulation.setGeolocationOverride', {
          latitude: geo.latitude, longitude: geo.longitude, accuracy: geo.accuracy ?? 100,
        });
        // Overriding the coordinates is not enough on its own: navigator.geolocation
        // stays blocked unless the page also holds the geolocation permission. The
        // Playwright path grants it explicitly (context.grantPermissions); mirror
        // that so the RPC fallback actually emulates location for the common
        // permission-gated flow. Browser.grantPermissions is a browser-target
        // command and may be unavailable on Electron's page-level debugger, so this
        // is best-effort — the coordinate override still applies if it throws.
        try {
          const origin = (() => {
            try { return new URL(wc.getURL()).origin; } catch { return undefined; }
          })();
          await send('Browser.grantPermissions', {
            ...(origin && origin !== 'null' ? { origin } : {}),
            permissions: ['geolocation'],
          });
        } catch {
          /* page-target debugger can't grant browser-level permissions; coords still set */
        }
        applied.push(`geo=${geo.latitude},${geo.longitude}`);
      } else {
        // Only clear the geolocation override, mirroring the Playwright path,
        // which leaves permissions untouched here. Browser.resetPermissions would
        // wipe every permission override for the whole browser context (all
        // origins), revoking grants this tool never made, so it is deliberately
        // not called — clearing the coordinate override is what actually stops
        // location emulation.
        await send('Emulation.clearGeolocationOverride');
        applied.push('geo=cleared');
      }
    }

    if ('media' in params) {
      const media = params['media'] as string | null;
      await send('Emulation.setEmulatedMedia',
        media ? { features: [{ name: 'prefers-color-scheme', value: media }] } : { features: [] });
      applied.push(media ? `colorScheme=${media}` : 'colorScheme=reset');
    }

    if ('timezone' in params) {
      const timezone = params['timezone'] as string | null;
      await send('Emulation.setTimezoneOverride', { timezoneId: timezone || '' });
      applied.push(timezone ? `timezone=${timezone}` : 'timezone=reset');
    }

    if ('locale' in params) {
      const locale = params['locale'] as string | null;
      await send('Emulation.setLocaleOverride', locale ? { locale } : {});
      applied.push(locale ? `locale=${locale}` : 'locale=reset');
    }

    let touchUnavailable = false;
    if (params['deviceMetrics'] && typeof params['deviceMetrics'] === 'object') {
      const dm = params['deviceMetrics'] as {
        width: number; height: number; deviceScaleFactor?: number; mobile?: boolean;
        hasTouch?: boolean; screenWidth?: number; screenHeight?: number; scale?: number; fill?: boolean;
      };
      const scale = typeof dm.scale === 'number' && Number.isFinite(dm.scale) && dm.scale > 0 && dm.scale !== 1 ? dm.scale : undefined;
      // Remember what the preset is about to replace so `deviceReset` can put
      // it back (#1357). Only the first preset in a chain records: two presets
      // in a row must still reset to the pre-emulation desktop size.
      if (!prePresetViewport.has(wc)) {
        const before = await probe();
        if (before) prePresetViewport.set(wc, { width: before.w, height: before.h });
      }
      await send('Emulation.setDeviceMetricsOverride', {
        width: dm.width, height: dm.height,
        deviceScaleFactor: dm.deviceScaleFactor ?? 0, mobile: dm.mobile ?? false,
        ...(dm.screenWidth !== undefined && dm.screenHeight !== undefined
          ? { screenWidth: dm.screenWidth, screenHeight: dm.screenHeight }
          : {}),
        ...(scale !== undefined ? { scale } : {}),
      });
      if (dm.hasTouch !== undefined) {
        // navigator.maxTouchPoints stayed 0 under a phone preset, contradicting
        // the UA the same call had just installed. Sent on both branches so a
        // desktop preset after a phone one actually turns touch back off.
        // maxTouchPoints is omitted when disabling: CDP validates it either
        // way and refuses 0 ("Touch points must be between 1 and 16"), so the
        // 0 shape turned every touch-off into a caught error (#1357).
        await send('Emulation.setTouchEmulationEnabled', {
          enabled: dm.hasTouch, ...(dm.hasTouch && { maxTouchPoints: 5 }),
        }).catch(() => {
          // Same guard the reset path has: a transport without touch
          // emulation must not take the whole preset down with it — the UA,
          // the metrics and the pixel ratio are still worth applying.
          touchUnavailable = true;
        });
      }
      if (typeof params['userAgent'] === 'string') {
        // Metadata is derived here rather than sent over the wire, so the
        // Client Hints surface (navigator.userAgentData, Sec-CH-UA*) agrees
        // with the UA string instead of still answering out of the real
        // browser. See shared/uaMetadata.
        const emulatedLocale = typeof params['locale'] === 'string' ? params['locale'] : undefined;
        await send(
          'Emulation.setUserAgentOverride',
          buildUserAgentOverride(params['userAgent'], emulatedLocale) as unknown as Record<string, unknown>,
        );
      }
      // Remembered so browser.resize can keep the preset's pixel ratio, mobile
      // flag and touch instead of flattening them back to the desktop values —
      // a resize used to leave a phone UA on a desktop pixel ratio with a
      // touchscreen still attached, which is a contradiction of its own.
      activePreset.set(wc, {
        deviceScaleFactor: dm.deviceScaleFactor ?? 0,
        mobile: dm.mobile ?? false,
        // Recorded so the input handlers can dispatch touch rather than mouse.
        // False when the transport refused the touch emulation: a page that was
        // never given a touchscreen must not be sent touch events.
        hasTouch: dm.hasTouch === true && !touchUnavailable,
        ...(dm.screenWidth !== undefined && dm.screenHeight !== undefined && {
          screenWidth: dm.screenWidth,
          screenHeight: dm.screenHeight,
        }),
        ...(scale !== undefined && { scale }),
        ...(dm.fill === true && { fill: true as const }),
      });
      const label = typeof params['deviceLabel'] === 'string' ? params['deviceLabel'] : `${dm.width}x${dm.height}`;
      applied.push(`device=${label}`);
      if (touchUnavailable) applied.push('touch=unavailable on this transport');
      const after = await probe();
      if (after) applied.push(`probe=${after.w}x${after.h} dpr=${after.dpr} maxTouchPoints=${after.touch}`);
    } else if (params['deviceReset'] === true) {
      applied.push(...await resetDevicePreset(wc));
    }

    return { applied };
  });

  return helpRequests;
}
