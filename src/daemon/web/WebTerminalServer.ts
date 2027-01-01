import { normalizeForPromptMatch, stripPasteMarkers } from '../../shared/promptMatch';
import { paneLineAgents } from '../../shared/paneFence';
import { LiveSettingsError, type LiveAgentSettings } from './codexLiveSettings';
import { plaintextNetworkInputRefusal } from './webStartPolicy';
import type { PaneSettingsChoice } from './paneCodexSettings';
import { buildAgentLaunch, type AgentLaunchChoice, type AgentLaunchOptions } from './agentLaunch';
import { AgentSignedOutError } from './agentSignedOut';
import type { TerminalLaunchAgent, TerminalLaunchMode } from '../../shared/transcript/terminalChat';
import { DesktopPhoneError, type DesktopPhoneBridge } from '../phone/DesktopPhoneBridge';
import { AGENT_ENV_COMMAND, AGENT_ENV_ROUTE, parseAgentEnvSummary } from '../../shared/agentEnvSummary';
import type { RunHistoryStore } from '../history/RunHistoryStore';
import { agentAliveVerdict } from '../canonicalAgent';
import { applyPaneAccount, handoffRowOf, paneAccountFailure, resolvePaneAccount, verifyHandoff, type ResolvedPaneAccount } from '../phone/paneAccount';
import { resolveWorkspaceAccountKeys } from '../phone/workspaceAccountEnv';
import { DESKTOP_ACCOUNT_ENV_COMMAND, parsePaneAccountFields, type StoredHandoffFrom } from '../../shared/phonePaneAccount';
import type { InputReceiptStore } from './InputReceiptStore';
import { sessionPullRequests } from './sessionPullRequests';
import { SessionGitController, SessionGitError } from './sessionGit';
import { PhoneGitReads, type PhoneGitSessionRef } from './phoneGitRead';
import type { PhoneWorktreeService } from './phoneWorktree';
import type { PhoneGitWriteGate } from './phoneGitWriteGate';
import { matchPhoneGitWriteRoute, PhoneGitWriteRoutes } from './phoneGitWriteRoutes';
import { PHONE_WORKTREE_REQUEST_ID } from '../../shared/phoneGitV1';
import { sessionFiles, searchSessionFiles, SessionFileError } from './sessionFiles';
import { openResolvedFile } from './openResolvedFile';
import { WorkerStepReader } from '../transcript/workerSteps';
import type { WorkerStep } from '../../shared/workerNow';
import { SENT_FILE_CLOCK_SKEW_MS, SentFileIndex, sentFileParts, type GrantTool } from '../transcript/sentFiles';
import { isLocalClientPath } from './clientPath';
import { listFolders, FolderBrowseError, homeIsBrowsable } from './phoneFolders';
import {
  createSearchCursorCodec,
  joinWrappedRows,
  parseSearchRequest,
  runSearch,
  ScrollbackExtractions,
  ScrollbackTextCache,
  SearchAdmission,
  SearchError,
  searchForbidden,
  SearchSlots,
  type SearchPane,
  type SearchRequest,
  type SearchScope,
  type SearchAfter,
  type TurnSource,
} from './hostSearch';
import { cwdLeafOf, encodeTurnCursor, listReadableSearchPanes, newestFirst, resolveTurnSource, searchPaneOf, workspaceIdOf, workspaceLabelOf } from './hostSearchSources';
import http from 'node:http';
import { InboundCounter, isLoopbackHost, OwnAddresses } from '../net/inboundSeen';
import { decideTrustedProxy, type TrustedProxyConfig, type TrustedProxyRefusal } from './trustedProxy';
import { PhonePresence, type PresenceDevice } from './phonePresence';
import { ServedDay, UNUSED_CHECK_MS } from './unusedDevices';
import type { AgentStatus } from '../../shared/types';
import { isRemoteAgentStatus } from '../../shared/remoteHosts';
import { isA2aRoute, looksLikePeerCredential, parsePeerCredential, type A2aRemoteErrorCode } from '../../shared/a2aRemote';
import { createSidebarDropLog, parsePhoneSidebarSnapshot, phoneTaskNesting, phoneWorkspaceLayout, type PhoneSidebarSnapshot, type PhoneSidebarTaskSummary, type PhoneSidebarWorkspace, type PhoneTaskNestedUnder } from '../../shared/phoneFleetSidebar';
import https from 'node:https';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import { expandTilde } from '../../shared/expandTilde';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { DaemonSessionManager, ManagedSession } from '../DaemonSessionManager';
// Types only — the registry implementation, its persistence and its
// headless-terminal dependency chain stay out of this module. The web server is
// a CONSUMER: it lists, it resolves, it republishes lifecycle events. It never
// constructs a request, and it never decides what bytes a decision means.
import type { ApprovalEvent, ApprovalRegistryApi, ApprovalRequest, ApprovalResolveResult, DecisionFormKind } from '../approvals/types';
import { TERMINAL_PROMPT_SUMMARY_MAX } from '../approvals/terminalPrompt';
import {
  DECISION_V2_WEB_ANSWER,
  TERMINAL_PROMPT_WEB_ANSWER,
  TERMINAL_PROMPT_WEB_DECLINE,
  isNativeDecision,
  needsInputGrant,
} from '../approvals/types';
import {
  receiptHash,
  type AnswerReceiptBegin,
  type AnswerReceiptResponse,
  type AnswerReceiptStore,
} from '../approvals/AnswerReceiptStore';
import { parseDecisionAnswerBody } from './decisionAnswer';
import { askOtherMaxWidth } from '../approvals/askPicker';
import { decisionForChoiceLabel } from '../approvals/terminalPromptParse';
import { TERMINAL_PROMPT_MIN_ANSWER_AGE_MS } from '../approvals/ApprovalRegistry';
// Type only — the projector's implementation (transcript parsing, watch state,
// fs watching) stays out of this module. The web server is a STATELESS consumer
// of its `delta()` for the phone turn view (#782); it must never `subscribe()`.
import type { TranscriptProjector } from '../transcript/TranscriptProjector';
// Type only — the projection from hook envelope to header state lives in the
// hooks layer (see agentLiveness.ts). This module only fans the result out.
import {
  isTerminalLiveness,
  type AgentLivenessBody,
  type AgentLivenessState,
} from '../hooks/agentLiveness';
// Value import from main, the same precedent HookIngest sets (it imports
// AgentDetector): this is a pure, dependency-free reader of a transcript file,
// not a piece of the Electron main process.
import { readLastAssistantMessageAsync } from '../../main/claude/lastAssistantMessage';
// Same precedent, same reasoning: a pure, dependency-free disk reader that
// happens to live under main/. It owns the CLI's on-disk convention for
// `.claude/skills` and `.claude/commands`, and duplicating it here would be a
// second answer to "what can this pane run".
import {
  scanSkillCatalog,
  type SkillCatalogEntry,
} from '../../main/deck/skillCatalogScan';
import { ENV_KEYS, isBrainPty, isBrainPtyId } from '../../shared/constants';
import { resolveMoaPane, type MoaPaneFact } from './moaPane';
import {
  DEVICE_KIND_HEADER,
  normalizeDeviceKind,
  webHostIsLoopback,
  type DeviceKind,
  type PairFlow,
  type PairRefusal,
  type WebTlsConfig,
  type WebTrustedProxyInfo,
} from '../../shared/web';
import type { RemotePaneSummary, RemoteResumeInfo } from '../../shared/remoteHosts';
import { HOST_CAPABILITIES, type HostCapability } from '../../shared/sshPcContract';
import { agentDisplayToSlug } from '../../shared/agentIdentity';
import { isWslShell } from '../../shared/imagePaste';
import { normalizeResumeCwd, type ResumeBinding } from '../../shared/agentResume';
import { assistantPreview } from '../../shared/assistantPreview';
import { capSnapshot, DEFAULT_SNAPSHOT_WINDOW_BYTES, STREAM_SNAPSHOT_MAX_BYTES } from './snapshotWindow';
import { renderStreamScreen, type StreamScreen } from './streamScreen';
import { revokeDeviceAndDisconnect } from './deviceRevoke';
import type { DeviceActor } from './deviceAudit';
import {
  collectSessionDiff,
  createGitRunner,
  type GitRunner,
  type SessionDiffResult,
} from './sessionDiff';
import {
  daemonServerVersion,
  MIN_PHONE_PROTOCOL_VERSION,
  PHONE_PROTOCOL_VERSION,
} from './protocolVersion';
import { onSseClose, startSseHeartbeat } from './sseHeartbeat';
import { StreamResponseLimits } from './StreamResponseLimits';
import { PaneStreamSender, encodeStreamFrame } from './paneStreamSender';
import { BROWSER_STREAM_QUEUE_BYTES, BrowserStreamRegistry, parseBrowserStreamQuery, type BrowserStreamWho } from './browserStream';
import {
  CHAT_LAUNCH_RETENTION_MS,
  CHAT_MESSAGE_RETENTION_MS,
  CHAT_SEND_MAX_UNITS,
  checkChatId,
  projectChatBlocked,
  typedPhotoTextMatcher,
  type ChatBlocked,
  type ChatBridge,
  type ChatDeliveredMessage,
  type ChatOwner,
  type ChatQueueEvent,
  type ChatResolution,
  type ChatUnavailableCause,
} from '../chat/chatBridge';
import type { TranscriptCursor, TurnEvent } from '../../shared/transcript/turnEvents';
import { moaPhoneRows, type NotedPrompt } from '../../shared/moaTranscriptRows';
import { cursorMatches, decodeChatCursor, encodeChatCursor, type ReadSource } from './chatCursor';
import { ChatLaunchReceiptStore, type LaunchReceiptState } from './chatLaunchReceipts';
import { cancelEventBody, cancelReceiptResponse } from './chatCancelOutcome';
import type { CodexAccountStatus } from '../../shared/phoneCodexAccountStatus';
import { withoutMessage, type TurnFailure } from '../../shared/phoneTurnFailure';
import type { ChatCancelEvent } from '../chat/chatCancelObserver';
import {
  ChatV2Cancels,
  buildChatObject,
  chatV2AgentAlive,
  buildChatV2Object,
  cancelResponse,
  chatV2Identity,
  chatV2LaunchResponse,
  chatV2Page,
  chatV2SendResponse,
  dangerousLaunchRefusal,
  dequeueResponse,
  steerResponse,
  hasConversation,
  launchModeCeiling,
  launchResponse,
  parseCancelBody,
  parseLaunchBody,
  parseLaunchMode,
  parseSendBody,
  parseSteerBody,
  resolutionAgentSessionId,
  resolutionEpoch,
  sendResponse,
  type ChatV2PhoneHost,
  type SendBody,
  type WireResponse,
} from './chatWire';
import { MOA_WAKE_RETRY_AFTER, type MoaWakeService, type MoaWakeWire } from '../phone/MoaWakeService';
import { FACTORY_PHONE_MESSAGE_CAPABILITY, FACTORY_THREAD_ATTACHMENTS_CAPABILITY, FACTORY_THREAD_MESSAGE_CAPABILITY, MOA_WAKE_COMMAND, type MoaWakeAttachment } from '../../shared/moaWake';
import { ROOM_ATTACHMENT_LIMITS, UPLOAD_NAME_RE } from '../../shared/roomAttachments';
import { dmThreadBot, groupThreadGroup, parseThreadId } from '../../shared/room';
import { PHONE_ROOM_ATTACHMENT_COMMAND, PHONE_ROOM_FILE_COMMAND, isPhoneRoomWorkspaceId } from '../../shared/phoneRooms';
import { FLEET_TICKET_ROUTE_PREFIX, fleetTicketDetailResponse, fleetTicketsFields } from './fleetTickets';
import { factoryOn, moaConfigFields } from './factoryConfig';
import { ROOMS_ROUTE, ROOM_ATTACHMENT_ROUTE, ROOM_FILE_ROUTE, ROOM_FILE_STREAMS_PER_CALLER, ROOM_MESSAGES_ROUTE, roomAttachmentResponse, roomFileResponse, roomsResponse, roomsSupported, sendRoomFile } from './rooms';
import { BOTS_ROUTE, botsResponse, botsSupported } from './bots';
import { GuestRateLimiter, guestRouteResponse, readGuestBody, type GuestBotResolver } from './guestBotRoutes';
import { isGuestRoute, looksLikeGuestCredential, type GuestBotGates } from '../../shared/guestBots';
import { BOT_APPROVALS_ROUTE, GRANT_HINT, botApprovalDecisionRefusal, botApprovalsResponse, botApprovalsSupported, type BotApprovalsCaller } from './botApprovals';
import { BROWSER_CHROME_PREVIEW_CAPABILITY, BROWSER_STREAM_CAPABILITY, BROWSER_STREAM_KEYS, PHONE_BROWSER_ERROR_STATUS, isPhoneBrowserErrorCode, phoneBrowserTapReply } from '../../shared/phoneBrowserPreview';
import { BROWSER_HELP_DECISION_ROUTE, BROWSER_HELP_LIST_ROUTE, browserHelpDecisionRefusal, browserHelpDecisionResponse, browserHelpListResponse, browserHelpSupported, type BrowserHelpTableView } from './browserHelp';
import { browserHelpFrameJson, isBrowserHelpId, type PhoneBrowserHelpFrame } from '../../shared/phoneBrowserHelp';
import { WORKER_RESUME_ROUTE, workerResumeRefusal, workerResumeResponse, workerResumeSupported } from './workerResume';
import { HAND_TAKE_BACK_ROUTE, handTakeBackResponse, handTakeBackSupported } from './handTakeBack';
import type { ChatV2Binding } from '../../shared/chatv2/ipc';
import { buildWebCsp, WEB_APP_FONT_FILE } from './webCsp';
import { folderTrustRefusal } from '../folderTrustState';
import { FOLDER_TRUST_DELIVERY_BUDGET_MS } from '../../shared/folderTrustWording';
// Type only — the channel service implementation stays out of this module.
// The web server is a STATELESS consumer of its phone projection (§9): it
// lists, pages, acks, joins and republishes mention notifications. The
// production adapter lives in channelsApi.ts.
import type { ChannelMentionNotification, ChannelPhoneApi } from './channelsApi';

/** Why a phone or web launch line is refused in a person's fenced pane. */
const PANE_FENCE_WEB_REFUSAL = 'worker fence: this pane starts its agent inside the worker fence, which only the desktop app can put around it';

function decodeTurnCursor(
  s: string | null,
): { head: number; tail: number; fileSize?: number } | null {
  if (!s) return null;
  try {
    const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!o || typeof o !== 'object') return null;
    const tail = Number(o.tail);
    const head = Number(o.head ?? o.tail);
    if (!Number.isFinite(tail) || !Number.isFinite(head)) return null;
    return {
      head,
      tail,
      fileSize: typeof o.fileSize === 'number' ? o.fileSize : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * wmux web — a read-only-by-default browser terminal served BY THE DAEMON.
 *
 * Why here and not a ttyd wrapper: the daemon already owns the PTY bytes, a
 * per-session ring buffer, and a NON-exclusive output fan-out
 * (`DaemonPTYBridge` is an EventEmitter). ttyd would spawn its own shell and
 * could never surface the existing fleet. We tee the bridge, which — unlike the
 * GUI's single-client `SessionPipe` — accepts as many listeners as we attach,
 * so a phone browser and the desktop GUI can watch the same pane at once.
 *
 * Transport is SSE (output) + POST (input), not raw WebSocket: no new
 * dependency (Node `http` only), native browser auto-reconnect, and a clean
 * one-way fit for the read-only default.
 *
 * Security posture:
 *   - Nothing listens until `daemon.web.start` is invoked (default unchanged).
 *   - TWO credential forms, both checked timing-safe on every `/api/*` call:
 *     the OPERATOR token (minted per start, carried across restarts by #596,
 *     used by the CLI/GUI and the advertised URLs) and a per-DEVICE credential
 *     (`<deviceId>.<secret>`, minted by pairing, individually revocable). The
 *     daemon master token never touches the network in either case.
 *   - Only the operator token may ride in `?token=`. A device secret is durable
 *     and never expires, so it is header-only on every route including SSE. A
 *     browser device opens a stream with `?ticket=` instead: a two-minute,
 *     device-bound capability from `POST /api/stream-ticket` (B3).
 *   - FREE-FORM input is impossible unless the server was started with
 *     `allowInput` (execute-impossible stays the default — the operator opts in
 *     explicitly). The ONE carve-out is `POST /api/approvals/:id`, which works
 *     on a read-only server; see that handler for why a scoped approval is a
 *     strictly narrower grant than `--allow-input`.
 *   - The pane LIFECYCLE routes (`POST /api/sessions`, `DELETE
 *     /api/sessions/:id`) are NOT a second carve-out: both require
 *     `--allow-input`. Spawning a shell IS arbitrary execution, and killing a
 *     pane is destructive; see handleSessionCreate for the full reasoning.
 *   - `GET /api/sessions/:id/diff` runs read-only git in the pane's own cwd.
 *     The cwd comes from the daemon's session record, never from the request,
 *     and no ref/pathspec argument is accepted — see sessionDiff.ts.
 *
 * Route table (everything under `/api/` is Bearer-gated unless noted):
 *   GET  /                     app shell (unauthenticated, no secrets)
 *   GET  /api/pair?code=       the ONLY unauthenticated API route; mints this
 *                              device's own credential (refused over plaintext
 *                              off-machine transports — see mintRefusal)
 *   POST /api/live-activity-registration  push-to-start / activity tokens (merges)
 *   GET  /api/devices          paired-device roster, scoped to the caller
 *   POST /api/devices/:id/revoke   remove a device (a device: only itself)
 *   PATCH /api/devices/:id/grants  lower a device's input grant (never raise)
 *   GET  /api/config           allowInput + allowUpload flags, plus the phone
 *                              protocol handshake (see protocolVersion.ts)
 *   GET  /api/sessions         pane list
 *   GET  /api/search?q=        search turns, pane metadata + run history and
 *                              scrollback across this host (hostSearch.ts)
 *   POST /api/sessions         spawn a pane — 403 unless `--allow-input`
 *   DELETE /api/sessions/:id   close a pane — 403 unless `--allow-input`
 *   GET  /api/sessions/:id/diff  what this pane's repo has changed (read-only git)
 *   GET  /api/sessions/:id/commands  slash commands + skills this pane can run
 *   GET  /api/sessions/:id/turns/image?path=  one image the transcript named,
 *                              from the pane's spawn cwd or the uploads dir —
 *                              403 unless `--allow-transcript`
 *   GET  /api/sessions/:id/turns/file?path=   the same reading, widened to the
 *                              video an agent produced and STREAMED rather than
 *                              buffered — same gate, same roots
 *   POST /api/stream-ticket    device → short-lived `?ticket=` capability
 *   GET  /api/stream?session=  SSE pane bytes (`?token=`/`?ticket=` — EventSource)
 *   GET  /api/events           attention + approval channel; SSE (`?token=`
 *                              allowed) or JSON backlog (Bearer only)
 *   POST /api/input?session=   free-form bytes — 403 unless `--allow-input`;
 *                              409 `terminal-prompt-active` while the pane
 *                              shows an answerable `terminal_prompt` dialog
 *                              (lone Esc / Ctrl-C excepted)
 *   POST /api/upload           raw JPEG/PNG bytes → a path on disk — 403
 *                              unless `--allow-upload` AND the caller may type
 *   GET  /api/approvals        pending + recently resolved approval requests
 *   POST /api/approvals/:id    resolve one — ALLOWED on a read-only server
 *   GET  /api/approvals/:id/detail   the full command of a pending, bound
 *                              `terminal_prompt` (≤64 KB) + its hash
 *   POST /api/approvals/:id/decline  cancel a `terminal_prompt` dialog with one
 *                              Esc, only while it is pending and on screen (a
 *                              native decision: rejected by the agent's server)
 *   POST /api/approvals/:id/answer   a `decision-v2` answer, journaled under the
 *                              client's `clientAnswerId`; input grant required
 *   GET  /api/approvals/:id/answer/:clientAnswerId   the caller's own receipt
 *   GET  /api/channels         every channel the human workspace can observe
 *                              (§9: public + joined + observed private), with
 *                              server-computed unread for seated channels
 *   GET  /api/channels/:id/messages?since=&limit=
 *                              cursor-paged channel messages (oldest-first,
 *                              default 50 / max 200)
 *   POST /api/channels/:id/ack  advance the human seat's read cursor
 *                              (clamped, advance-only; the observer cursor
 *                              when there is no seat)
 *   POST /api/channels/:id/join take the human seat (idempotent, full
 *                              history, archived → 400); input grant required
 *
 * List, messages and ack are read-side and, like approvals, work on a
 * read-only server and for a read-only device. Join plants a seat, so it needs
 * the caller's input grant. Posting stays behind its own future grant. All four
 * answer 503 `channels-unavailable` when the `channels` seam is not wired.
 */

export interface WebTerminalStartOptions {
  port: number;
  host: string;
  allowInput: boolean;
  /**
   * Whether `POST /api/upload` accepts photos (`--allow-upload`).
   *
   * REQUIRED, not optional, and deliberately not folded into `allowInput`:
   * writing a file into the operator's home directory is a heavier grant than
   * typing into a pane they are watching, so every caller has to state which
   * one it means rather than inheriting a default.
   */
  allowUpload: boolean;
  /**
   * Whether `GET /api/sessions/:id/turns` serves the transcript turn view
   * (`--allow-transcript`). Its own flag, NOT folded into `allowInput`: the
   * transcript carries far wider reading than a mirror (thinking blocks, full
   * tool inputs, file contents the agent read — the whole session), and the
   * device credential has no fixed end, so a leak is a category change, not an
   * increment. Absent → false (a pre-flag daemon reads as off, the same way a
   * missing `allowUpload` does). (#782)
   */
  allowTranscript?: boolean;
  /**
   * Whether `POST /api/sessions/:id/chat/launch` may start an agent with its
   * approvals (Claude `bypass`) or approvals and sandbox (Codex `yolo`) turned
   * off (`--allow-dangerous-launch`). A server CEILING, not a device grant:
   * from a phone this is a category change — an agent that runs tools on this
   * machine without asking anyone — so the operator opts in on the host, and
   * every request still has to name the exact combination in `confirm`.
   * Absent → false, like `allowTranscript`. (contract §3.4)
   */
  allowDangerousLaunch?: boolean;
  /**
   * Whether the phone may push, open PRs and squash-merge
   * (`--allow-git-write`). A server CEILING on top of an explicit per-device
   * input grant; a device record that predates grants does not pass. Absent →
   * false. See phoneGitWriteRoutes.ts.
   */
  allowGitWrite?: boolean;
  /**
   * The operator's statement that HTTPS is terminated in front of a plain-HTTP
   * network bind (`--allow-plaintext-input`). Without it, `start` refuses input
   * on such a bind — see `plaintextNetworkInputRefusal`. Absent → false.
   */
  allowPlaintextInput?: boolean;
  /** The GitHub login every phone push and merge runs as (`--git-write-login`). Absent: none run. */
  gitWriteLogin?: string;
  /**
   * Whether the web client draws inline images (sixel, iTerm2) (#1641).
   * Absent → on; `wmux web --no-inline-images` turns it off. Advertised on
   * `/api/config` as `inlineImages`.
   */
  inlineImages?: boolean;
  /**
   * Terminate HTTPS in the daemon with operator-supplied PEM files.
   *
   * Paths are absolute because the CLI and daemon do not necessarily share a
   * working directory. File contents are read only while constructing the
   * listener and never appear in status or durable state.
   */
  tls?: WebTlsConfig;
  /**
   * Extra hostnames to accept in the `Host` header, beyond loopback and the
   * bound addresses. Needed when a reverse proxy in front of the loopback bind
   * forwards the browser's Host verbatim — `tailscale serve` forwards the
   * MagicDNS name, which the default allowlist would 403.
   */
  allowedHosts?: string[];
  /**
   * Treat a credential-less request from this signing-in proxy, carrying this
   * user, as the operator (`--trust-proxy-*`, trustedProxy.ts). Never
   * persisted: a start without it runs without it.
   */
  trustedProxy?: TrustedProxyConfig;
  /**
   * Whether the caller put a `tailscale serve` front in place before starting.
   *
   * Recorded and reported, never acted on: registering and tearing down the
   * serve belongs to whoever owns the machine's tailscale state (the CLI, or
   * the desktop main process), not to a daemon that may be restarted by an
   * updater with nobody watching.
   */
  tailscale?: boolean;
  /**
   * Reuse this bearer token instead of minting a fresh one (#596).
   *
   * Set ONLY by the daemon's own restore/start path, from the 0600
   * `web-state.json` it wrote itself — never from `daemon.web.start` RPC
   * params, so no pipe client can choose the token a browser will be handed.
   * Absent (the default, and every unit test) → a fresh `randomUUID`.
   */
  token?: string;
}

export interface WebTerminalInfo {
  running: boolean;
  port?: number;
  host?: string;
  allowInput?: boolean;
  /** Whether `POST /api/upload` is armed. Its own opt-in, see start options. */
  allowUpload?: boolean;
  /** Whether `GET /api/sessions/:id/turns` is armed. Its own opt-in (#782). */
  allowTranscript?: boolean;
  /** Whether chat launch may use `bypass`/`yolo`. Its own opt-in (contract §3.4). */
  allowDangerousLaunch?: boolean;
  /** Whether phone push / PR create / merge are armed (`--allow-git-write`). */
  allowGitWrite?: boolean;
  /** Whether input may run over plain HTTP on a network bind. */
  allowPlaintextInput?: boolean;
  /** The GitHub login those writes run as. */
  gitWriteLogin?: string;
  /** Whether the web client draws inline images (#1641). */
  inlineImages?: boolean;
  /** True when this listener terminates HTTPS inside the daemon. */
  tls?: boolean;
  token?: string;
  /** Reachable URLs with the token embedded (`http[s]://<host>:<port>/?token=…`). */
  urls?: string[];
  /** Live SSE client count. */
  clients?: number;
  /** Short single-use pairing code — typed on the phone instead of the token. */
  pairCode?: string;
  /** Epoch ms when the current pairing code expires. */
  pairExpiresAt?: number;
  /**
   * Whether per-device credentials are armed, i.e. whether a device store was
   * wired in.
   *
   * False means pairing is refused (`/api/pair` answers 503): without a
   * roster there is nothing to revoke one device at a time, and handing out
   * the SHARED token instead would give every paired device a credential only
   * a full rotation can take back. Surfaced rather than left to a daemon log
   * nobody reads.
   */
  deviceCredentials?: boolean;
  /**
   * Why pairing cannot succeed right now, or absent when it can. Set together
   * with WITHHOLDING `pairCode` — see status().
   *
   * The type is imported rather than restated: this interface is already a
   * hand-kept mirror of the one in shared/web.ts, and a fourth copy of the
   * refusal shape is a fourth thing to forget.
   */
  pairRefusal?: PairRefusal;
  /** Name, grant and flow of the pending pairing; present only with a live code. */
  pendingDeviceName?: string;
  pendingDeviceAllowInput?: boolean;
  pendingPairFlow?: PairFlow;
  /** Which transport this server was started on. Reported, never acted on. */
  tailscale?: boolean;
  /**
   * The TLS fronts the operator named with `--allow-host`, if any.
   *
   * Surfaced so `--status` and the GUI can name the address that actually works
   * from a phone. `wmux web --tailscale` binds loopback on purpose, so without
   * this the only thing status could report for the supported phone setup was a
   * loopback URL — correct about the bind, useless to the operator.
   */
  allowedHosts?: string[];
  /** Authenticated requests from other machines since start, while exposed beyond loopback (see shared/web.ts). */
  inboundSeenAt?: number | null;
  inboundCount?: number;
  /** The trusted proxy sign-in, present only while this server runs with one. */
  trustedProxy?: WebTrustedProxyInfo;
  /** The last start's bind failure, set by the daemon's status RPC while not running. */
  listenError?: { code: string; port: number; host: string };
  /** The port the desktop popover starts on (set by the daemon's status RPC). */
  preferredPort?: number;
}

/**
 * The answer to "does this `<deviceId>.<secret>` belong to a live device?".
 *
 * The two failure reasons are NOT interchangeable and must not be collapsed:
 * `revoked` is the operator's own decision and the phone should say so ("this
 * device was removed — ask for a new pairing code"), while `unknown` is a
 * credential this daemon has never seen (a wiped roster, a different machine,
 * a typo). #599 shipped a 401 screen that could only guess; this is what lets
 * it stop guessing.
 */
export type DeviceAuthResult =
  /**
   * `allowInput` is REQUIRED, not optional. A resolver that forgets it would
   * otherwise silently resolve to `undefined` and read as read-only at the
   * gate — every paired device muted by an omission tsc could have caught.
   * The daemon injects the real store here, which is where the two shapes are
   * checked against each other.
   */
  | { ok: true; deviceId: string; name?: string; allowInput: boolean; canCreateWorkspace?: true }
  | { ok: false; reason: 'unknown' | 'revoked'; cause?: 'unused' };

/**
 * Per-device credentials as far as the HTTP surface is concerned (M3).
 *
 * STRUCTURAL ON PURPOSE. The implementation (`DeviceStore`) owns the KDF and
 * its parameters, the per-device salt, the roster file, the derived-key cache
 * and the audit log — none of which this module may know about, for the same
 * reason it does not know how the approval registry picks keystrokes. What the
 * web server needs is exactly two verbs: turn a presented credential into an
 * identity, and mint one for a device the operator just named.
 *
 * `resolve` MUST NOT throw: an unreadable roster is an auth failure, never a
 * 500 on a route that would otherwise have answered. It may be async because a
 * password KDF has to be — a synchronous scrypt on the request path would stall
 * the daemon's whole event loop once per call.
 *
 * NO FIXED END. A device credential lives until it is revoked, or until 90 days
 * without use (unusedDevices.ts); there is no TTL and no refresh (contract §7).
 * Either end has to be immediate — see `disconnectDevice`.
 */
export interface WebDeviceResolver {
  resolve(deviceId: string, secret: string): Promise<DeviceAuthResult> | DeviceAuthResult;
  mint(params: { name?: string; allowInput?: boolean; kind?: DeviceKind; canCreateWorkspace?: boolean }): Promise<{ deviceId: string; deviceSecret: string }>;
  /**
   * Record a successful auth. Optional because it is bookkeeping, not
   * authorization: a store that does not track `lastSeenAt` is still a valid
   * resolver, and a roster row with a stale timestamp is a cosmetic loss.
   * Called on every authenticated device request — the store decides how often
   * that is worth writing down. `countsAsUse` is false for a request the app
   * makes by itself (SELF_REGISTRATION_ROUTES).
   */
  touch?(deviceId: string, countsAsUse?: boolean): void;
  /**
   * Count a day without use and end the devices past their limit; answers the
   * ids it ended, whose connections the server then cuts. `streaming` hold a
   * stream now; `date` is null while today has not served long enough.
   */
  checkUnused?(streaming: ReadonlySet<string>, date: string | null): string[];
  /**
   * Record where to push to this device and the key to seal for it. Optional
   * for the same reason `touch` is: a server without push is still a working
   * server, and the route answers 503 rather than pretending.
   */
  registerPush?(
    deviceId: string,
    input: { apnsToken: string; publicKey: string; apnsEnvironment?: unknown; capabilities?: unknown },
  ): { ok: boolean; reason?: string };
  /**
   * Record where to reach this device's Live Activity. Optional for the same
   * reason `registerPush` is, and MERGING rather than replacing — the two
   * tokens are issued at different moments, so a replace would mean the daemon
   * never holds both. `null` removes one; an omitted field is left alone.
   */
  registerLiveActivity?(
    deviceId: string,
    input: { hostID?: unknown; pushToStartToken?: unknown; activityToken?: unknown; apnsEnvironment?: unknown },
  ): { ok: boolean; reason?: string };
  /**
   * Device management from the phone (`/api/devices`). The three verbs are ONE
   * capability: a resolver missing any of them gets 503 on all three routes
   * and no `deviceManagement` key in `/api/config`, so a phone never shows a
   * roster it cannot act on. Shapes mirror DeviceStore's, which is what the
   * daemon injects here.
   */
  list?(): WebDeviceSummary[];
  /**
   * Each device's kind, last request and revocation, for "Keep the computer
   * awake" (phonePresence.ts). Optional: without it no phone counts as attached.
   */
  presenceDevices?(): PresenceDevice[];
  /**
   * Whether the device's input grant was set explicitly (a record that
   * predates grants answers false). Absent: no device passes the git write gate.
   */
  hasExplicitInputGrant?(deviceId: string): boolean;
  revoke?(deviceId: string, actor: DeviceActor): { ok: boolean; reason?: 'not-found' | 'persist-failed' };
  setInput?(
    deviceId: string,
    allowInput: boolean,
    actor: DeviceActor,
  ): WebDeviceSetInputResult;
}

/** A paired A2A peer, as authenticated by `WebPeerResolver`. Never a `WebPrincipal`. */
export interface WebA2aPeer {
  peerId: string;
  hostId: string;
  name: string;
}

/**
 * Cross-host A2A peer credential store (`wmuxpeer~<peerId>~<secret>`). A
 * DIFFERENT credential type from a device: it authenticates `/api/a2a/*` and
 * nothing else, and is resolved by the peer gate in `handleApi` before the
 * operator/device `authenticate()` ever runs.
 */
export interface WebPeerResolver {
  resolve(
    peerId: string,
    secret: string,
  ):
    | Promise<{ ok: true; peerId: string; hostId: string; name: string } | { ok: false; reason: 'unknown' | 'revoked' }>
    | { ok: true; peerId: string; hostId: string; name: string }
    | { ok: false; reason: 'unknown' | 'revoked' };
  /** Bookkeeping after a successful resolve, like `WebDeviceResolver.touch`. Never fatal. */
  touch?(peerId: string): void;
}

/**
 * The `/api/a2a/*` route table, reached only with an authenticated peer.
 *
 * Match on `pathname` exactly as given — the same raw (not percent-decoded)
 * pathname the gate judged. Never decode it and dispatch again, and never
 * hand the request on to another route table: the gate's decision covers this
 * pathname and nothing else.
 */
export interface WebA2aRoutes {
  handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, pathname: string, peer: WebA2aPeer): Promise<void>;
}

/**
 * What `setInput` answers. `changed` is true only when the call changed the
 * grant; `retried` when it re-attempted the write of an earlier change that
 * had not reached disk.
 */
export interface WebDeviceSetInputResult {
  ok: boolean;
  reason?: 'not-found' | 'revoked' | 'persist-failed';
  changed: boolean;
  retried?: boolean;
}

/** One roster row as the resolver reports it. Carries no secret material. */
export interface WebDeviceSummary {
  deviceId: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  /** The device's own resolved grant; the server flag is applied separately. */
  allowInput: boolean;
  revokedAt?: number;
  /** Display-only self-description from pairing. Never used for authorization. */
  kind?: DeviceKind;
}

/**
 * WHO is making this request. Tagged onto every SSE client so a revoke can find
 * that device's live streams and end them, instead of leaving a torn-down
 * device watching panes until it happens to reconnect.
 */
export type WebPrincipal =
  /** `proxyUser`: signed in by the trusted proxy as this user, not by the token. */
  | { kind: 'operator'; proxyUser?: string }
  /**
   * A paired device. `allowInput` is ITS grant, not the server's — the server
   * flag remains the ceiling and is applied on top by `mayInput`.
   */
  | { kind: 'device'; deviceId: string; name?: string; allowInput: boolean; canCreateWorkspace?: true };

/** Authenticated identity, or why the credential was refused. */
type AuthOutcome = { ok: true; principal: WebPrincipal } | { ok: false; reason: 'unknown' | 'revoked'; cause?: 'unused' };

/**
 * What `daemon.web.pairStart` answers. A discriminated union rather than
 * `{ok, code?, error?}` so a caller cannot read `code` off a refusal — but
 * still structurally assignable to that looser shape if the RPC layer declares
 * one. `error` is operator-facing copy: it says what to do, not just "no".
 */
export type WebPairStartResult =
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; error: string; reason?: 'busy' };

/**
 * Pane lifecycle as far as the HTTP surface is concerned.
 *
 * STRUCTURAL, like `WebDeviceResolver`, and for a sharper reason than usual.
 * Spawning a PTY means an id policy, a shell resolution, an environment
 * filter, the process monitor, the supervisor, a state flush and a snapshot
 * trigger — the exact body of the `daemon.createSession` RPC. This module must
 * not own a second copy of that (a second copy is how the web-created pane
 * ends up unmonitored and unpersisted), so the daemon hands its OWN handler in
 * and the route calls it.
 *
 * NOT the MCP `pane_split` path. That RPC is registered in the Electron main
 * process (`src/main/pipe/handlers/pane.rpc.ts`) and forwarded to the renderer,
 * which owns the pane TREE; the daemon cannot reach it and must not learn how
 * — `daemonExecuteWall.test.ts` bans importing `src/main/pipe` outright. What
 * both paths converge on is `daemon.createSession`, and that is what this is.
 * The consequence is stated where the daemon implements it: a pane created
 * here is a real, monitored, persisted daemon session that the desktop GUI has
 * no layout node for.
 */
/** The grant a create was authorized under is gone by the time the PTY spawns.
 * Distinct from a create the daemon refuses on its own terms (409) — this one
 * means "ask again with a credential that still holds", so it maps to 401. */
export class SessionAuthorizationExpiredError extends Error {
  constructor() { super('authorization-expired'); }
}

export interface WebSessionLifecycle {
  /** Spawn a pane. Resolves to the new session's id.
   *
   * `authorized` is re-checked by the daemon IMMEDIATELY before the spawn. The
   * route's own re-check happens before this call, and `create` then awaits the
   * workspace account environment, the installed-CLI lookup and the Codex relay
   * reservation — every one of them a round trip to another process. A device
   * revoked or narrowed inside that window must not end up with a shell.
   * Rejects with `SessionAuthorizationExpiredError` when it no longer holds. */
  create(params: {
    workspaceId?: string; cwd?: string; agentLaunch?: AgentLaunchChoice; authorized?: () => Promise<boolean>;
    /** The desktop-resolved account for this pane only (contract v-next item 4). Requires `workspaceId`. */
    account?: ResolvedPaneAccount;
    /** Lineage to store on the new pane. */
    handoffFrom?: StoredHandoffFrom;
    /** Name for a workspace this create starts. Ignored when a live pane already runs under `workspaceId`. */
    workspaceName?: string;
    /** A launch mode other than default for `agentLaunch`, past the ceiling and confirm checks.
     *  On this spawn only (never the persisted command); the desktop is told once the PTY exists. */
    dangerousLaunch?: { mode: Exclude<TerminalLaunchMode, 'default'>; owner: ChatOwner };
  }): Promise<{ id: string }>;
  /** Close a pane and dispose its PTY. Called only for an id already resolved. */
  destroy(id: string): Promise<void>;
}

interface WebTerminalServerDeps {
  agentSettings?: (id:string, authorized:()=>Promise<boolean>, choice?:PaneSettingsChoice)=>Promise<LiveAgentSettings>;
  /**
   * Contract v-next item 2. `accountHome`: the Codex home of the account
   * server a pane's live relay talks to, or undefined. `liveIds`: panes with
   * a live relay. `read`: that account's status (cached per account).
   */
  codexAccountStatus?: {
    accountHome(id: string): string | undefined;
    liveIds(): string[];
    read(codeHome: string): Promise<CodexAccountStatus>;
  };
  agentLaunchOptions?: (env?: NodeJS.ProcessEnv) => Promise<AgentLaunchOptions[]>;
  desktop?: () => DesktopPhoneBridge | null;
  /**
   * Contract v-next item 1: the pane's last turn failure while no later turn
   * has started (held on the pane's bridge), with the agent conversation it
   * happened in. Absent, or undefined for a pane, means none.
   */
  turnFailure?: (sessionId: string) => { failure: TurnFailure; agentSessionId?: string } | undefined;
  runHistory?: () => RunHistoryStore;
  inputReceipts?: () => InputReceiptStore;
  /** Receipts for `POST /api/approvals/:id/answer`. Absent ⇒ that route is 503. */
  answerReceipts?: () => AnswerReceiptStore;
  /** The `decision-v2` form kinds this daemon produces now (`/api/config` `decisionForms`). Absent ⇒ none. */
  decisionForms?: () => DecisionFormKind[];
  /** Refresh agent-native decision records before a list; never awaited. */
  reconcileDecisions?: () => void;
  sessionManager: DaemonSessionManager;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /**
   * Per-device credential store (M3). Optional, like `approvals`: a daemon that
   * could not build one still serves every route on the operator token, but
   * `/api/pair` refuses (503). Handing out the shared operator token instead
   * would give a remote client a credential nobody can revoke per device.
   */
  devices?: WebDeviceResolver;
  /**
   * Cross-host A2A peers. Absent: every `/api/a2a/*` request answers 503 —
   * and a peer credential is still refused (403) on every other route.
   */
  peers?: WebPeerResolver;
  /** The `/api/a2a/*` handlers. Absent: an authenticated peer gets 503. */
  a2a?: WebA2aRoutes;
  /**
   * Guest bots (shared/guestBots.ts). Absent, or switched off by the owner:
   * every `/api/guest/*` request answers 403 — and a guest credential is
   * refused (403) on every other route.
   */
  guests?: GuestBotResolver;
  /**
   * The daemon's approval registry. Optional: a daemon that has not wired one
   * (or a unit test that does not care) still serves every other route, and the
   * approval routes answer 503 rather than pretending the surface exists.
   */
  approvals?: ApprovalRegistryApi;
  /**
   * Directory holding the built frontend assets (terminal.html, manifest,
   * sw.js, icons). Resolved by the caller relative to the daemon bundle so it
   * works in both dev (`dist/daemon-web`) and packaged
   * (`resources/daemon-web`) layouts.
   */
  assetsDir: string;
  /**
   * Pane spawn/close. Optional like `approvals`: a daemon that did not wire it
   * (or a unit test that does not care) still serves every other route, and the
   * two lifecycle routes answer 503 rather than pretending.
   */
  lifecycle?: WebSessionLifecycle;
  /**
   * How `GET /api/sessions/:id/diff` reaches git. Seam, defaulted to the real
   * `execFile` runner — injected only so the route's status-code mapping can be
   * tested without a repository on the test machine's disk.
   */
  git?: GitRunner;
  /** Phone worktree creation (contract item 5). Absent: the routes 503 and `gitWorktrees` is omitted. */
  phoneWorktrees?: () => PhoneWorktreeService;
  /** Phone git write actions: tokens, receipts, identity. Absent: the routes 503 and no config key is set. */
  phoneGitWrite?: () => PhoneGitWriteGate;
  /**
   * Where `POST /api/upload` writes photos. Optional like `approvals`: a daemon
   * that did not wire one still serves every other route, and the upload route
   * answers 503 rather than guessing at a directory to create.
   *
   * Production passes `~/.wmux/uploads/phone`, which sits under the directory
   * the Playwright sandbox already allowlists — so an uploaded photo is usable
   * by `browser_file_upload` without a second policy.
   */
  uploadsDir?: string;
  /**
   * `<wmuxDir>/factory/room-attachments`, main's store of the photos on Bots
   * room cards. Read only, by `GET /api/rooms/:ws/attachments/:id`, after
   * main confirmed a kept card carries the photo. Absent: that route is 503.
   */
  roomAttachmentsDir?: string;
  /**
   * `<wmuxDir>/factory/room-files`, main's store of the files bots attach to
   * their room cards. Read only, by `GET /api/rooms/:ws/files/:id`, after
   * main confirmed a kept bot card carries the file. Absent: that route is 503.
   */
  roomFilesDir?: string;
  /**
   * Whether a session is a person's fenced pane (main's record,
   * paneFenceRecord.ts): an agent launch line typed from here would start
   * outside the fence main puts around it, so it is refused. Absent: none is.
   */
  paneFenceOn?: (sessionId: string) => boolean;
  /**
   * Records one file served because the pane's agent sent it with
   * `SendUserFile` (the device audit log). Device, pane, basename and size
   * only — never the full path or the content. `deviceId` is empty for the
   * operator token.
   */
  auditSentFile?: (entry: { deviceId: string; sessionId: string; file: string; bytes: number }) => void;
  /**
   * The Moa (HQ brain) pane main last pushed (`daemon.moa.set`), or null: Moa
   * off, no HQ, HQ missing, no brain TUI, or no main connected. Read on every
   * check; `moaSession` re-validates it against the live session.
   */
  moaPane?: () => MoaPaneFact | null;
  /**
   * Main's open browser help requests (`daemon.browserHelp.set`), held by the
   * daemon. `GET /api/browser-help` is served from it; absent or unpublished,
   * that route answers 503.
   */
  browserHelp?: () => BrowserHelpTableView | null;
  /** The prompts main sent to the HQ brain (`moa-prompts.json`), read per Moa `/turns` request. Absent: none. */
  moaPrompts?: () => NotedPrompt[];
  /** Records one phone send to the Moa pane (the device audit log). */
  auditMoaSend?: (entry: { deviceId: string; sessionId: string; route: 'chat' | 'input' | 'wake' }) => void;
  /** `POST /api/moa/messages` before the Moa pane exists (`moa.wake`). Absent: the route answers 503. */
  moaWake?: () => MoaWakeService;
  /**
   * #1772 — an answer or decline to the Moa pane's `terminal_prompt` was
   * refused as `prompt-changed`: the daemon looks at the screen once, so a
   * dialog declined in the terminal (Esc sends no hook) loses its card.
   */
  moaPromptRefused?: (sessionId: string) => void;
  /**
   * Overrides for the upload bounds. Test seam only — production takes the
   * module constants, and there is no operator surface for these. Filling a
   * quota honestly is the only way to test the refusal, and 200 MB of temp
   * files per test run is not a test.
   */
  uploadLimits?: { maxFiles?: number; maxDirBytes?: number; maxConcurrent?: number };
  /**
   * Clock seam. The attention log's TTL eviction and the upload sweep read it;
   * injected so the unit tests can age entries deterministically instead of
   * sleeping half an hour. Defaults to the wall clock.
   */
  now?: () => number;
  /**
   * How long the FIRST `/api/sessions` / `/api/workspaces` poll with no
   * sidebar snapshot yet may wait for the desktop's first answer. Test seam;
   * defaults to DESKTOP_SIDEBAR_FIRST_PAINT_MS.
   */
  desktopSidebarFirstPaintMs?: number;
  /**
   * The daemon's transcript projector — the phone turn-view contract (#782).
   * Optional like `approvals`: a daemon/test that has not wired one still serves
   * every other route, and `/api/sessions/:id/turns` answers 503 rather than
   * pretending the surface exists. The phone path is STATELESS (`delta()` +
   * nudge only) and must NEVER call `subscribe()` — a late subscriber's
   * force-reset would scramble every desktop Chat View row sharing the session.
   * A GETTER, not a direct ref: the daemon builds the projector lazily (after
   * the first resume binding), so the server captures it at construction and
   * resolves the live instance per request.
   */
  projector?: () => TranscriptProjector | null;
  /**
   * Phone native chat bridge (contract v0.3.1): binding resolution, shared send
   * receipts, guarded launch and skills. Lazy like `projector`, because the
   * daemon builds it after the server. Absent → the chat routes answer 503
   * `chat-unavailable` and `/api/config` does not advertise them.
   */
  chat?: () => ChatBridge | null;
  /**
   * The chat-v2 host (src/daemon/chat/v2). Lazy like `chat`: the daemon builds
   * it after the server. A pane with a live v2 record (any status but
   * `handed-off`) is served from it ahead of the bridge: `/turns` reads as a
   * `managed` binding, send answers `409 managed-read-only`, launch is refused
   * and cancel interrupts the driver. Absent → those routes are unchanged.
   */
  chatV2?: () => ChatV2PhoneHost | null;
  /**
   * #783 — the gated-tools list from daemon config, so `/api/config` can expose
   * it and the phone can explain "why is this call waiting?". A getter (not a
   * static ref) because the list is editable at runtime via `wmux gate --add`.
   * Optional: a server that did not wire it serves every other route, and
   * `/api/config` reports an empty list.
   */
  gateConfig?: () => { gatedTools: string[] };
  /**
   * The daemon-wide search slots, shared with the MCP history search so the
   * two together never run more than MAX_CONCURRENT_SEARCHES. Absent → this
   * server counts its own.
   */
  searchSlots?: SearchSlots;
  /**
   * Phone channel Inbox (contract §9) — the daemon's channel service, adapted to the
   * phone projection. Optional like `approvals`: a daemon that did not wire it
   * (or a unit test that does not care) still serves every other route, and
   * the four `/api/channels*` routes answer 503 rather than pretending the
   * surface exists. The adapter maps the authenticated principal to the
   * reserved human workspace SERVER-SIDE (no identity field is ever read from
   * a request), so read state and mentions cannot fork between the desktop
   * and the phone.
   */
  channels?: ChannelPhoneApi;
  /**
   * #783 — runtime escape hatch. `POST /api/gate/off` / `/api/gate/on` call
   * this to disarm or re-arm the permission gate. Turning it off also defers
   * whatever is already blocked, so the agent that is waiting right now moves
   * immediately instead of sitting out its deadline (review: Codex). Optional:
   * a server that did not wire it answers 503, and `WMUX_GATE=0` still works.
   */
  setGateEnabled?: (enabled: boolean) => void;
  /**
   * Whether the runtime escape hatch above is currently ARMED. The daemon owns
   * the flag; without a way to read it back, `/api/config` could report which
   * tools are gated but not whether the gate itself was on, so a client's toggle
   * had to guess its own initial state and only learned the truth from the
   * response to its first write. Optional, and absent means the field is omitted
   * from `/api/config` rather than defaulted — "this daemon does not say" is not
   * the same answer as "off".
   */
  gateEnabled?: () => boolean;
  /**
   * Whether this daemon can actually push a Live Activity — i.e. whether the
   * relay transport behind the pusher is configured. A GETTER for the same
   * reason `projector` is one: the server is built before the pusher, so the
   * daemon wires a closure that resolves the live instance per request.
   *
   * Optional, and absent (or false) means `/api/config` OMITS the key rather
   * than reporting `false`. A phone reads a missing key exactly as an older
   * daemon's missing key — "start the activity locally" — so the two cases are
   * the same answer and should be the same shape on the wire.
   */
  liveActivityPush?: () => boolean;
  /**
   * A device's Live Activity tokens just changed. The pusher sends only when
   * the approval numbers move, so without this an activity token that lands
   * AFTER the numbers moved (the start went out at 1, a second approval
   * arrived while the token was in flight) would leave the lock screen on the
   * old number until the next approval event. The daemon re-runs the decision
   * against the numbers as they are now.
   */
  liveActivityRegistered?: () => void;
  /**
   * #1163 — the daemon's CANONICAL per-session agent state (the answer
   * daemon.getAgentName gives the desktop), for GET /api/workspaces. Resolved
   * per request: the reader is registered with the RPC handlers, which may run
   * after this server is built. Absent, or undefined for a session, means the
   * pane carries no detected-agent fields. `agentVerified` (a live attributed
   * process proven) also feeds `/api/sessions` `agentAlive`; absent, that field
   * is omitted.
   */
  agentState?: (sessionId: string) => { agentName: string | null; agentStatus: AgentStatus; agentVerified?: boolean } | undefined;
  /**
   * #1342 — the daemon's resume state for a session, for GET /api/workspaces:
   * the captured conversation binding (already transcript-probed, so a purged
   * conversation is never offered) plus the two liveness signals the desktop's
   * resume chip gates on. Resolved per request for the same reason
   * `agentState` is. Absent, or undefined for a session, means the pane
   * carries no resume block.
   */
  resumeState?: (sessionId: string) => {
    binding?: ResumeBinding;
    commandRunning?: boolean;
    agentProcessAlive?: boolean;
    /** Recovered this daemon boot, agent not re-detected — the same hint
     *  `pty.list` carries. Only the snapshot meta reads it. */
    resumeAgent?: string;
  } | undefined;
  /** Awaited before a list of the panes reads `resumeState`: asks what those answers go by. */
  beforeResumeStates?: () => Promise<unknown> | null;
  /**
   * A pane's ring as plain-text rows — the `daemon.readSessionText` parse, on
   * the daemon's shared concurrency-1 snapshot queue — for the scrollback
   * scope of `GET /api/search`. Optional: without it that scope answers
   * `unavailable` for every pane and `/api/config` does not advertise it.
   */
  sessionText?: (sessionId: string) => Promise<ReadonlyArray<{ text: string; wrapped: boolean }> | null>;
}

/** `GET …/browser/stream` on either preview route (browserStream.ts). */
const BROWSER_STREAM_ROUTE = /^\/api\/(sessions|desktop-workspaces)\/[^/]+\/browser\/stream$/;

/** Cap a single input POST body so a hostile client cannot exhaust memory. */
const MAX_INPUT_BYTES = 64 * 1024;
/**
 * Cap a single photo upload. A phone transcodes to JPEG at 2048px on its long
 * edge before sending, which lands an order of magnitude under this; the cap is
 * here for the client that does not, not for the one that does.
 */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/**
 * How long an uploaded photo survives.
 *
 * The path handed back is a CONSUMABLE, not a library: the phone puts it in a
 * composer draft the operator sends within seconds. A day is generous for that
 * and short enough that a directory nobody looks at does not become an archive
 * of everything ever photographed at a terminal.
 */
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Ceiling on what the uploads directory may hold, in files and in bytes.
 *
 * The per-request cap bounds ONE upload; nothing bounded the sum, so a client
 * in a loop could fill the operator's disk a legal 10 MB at a time — the TTL
 * only collects what is already a day old, which is no help inside the hour it
 * takes. A hundred photos is far past what the intended use produces (take a
 * picture, send it, forget it) and 200 MB is a bounded, recoverable amount of
 * disk to lose to a misbehaving client.
 */
const MAX_UPLOAD_FILES = 100;
const MAX_UPLOAD_DIR_BYTES = 200 * 1024 * 1024;
/**
 * How many upload bodies may be buffering at once, server-wide.
 *
 * Each in-flight upload holds its whole body in memory up to MAX_UPLOAD_BYTES,
 * so the disk quota above does nothing for RAM: an authenticated client opening
 * requests in parallel costs 10 MB of heap apiece before a single byte is
 * written or refused. Four is comfortably more than one human sending photos
 * from one phone, and caps the exposure at 40 MB.
 */
const MAX_CONCURRENT_UPLOADS = 4;
/** What `/api/config` advertises as `capabilities`. */
const HOST_CAPABILITY_LIST: readonly HostCapability[] = Object.values(HOST_CAPABILITIES);

/** Pairing code lifetime — long enough to walk to the phone, short enough to matter. */
const PAIR_TTL_MS = 10 * 60 * 1000;
/** Wrong-code attempts before the pairing code is burned. */
const PAIR_MAX_ATTEMPTS = 5;
/**
 * Minimum gap between automatic pairing-code regenerations. Without a cooldown,
 * an attacker who can burn codes could force a regeneration loop; with one, a
 * burned code costs the legitimate operator a short wait instead of a restart.
 */
const PAIR_REGEN_COOLDOWN_MS = 30_000;
/** Pairing alphabet: A-Z2-9 minus the visually ambiguous 0/O/1/I. */
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_CODE_LEN = 8;
/**
 * How many attention events the replay window holds. A phone that dropped
 * connection for a coffee break must get everything it missed; a phone that was
 * off overnight gets the most recent window and a `reset` marker rather than an
 * unbounded backlog the daemon paid RAM for all night.
 */
const ATTENTION_CAP = 100;
/** Attention entries older than this are dropped even if the cap allows them. */
const ATTENTION_TTL_MS = 30 * 60 * 1000;
/**
 * Phone channel Inbox (§9) — how many `channel.mention` entries the replay
 * window may hold at once. Mentions are already coalesced to one per channel;
 * this bounds the many-channels case, so mention traffic can never take more
 * than this share of ATTENTION_CAP and push pending approvals out of the ring.
 */
const ATTENTION_MENTION_CAP = 20;
/**
 * #782 — coalescing window for the non-recording transcript nudge. A single
 * turn raises several hook signals in quick succession (activity then stop),
 * and the phone refetches on every nudge, so one-per-second is the floor that
 * keeps a write burst from fanning into one fetch per write.
 */
const TRANSCRIPT_NUDGE_COALESCE_MS = 1000;
/**
 * Coalescing window for the non-recording liveness event. Same 1Hz floor as the
 * nudge and for the same reason: a tool-heavy turn raises one PreToolUse per
 * call, and the header only has to be RIGHT, not instantaneous. Unlike the
 * nudge this window keeps the LATEST state rather than the first — a header is
 * a state, not a "something changed" ping, so collapsing a burst to its head
 * would leave the phone showing the tool that started the burst. Terminal
 * states skip the window entirely (`isTerminalLiveness`).
 */
const AGENT_LIVENESS_COALESCE_MS = 1000;
/**
 * How long a WORKING liveness state stays believable in the `/api/sessions`
 * snapshot. The SSE header is a live channel — it gets a new state whenever one
 * happens — but the list is a poll, and the last state it kept may be the one a
 * pane was in when its agent crashed, lost its hooks, or was killed by a signal
 * no hook reports. Past this age a `busy`/`tool` row is omitted rather than
 * rendered as a pane that has been "running Bash" for an hour.
 *
 * Only the working states expire. `idle` and `awaiting_*` are RESTING states:
 * an agent that stopped an hour ago is still stopped, and aging those out would
 * blank the one part of the list a user is scanning for.
 */
const LIVENESS_SNAPSHOT_STALE_MS = 300_000;
/**
 * How many transcript tails one `/api/sessions` poll may START reading.
 *
 * The reads are off the event loop, but they are still disk: a fleet of forty
 * panes that all rotated their transcripts at once would otherwise fire forty
 * concurrent 256 KB reads on one poll. The panes that miss out are read on the
 * next poll — the field is a summary, and arriving a second late costs nothing.
 */
const MAX_LAST_ASSISTANT_READS_PER_POLL = 8;
/**
 * The desktop sidebar fields on `/api/sessions` and `/api/workspaces`, served
 * stale-while-revalidate. Both routes are polled by every paired device (and
 * `/api/workspaces` by attached remote desktops), so a poll never waits on the
 * desktop once a snapshot exists:
 *   - TTL: a snapshot older than this starts ONE background refresh;
 *   - MAX_STALE: a good snapshot is served up to this age while refreshes
 *     fail transiently (bridge busy, timeout, a failed request) — past it the
 *     fields are omitted. A desktop that is gone drops them at once;
 *   - RETRY: after a failed refresh, how long before the next attempt, so a
 *     failing desktop is not asked on every poll;
 *   - FIRST_PAINT: with no servable snapshot (none yet, or one past MAX_STALE
 *     because nobody polled for a while), polls may wait this long after the
 *     refresh STARTED (a deadline shared by every such poll, not a wait each),
 *     so a phone opening or returning to the Fleet paints with the fields when
 *     the desktop is healthy; a slow desktop costs this once, not per poll.
 */
const DESKTOP_SIDEBAR_TTL_MS = 1000;
const DESKTOP_SIDEBAR_MAX_STALE_MS = 10_000;
const DESKTOP_SIDEBAR_RETRY_MS = 2000;
const DESKTOP_SIDEBAR_FIRST_PAINT_MS = 250;
/** A decision body is two fields; anything larger is not one of ours. */
const MAX_JSON_BODY_BYTES = 8 * 1024;
/**
 * Chat send body cap (contract §3.5): 16,000 UTF-16 units at the 6-byte
 * worst case of a client that escapes every unit as `\uXXXX`, plus the
 * envelope. The unit rule itself is the daemon's, checked after parsing.
 */
const CHAT_SEND_MAX_BODY_BYTES = 96 * 1024;
/** Chat launch body cap: 2,000 units × 6 bytes plus the envelope. */
const CHAT_LAUNCH_MAX_BODY_BYTES = 16 * 1024;
/** Chat cancel body cap: four short strings. */
const CHAT_CANCEL_MAX_BODY_BYTES = 4 * 1024;
/** A transcript row may carry a timestamp slightly before the daemon noted the delivery. */
const CHAT_DELIVERY_SKEW_MS = 5_000;
/** The transcript keeps this many characters of a user row, then an ellipsis (transcript/parseEntry.ts MAX_TEXT_CHARS). */
const CAPPED_ROW_CHARS = 8_000;
/** Same 1 Hz floor as the nudge: a blocked badge must be right, not instant. */
const CHAT_BLOCKED_COALESCE_MS = 1000;
/** Moa card ids remembered until they settle (see `moaCardIds`). */
const MOA_CARD_IDS_MAX = 32;
/**
 * N7 — a bridge watch outlives its last reader by at most this long: four of
 * the client's 30 s stale windows (contract §5.5). A visible chat reads every
 * 10 s, so it never loses its watch.
 */
const CHAT_WATCH_IDLE_MS = 120_000;
const CHAT_WATCH_SWEEP_MS = 30_000;

/**
 * What the app sends by itself, with nobody opening it: a push that starts a
 * Live Activity wakes it to register the new tokens. Not use of the device, or
 * a phone in a drawer would never end (unusedDevices.ts).
 */
const SELF_REGISTRATION_ROUTES: ReadonlySet<string> = new Set([
  '/api/push-registration',
  '/api/live-activity-registration',
]);
/**
 * Ceiling on ONE expanded code block / tool body served to a phone. The desktop
 * reads these over a local pipe; a phone may be on cellular, and a `cat` of a
 * large file is one legitimate transcript entry. Over the cap the response is a
 * head plus `truncated`, never a silent cut.
 *
 * Must stay UNDER the projector's own line-read ceiling (`LINE_READ_BYTES`,
 * 512 KB in readTail.ts) or the branch is unreachable: a body can never exceed
 * the line it was parsed out of, so a cap at or above that limit is a promise
 * the route cannot keep. It was 1 MB and was exactly that dead branch
 * (2-MODEL review).
 */
const MAX_BLOCK_BODY_BYTES = 256 * 1024;
/**
 * Ceiling on ONE image served to a phone by `/turns/image`.
 *
 * Generous next to the block cap because an image is not truncatable: a head is
 * not a smaller picture, it is a corrupt file. Over the cap the route refuses
 * with 413 and the phone shows the filename chip instead, which is the same
 * fallback it already has for every other refusal on this route.
 */
const MAX_TURN_IMAGE_BYTES = 8 * 1024 * 1024;
/**
 * Ceiling on ONE video served to a phone by `/turns/file`.
 *
 * Sixteen times the image cap because the things it exists for — a screen
 * recording, an ffmpeg render an agent just produced — are that much bigger,
 * and like an image a video is not truncatable. The number is only affordable
 * because that route STREAMS: the buffered route could not have carried this
 * cap without holding 128 MB of one request in memory, which is why it keeps
 * the smaller one.
 */
const MAX_TURN_VIDEO_BYTES = 128 * 1024 * 1024;
/**
 * Who the registry records as having answered, for anything resolved over HTTP.
 *
 * This used to be the constant `'web'`, on the reasoning that "the web token is
 * one shared secret held by whoever paired a device, so claiming a user
 * identity here would be a fabrication". That was true when every phone
 * presented the operator's token — and M3 made it false. A device now
 * authenticates as ITSELF, with a credential only it holds and that the
 * operator can revoke on its own, so the id is a fact we have rather than a
 * claim we would be inventing.
 *
 * Keeping the constant meant the one action in this whole surface that writes
 * bytes into somebody's terminal was also the one place the authenticated
 * identity was thrown away: `approvals.json`, the daemon log line, and the 409
 * body all said `web` no matter which phone pressed the key. The roster could
 * not answer "who approved that?" afterwards.
 *
 * The device NAME rides along with the id because the roster is not a permanent
 * record — a revoked device's tombstone is eventually pruned, and the audit
 * trail has to keep making sense after that.
 */
function describePrincipal(principal: WebPrincipal): string {
  if (principal.kind === 'operator') return principal.proxyUser ? `operator (proxy ${principal.proxyUser})` : 'operator';
  return principal.name
    ? `device ${principal.name} (${principal.deviceId})`
    : `device ${principal.deviceId}`;
}
/**
 * Separator inside a device credential (`<deviceId>.<secret>`). A dot because
 * the operator token is a `randomUUID` and contains none, so the two forms are
 * distinguishable without ever having to guess which one was presented.
 */
const DEVICE_CREDENTIAL_SEP = '.';
/**
 * Stream-ticket lifetime (B3).
 *
 * Long enough to open a stream and to survive the browser's own retry, short
 * enough that a ticket recovered from a proxy log or a Referer is worthless by
 * the time anyone reads it. Deliberately NOT the credential's lifetime: the
 * credential has no fixed end, the ticket ends almost immediately.
 */
const STREAM_TICKET_TTL_MS = 120_000;
/** 256 bits of CSPRNG — the reason a plain Map lookup is safe (see resolveStreamTicket). */
const STREAM_TICKET_BYTES = 32;
/**
 * Outstanding tickets held across all devices. Expired entries are pruned
 * first; the cap only bounds memory if an authenticated device asks for
 * tickets in a loop, which no client of ours does.
 */
const MAX_STREAM_TICKETS = 512;

/**
 * How many pane diffs may be collected at once, across the whole daemon.
 *
 * A diff is a `rev-parse`, a config listing, three collection commands, a
 * closing `status` and up to `UNTRACKED_DIFF_LIMIT` more `--no-index` runs —
 * two dozen `git` processes in the worst case, each allowed five seconds and
 * half a megabyte of buffer, with the untracked pass held to
 * `UNTRACKED_TOTAL_BUDGET_MS` overall so the worst case is bounded in TIME as
 * well as in count. The route needs no `--allow-input`, so a phone that
 * retries on every reconnect — or a client that simply polls — is a fork bomb
 * with a Bearer token. Two is chosen to be obviously enough for the intended
 * use (one human, looking at one approval) and obviously not a load: a third
 * concurrent collection is refused with 429 rather than queued, because a
 * queued diff arrives after the human has already decided.
 */
const MAX_CONCURRENT_DIFFS = 2;
/** Live collections, daemon-wide. Module-level: the bound is on `git`, not on a server object. */
let activeDiffs = 0;
/**
 * Collections in flight, keyed by session id, so N requests for the SAME pane
 * cost ONE git run and all get the same answer. This is the common case by far:
 * a phone reconnecting mid-request re-issues it, and the diff is a pure read,
 * so sharing the result is not a cache — the second caller is waiting on the
 * very run it would otherwise have started.
 */
const inFlightDiffs = new Map<string, Promise<SessionDiffResult>>();

/**
 * How long a scanned skill/command catalog stays fresh.
 *
 * The phone asks for this list every time someone types `/`, so without a cache
 * a fast typist turns a directory walk into a poll. Thirty seconds is the
 * trade: a skill file added while the composer is open shows up on the next
 * `/`, and nobody edits `.claude/commands` faster than they notice.
 */
const SKILL_CATALOG_TTL_MS = 30_000;

/**
 * Widest geometry `POST /api/sessions/:id/resize` will forward to a PTY.
 *
 * The session manager floors cols and rows (a zsh SIGBUS guard) but caps
 * neither — it never needed to, because its only caller was a renderer
 * measuring its own pane. A number off the network is different: a PTY is
 * asked to allocate for the geometry it is given, so an unbounded `rows` is a
 * memory-allocation request written as two integers. 1000 is far above any real
 * display and far below anything that costs the daemon.
 */
const MAX_REQUESTED_GEOMETRY = 1000;

/**
 * Narrowest geometry this ROUTE will forward — deliberately far above the
 * session manager's own floor (10 cols, 2 rows).
 *
 * That floor is a crash guard: below ~7 columns an interactive zsh dies inside
 * `zle.so`. It is not a claim that 10 columns is a usable terminal. A pane
 * driven to 10 columns hard-wraps everything it prints, and those bytes are in
 * the ring buffer for good — scrollback does not re-flow, so "the next desk
 * attach fixes it" is true of future output and false of the transcript.
 *
 * A phone in the narrowest orientation still asks for far more than this, so
 * the bound costs no real client anything.
 */
const MIN_REQUESTED_COLS = 40;
const MIN_REQUESTED_ROWS = 8;

/**
 * Least time between two accepted resizes of ONE session.
 *
 * Sized to be invisible to a real client — the phone debounces its own layout
 * passes at 250 ms — and to put a ceiling on what a hostile one can do.
 */
const MIN_RESIZE_INTERVAL_MS = 250;

/** Sessions tracked for rate limiting before the map is swept against the roster. */
const RESIZE_TRACKING_CAP = 256;

/**
 * Trailing debounce before an SSE stream answers an applied resize with fresh
 * geometry. Deliberately LONGER than MIN_RESIZE_INTERVAL_MS: with a shorter
 * window every resize the rate limiter lets through is already spaced far
 * enough apart to defeat the debounce, so a device alternating two geometries
 * would fan one message per accepted resize out to every viewer. Above the
 * limiter's own floor, a storm collapses into one message.
 */
const RESIZE_META_DEBOUNCE_MS = 400;

/**
 * Queued bytes past which a pane stream stops sending live output and, once
 * the viewer's link drains, repaints the viewer from the ring instead
 * (openStream). About three of the largest frames a stream sends (up to
 * ~700 KiB of base64, see the admission cap in handleRequest): past that a
 * fresh snapshot is smaller than the backlog, so a viewer on a slow link
 * catches up sooner and the daemon holds at most this much per viewer. The
 * repaint is the attach's: the screen with its recent scrollback (or the raw
 * window), cut from the ring that kept the bytes not sent. History older than
 * that is not sent again.
 */
export const PANE_STREAM_RESYNC_BYTES = 2 * 1024 * 1024;

/** Minimum spacing between two rendered repaints of one stream; see openStream. */
export const PANE_STREAM_RENDER_INTERVAL_MS = 10_000;

/**
 * Did the caller mention this field at all — as opposed to sending a value the
 * route will go on to reject?
 *
 * The presence question needs its own helper because `in` is the only way to
 * ask it and `in` THROWS on a primitive. `readJsonBody` hands through whatever
 * `JSON.parse` returned, and `123` is valid JSON: a body of exactly `123`
 * reaches a handler as a number, `(body ?? {})` leaves it a number because it
 * is neither null nor undefined, and `'x' in 123` is a `TypeError` raised
 * inside the `req.on('end')` callback — where nothing catches it. That is a
 * one-line request from any paired device that takes the daemon down, so the
 * guard belongs here rather than at each call site that might forget it.
 *
 * Arrays are excluded too: `'0' in ['production']` is true, and an array is
 * never the object shape any of these routes documents.
 */
function statesField(body: unknown, field: string): boolean {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && field in body;
}

/** One side of a requested PTY geometry. */
function isGeometryValue(value: unknown, min: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= MAX_REQUESTED_GEOMETRY
  );
}

interface SseClient {
  res: http.ServerResponse;
  sessionId: string;
  detach: () => void;
  /** Whose stream this is, so a revoke can end exactly that device's. */
  principal: WebPrincipal;
}

/**
 * A short-lived capability to OPEN a stream, and nothing else (B3).
 *
 * It exists because `EventSource` cannot set headers, and a device credential
 * is durable — putting one in a query string would write a permanent secret
 * into history, proxy logs and Referer headers. A ticket is the narrow thing a
 * URL can safely carry: it grants opening a stream, it expires in two minutes,
 * it is bound to one device, and revoking that device destroys it.
 */
interface StreamTicket {
  deviceId: string;
  name?: string;
  expiresAt: number;
}

/** A live `/api/events` subscriber (fleet-wide attention only, no pane bytes). */
interface EventClient {
  res: http.ServerResponse;
  detach: () => void;
  principal: WebPrincipal;
  /** What the client declared it understands (`X-Wmux-Client-Caps`). */
  caps: ClientCaps;
}

/**
 * What a recorded event IS, and the SSE event name it goes out under.
 *
 * `approval` joins the two attention kinds rather than opening a channel of its
 * own: it is the same question ("this pane needs a human") reaching the same
 * clients, and it must inherit the id/replay machinery — an approval raised
 * while the phone was in a tunnel is exactly the event that must survive the
 * reconnect.
 */
type EventKind = 'critical' | 'notify' | 'approval' | 'channel.mention';

/**
 * How much of a human this event is asking for.
 *
 *   act   someone is BLOCKED on a person — an approval was raised, a critical
 *         signal fired. Nothing proceeds until a human acts.
 *   info  FYI — a notification, or the lifecycle echo of an approval that is
 *         already over (resolved, expired, superseded). Worth showing, not
 *         worth waking anyone for.
 *
 * The vocabulary is deliberately two semantic words and NOT a platform's
 * notification taxonomy. 'timeSensitive'/'passive' are Apple's names for
 * Apple's interruption levels; putting them on the wire would make the daemon
 * the place where one client OS's policy is encoded, and the next client
 * (Android channels, a desktop toast, a terminal bell) would either inherit a
 * vocabulary that does not fit it or force a second field. `act`/`info` states
 * the FACT — is a person being waited on — and leaves the mapping to whoever
 * is doing the notifying.
 *
 * Additive: a client that does not know the field loses nothing, and the kind
 * it already switches on still carries the same meaning it always did.
 */
type EventTier = 'act' | 'info';

/**
 * One recorded attention event. `payload` is the flattened wire object
 * (`{sessionId, ...event}`) exactly as it goes out live, so a replay and a live
 * delivery are byte-identical apart from framing.
 */
interface AttentionEntry {
  id: number;
  at: number;
  kind: EventKind;
  /**
   * Server-authoritative urgency. Held beside the payload rather than inside
   * it for the same reason `id` and `epoch` are stamped last: the payload of a
   * `critical`/`notify` event is pane-supplied, and a pane must not be able to
   * declare its own event non-urgent by putting a `tier` key in it.
   */
  tier: EventTier;
  payload: Record<string, unknown>;
}

/**
 * The one place tier is decided. `phase` is only consulted for approvals — the
 * create is the ask, everything after it is the echo of an ask that is done.
 *
 * `critical` is NOT uniformly `act`. The kind names the channel, not the
 * severity: `CRITICAL_PATTERNS` carries two risk levels and the daemon puts
 * both on it, so `DELETE FROM` and `kubectl delete` (`review`) arrive beside
 * `rm -rf` and `terraform destroy` (`critical`). Waking a phone for the first
 * pair at the same urgency as the second is how a person learns to ignore the
 * channel — and it would contradict `hasCriticalRisk`, which already answers
 * "is this the dangerous class?" with review-level excluded.
 *
 * Only the exact literal `'review'` softens the tier. An absent, unknown or
 * malformed `riskLevel` stays `act`: the failure that matters is a destructive
 * action delivered quietly, not an FYI delivered loudly. Note that this field
 * is derived by the daemon from its own pattern table — a pane supplies the
 * LINE, never the classification.
 */
function tierFor(kind: EventKind, payload: Record<string, unknown>): EventTier {
  // A channel.mention fires only for a verified mention of a seated human (§9:
  // a mention into a channel with no human seat is dropped at post time), so
  // there is nothing further in the payload to consult — always act. info is
  // reserved for possible future non-mention echoes.
  if (kind === 'channel.mention') return 'act';
  if (kind === 'notify') return 'info';
  if (kind === 'critical') return payload['riskLevel'] === 'review' ? 'info' : 'act';
  return payload['phase'] === 'create' ? 'act' : 'info';
}

/** A resume position: which server generation, and how far into it. */
interface AttentionCursor {
  epoch: string;
  id: number;
}

export class WebTerminalServer {
  private readonly inputEpoch = crypto.randomUUID();
  private server: http.Server | https.Server | null = null;
  /** Connections from other machines, counted while the bind reaches beyond loopback. */
  private inbound: InboundCounter | null = null;
  private readonly ownAddresses = new OwnAddresses();
  /** Trusted proxy requests refused since start, by reason. */
  private proxyRefusals = new Map<TrustedProxyRefusal, number>();
  private proxyAnnounced = false;
  private token = '';
  private opts: WebTerminalStartOptions | null = null;
  private readonly clients = new Set<SseClient>();
  /** `/api/stream` opens waiting on their first screen (#2125), not yet in `clients`. */
  private readonly pendingStreams = new Set<SseClient>();
  /** Live `/api/events` subscribers — fleet attention, no pane stream attached. */
  private readonly eventClients = new Set<EventClient>();
  /** Whether a paired phone is attached (phonePresence.ts); created on first use. */
  private presenceTracker: PhonePresence | null = null;
  /** The Moa pane id the last `moa` event carried. */
  private lastMoaEventId: string | null = null;
  /**
   * #782 — devices that opened a pane's turn view, keyed by pane. The
   * non-recording transcript nudge is delivered ONLY to these, so a busy pane's
   * 1Hz nudges never fill another device's SSE channel. `operator` is a watcher
   * too (a browser on the operator token can read turns). Values are watcher
   * keys, not principal objects, so the set stays cheap to consult per nudge.
   */
  private readonly transcriptWatchers = new Map<string, Set<string>>();
  /** Files each pane's agent sent with `SendUserFile`, read from its transcript. */
  private readonly sentFiles = new SentFileIndex();
  private readonly workerSteps = new WorkerStepReader();
  /** Per-pane coalescing timers for the non-recording transcript nudge. */
  private readonly transcriptNudgeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Cancels of chat-v2 turns, with their receipts and outcome (the bridge's store covers terminal bindings only). */
  private readonly chatV2Cancels = new ChatV2Cancels({ now: () => this.now(), emit: (event) => this.emitChatCancel(event) });
  /** The chat-v2 host whose pushes nudge phone watchers, subscribed on first use. */
  private chatV2PushHost: ChatV2PhoneHost | null = null;
  private chatV2PushOff: (() => void) | null = null;
  /** The Moa pane's entry → prompt matches (see moaPhoneEvents), for one brain conversation. */
  private moaRowMatches: { key: string; assigned: Map<string, NotedPrompt> } | null = null;
  /** Per-pane coalescing timers for the non-recording liveness event. */
  private readonly livenessTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * #1772 — approval ids published as Moa cards, until they settle. Moa can
   * be switched off (or the HQ change) before a card settles, and the phone
   * that was shown it must still hear it close. Bounded: a pane holds one
   * pending prompt at a time, so a handful is all this ever holds.
   */
  private readonly moaCardIds = new Set<string>();
  /**
   * N3 — the last read-time `chat.blocked` value per pane, as a comparable
   * key ('' = not blocked). Only transitions become live events; the value
   * itself is never served from here, `/turns` recomputes it on every read.
   */
  private readonly chatBlockedState = new Map<string, string>();
  /** Per-pane coalescing timers for the `chat.blocked` recompute. */
  private readonly chatBlockedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * N7 — per pane, per watcher key: when that principal last read the pane's
   * OpenCode conversation successfully. A pane is in this map exactly while
   * this server holds a bridge watch on it.
   */
  private readonly chatWatchReads = new Map<string, Map<string, number>>();
  private chatWatchSweep: ReturnType<typeof setInterval> | null = null;
  private unusedCheck: ReturnType<typeof setInterval> | null = null;
  private servedDay: ServedDay | null = null;
  /** Memory-only, owner-bound launch receipts (contract §6.4). */
  private readonly chatLaunchReceipts = new ChatLaunchReceiptStore();
  /** Latest liveness state per pane, held for the open coalescing window. */
  private readonly phoneGit = new SessionGitController();
  private phoneGitRequests = 0;
  /** Phone Git v1 reads (contract item 5); built on first use. */
  private phoneGitReads?: PhoneGitReads;
  private readonly agentSettingsRequests = new Set<string>();
  private readonly pendingLiveness = new Map<string, AgentLivenessBody>();
  /** `GET /api/search`: the cursor key lives and dies with this server. */
  private readonly searchCursors = createSearchCursorCodec(crypto.randomBytes(32));
  private readonly scrollbackText = new ScrollbackTextCache();
  private readonly scrollbackExtractions = new ScrollbackExtractions();
  private readonly searchAdmission = new SearchAdmission(() => this.now());
  private readonly ownSearchSlots = new SearchSlots();
  /** Last GOOD desktop sidebar snapshot and when it was taken. */
  private desktopSidebarCache: { at: number; value: PhoneSidebarSnapshot } | null = null;
  /** The one background refresh in flight, and when it started. */
  private desktopSidebarInFlight: { promise: Promise<void>; startedAt: number } | null = null;
  /** When the last refresh failed (0 = not since the last success). */
  private desktopSidebarFailedAt = 0;
  /**
   * Bumped by stop(). A refresh started under an older generation may still
   * land after a restart; it must touch neither the cache nor the slot.
   */
  private desktopSidebarGeneration = 0;
  /** The last sidebar drop summary logged (see warnDesktopSidebar). */
  private desktopSidebarLastWarning = '';
  /**
   * Last liveness state seen per pane, for the `/api/sessions` snapshot.
   *
   * DELIBERATE WIDENING (and the reason this map exists at all): until now
   * liveness was watcher-only — it reached a device's SSE channel only for
   * panes whose turn view that device had opened. The list field publishes the
   * same state to any bearer-authenticated device BEFORE it has read any pane,
   * because a fleet list that cannot say which panes are working is a list you
   * have to open every row of to use. What is widened is the STATE only: the
   * tool name never rides along (see `livenessSummary`), so the list still says
   * "working", not what it is working on.
   *
   * Recorded only for sessions the daemon actually knows — see
   * `emitAgentLiveness` — and dropped on delete.
   */
  private readonly latestLiveness = new Map<string, { state: AgentLivenessState; at: number }>();
  /**
   * Memoized `lastAssistantText` per pane, keyed by (path, size, mtime).
   *
   * `/api/sessions` is polled, and re-reading every pane's transcript tail on
   * every poll would put a 256 KB read per pane on a route that answers in
   * microseconds today. The key is the projector's own change signal, so an
   * appended transcript invalidates itself. A null text is cached too —
   * otherwise a pane whose transcript holds no assistant message (a fresh
   * session, a tool-only turn) would be re-read on every single poll.
   */
  private readonly lastAssistantCache = new Map<string, { key: string; text: string | null }>();
  /**
   * Panes whose transcript tail is being read right now.
   *
   * `/api/sessions` may be polled by several devices at once, and a poll that
   * missed the cache starts the read rather than waiting for it — without this
   * set, three phones polling a busy fleet would each start the same read of
   * the same file.
   */
  private readonly lastAssistantReads = new Set<string>();

  /**
   * Attention replay state.
   *
   * The epoch is minted ONCE per instance, in the constructor: a new daemon
   * process gets a new epoch, which is exactly the boundary at which a client's
   * stored cursor stops meaning anything (ids restart at 1). The OS boot id is
   * deliberately NOT used — two daemon restarts inside one boot would share it
   * and a client would silently replay against the wrong id space.
   *
   * The log survives `stop()`/`start()`: restarting the WEB server is not an
   * event-loss boundary, the daemon kept running and kept recording.
   */
  private readonly attentionEpoch = crypto.randomUUID();
  private attentionSeq = 0;
  private attentionLog: AttentionEntry[] = [];
  /**
   * Highest id whose event was LOST (evicted by the cap or the TTL, or dropped
   * by the mention cap) — the replay continuity watermark. A cursor below it
   * missed something and gets a `reset`. Held separately rather than read off
   * the log's oldest entry because a superseded `channel.mention` is removed
   * from the middle of the log without losing anything (its channel's newer
   * mention is still held), and that removal must not look like a gap.
   */
  private attentionLostThrough = 0;

  // Pairing state (single active code per running server).
  private pairCode = '';
  private pairExpiresAt = 0;
  private pairAttempts = 0;
  /**
   * Hostnames this server answers to. A local HTTP server that accepts any
   * `Host` can be reached by a malicious page that rebinds its own domain to
   * this address (DNS rebinding); the token still gates `/api/*`, but the
   * unauthenticated `/api/pair` route would be reachable and its code burnable.
   */
  private allowedHosts = new Set<string>();
  /** When the current pairing code was minted (throttles regeneration). */
  private pairRegeneratedAt = 0;
  /**
   * The name the operator gave the device they are pairing RIGHT NOW (§3:
   * naming happens before the code is minted, because a roster of UUIDs cannot
   * be operated). Survives an automatic code regeneration — a burned code does
   * not change who the operator was trying to pair — and is cleared the moment
   * a code is successfully redeemed, so the next device cannot inherit it.
   */
  private pendingDeviceName: string | undefined;
  /**
   * Input grant for the device the CURRENT code will register.
   *
   * Taken at the same moment as the name and for the same reason: this is the
   * only point where a human is present to say what the device is FOR. The
   * phone types a code and nothing else, so if the answer is not captured here
   * there is no later moment to capture it in.
   *
   * When nobody states a grant, this falls back to the SERVER's `--allow-input`
   * (see `defaultPendingGrant`). That is not a weaker default, it is the only
   * one that keeps headless hosts working: `wmux web --allow-input` on a box
   * with no GUI mints its pairing code from `start()`, with no operator present
   * to tick anything, and the roster UI that could grant input afterwards does
   * not exist there. Defaulting those to read-only would make every device
   * paired from a terminal permanently mute with no way to fix it — a
   * regression against the behaviour this whole feature is narrowing.
   *
   * A caller that DOES state a grant always wins, which is how the GUI's
   * unticked checkbox still means read-only on an input-enabled server.
   */
  private pendingDeviceAllowInput = false;
  /**
   * DEVICE_GRANT_CREATE_WORKSPACE for the device the CURRENT code will
   * register. Decided by the operator at pairStart (the computer card only,
   * and only when asked for), never by the redeeming request: its kind header
   * is caller-written. Held, replaced and cleared with the name and grant above.
   */
  private pendingDeviceCanCreateWorkspace = false;
  /**
   * Which card the pending name and grant belong to. Held, replaced and
   * cleared together with them, so a re-mint on expiry or a burned attempt
   * budget can never carry the phone card's name onto a computer link (or the
   * other way round). Absent exactly when `pendingDeviceName` is.
   */
  private pendingPairFlow: PairFlow | undefined;
  /**
   * Bumped whenever the code slot changes hands (a mint or a burn). A
   * redemption records it before its await, so a slot re-minted meanwhile —
   * the other card starting — is never burned or restored by the request
   * that belonged to the old code.
   */
  private pairGeneration = 0;

  /**
   * The grant a pairing code carries when nobody said. Typing `--allow-input`
   * IS the operator's decision on a host where there is nowhere else to make
   * one; this reads it rather than inventing a stricter answer they cannot act
   * on.
   */
  private defaultPendingGrant(): boolean {
    return this.opts?.allowInput === true;
  }
  /**
   * Outstanding stream tickets, keyed by the ticket itself (B3).
   *
   * In memory only and cleared on stop(): a ticket is a capability to open a
   * stream against THIS running server, so there is nothing to carry across a
   * restart — the client asks for another one, which costs it one request.
   */
  private readonly streamResponses = new StreamResponseLimits();
  /** The phone's live browser streams (browserStream.ts). */
  private readonly browserStreams = new BrowserStreamRegistry((message) => this.deps.log('info', `[web] ${message}`));

  private readonly streamTickets = new Map<string, StreamTicket>();
  /** Bot-file downloads open per caller (`operator` or a device id). */
  private readonly roomFileStreams = new Map<string, number>();

  // Bound so on()/off() reference the SAME listener across start()/stop().
  private readonly onSessionCritical = (payload: { sessionId: string; event?: unknown }): void =>
    this.broadcastEvent('critical', payload);
  private readonly onSessionNotification = (payload: { sessionId: string; event?: unknown }): void =>
    this.broadcastEvent('notify', payload);
  private readonly onApprovalEvent = (e: ApprovalEvent): void => this.publishApproval(e);

  /**
   * Phone channel Inbox (§9) — the human-mention promotion listener. Raises a
   * mention the service verified at post time as a recorded `channel.mention`
   * attention event; publish() stamps id/epoch/tier last, so only the content
   * fields are carried here.
   */
  private readonly onChannelMention = (n: ChannelMentionNotification): void => {
    this.publish('channel.mention', {
      channelId: n.channelId,
      seq: n.seq,
      fromMemberName: n.fromMemberName,
      text: n.text,
      postedAt: n.postedAt,
    });
  };
  /**
   * The registry hands back an unsubscribe closure rather than taking off() —
   * so unlike the sessionManager listeners this one is held, not re-derived.
   * Non-null exactly while the server is running.
   */
  private approvalUnsub: (() => void) | null = null;
  /** §9 — channels seam's mention subscription; same restart hygiene as above. */
  private channelMentionUnsub: (() => void) | null = null;

  // Static assets, loaded once on start and cached in memory (all small).
  private terminalHtml: Buffer | null = null;
  /** Full CSP for the HTML page, with per-build inline-script hashes. */
  private manifest: Buffer | null = null;
  private serviceWorker: Buffer | null = null;
  private icon: Buffer | null = null;
  /**
   * The browser app page (`/app`, opt-in): the desktop renderer's components,
   * built by vite.web.config.ts. Its own policy, derived from its own bytes the
   * same way `csp` is — the two pages inline different scripts.
   */
  private appHtml: Buffer | null = null;
  private appCsp: string = buildWebCsp(null);
  /** `/app/assets/<name>` → font bytes. Exact names from the build, so no path is ever joined from a request. */
  private appFonts = new Map<string, Buffer>();
  /**
   * The CSP for the assets currently loaded. Initialized to the asset-less
   * policy (`script-src 'none'`) so a request that somehow arrives before
   * `loadAssets()` is served the locked-down header, never a permissive one.
   */
  private csp: string = buildWebCsp(null);

  /** Lazily-built git runner for `/api/sessions/:id/diff` (see that handler). */
  private git: GitRunner | null = null;

  /**
   * Skill/command catalogs already scanned, keyed by the directory scanned.
   * Keyed by cwd rather than by session id because the catalog is a property of
   * the directory: two panes in the same repo share one answer.
   *
   * Per server, like `lastResizeAt` and unlike the diff concurrency counter:
   * this bounds disk reads for sessions THIS server can see, and a test that
   * starts two servers must not have one inherit the other's cache.
   */
  private skillCatalogCache = new Map<string, { at: number; entries: SkillCatalogEntry[] }>();

  /**
   * When each session was last resized through `/api/sessions/:id/resize`.
   *
   * Per server rather than module-level, unlike the diff concurrency counter:
   * that one bounds `git` (a machine-wide resource), this one bounds SIGWINCH
   * to sessions this server can see, and a test that starts two servers must
   * not have one inherit the other's history.
   */
  private lastResizeAt = new Map<string, number>();

  /**
   * Upload bodies currently buffering in memory. Bounded by
   * `MAX_CONCURRENT_UPLOADS` — see that constant for why the disk quota does
   * not cover this.
   */
  private inFlightUploads = 0;

  /**
   * When an authenticated `/api/*` call last landed here (#1316).
   *
   * The daemon's idle-shutdown clock used to be anchored to the CONTROL PIPE
   * alone (`DaemonPipeServer.getLastDisconnectAt`), on the assumption that a
   * daemon with no desktop client attached and no live PTY is a daemon nobody
   * is using. A phone breaks that assumption: it holds no pipe connection at
   * all, so a person answering approvals and reading panes from
   * `wmux-ios` for an hour looked exactly like an abandoned daemon, and the
   * five-minute idle timer took the server out from under them.
   *
   * Stamped for EVERY authenticated route — not just the ones that change
   * something — because polling `/api/approvals` or `/api/workspaces` is what
   * a phone in someone's hand actually does. Unauthenticated traffic is
   * deliberately excluded: `/api/pair` and the static shell are reachable by
   * anything that can open the port, and "a stranger can keep my daemon alive"
   * is not a property worth having.
   *
   * This is a TIMESTAMP, not a connection count, and that is the whole scope
   * of the fix: an SSE viewer that sits silent still does NOT hold the daemon
   * up, which is the decision already recorded beside `pendingApprovals` in
   * the daemon's `onIdleCheck`. It does not have to — a phone watching a live
   * pane is watching a live PTY, and `sessions` already covers that case.
   */
  private lastApiActivityAt: number | null = null;

  /**
   * Newest authenticated-request timestamp, or `null` if none has arrived.
   *
   * Read by the daemon's `onIdleCheck` and folded into the same idle anchor as
   * the pipe's `lastDisconnectAt` — see `src/daemon/index.ts`.
   */
  getLastActivityAt(): number | null {
    return this.lastApiActivityAt;
  }

  constructor(private readonly deps: WebTerminalServerDeps) {}

  get isRunning(): boolean {
    return this.server !== null;
  }

  /**
   * #783 — whether a permission gate raised right now could actually be
   * ANSWERED. `POST /api/approvals/:id` refuses an `awaiting_permission` record
   * without `--allow-input` (approving a tool runs it), so a read-only server —
   * which is the default — raises a card nobody can resolve, and the agent
   * waits out the full gate deadline for nothing. The daemon checks this before
   * arming, so the two conditions can never drift apart. Deliberately NOT
   * `status()`: that mints pairing codes as a side effect and would run on
   * every tool call.
   */
  get canResolveGates(): boolean {
    return this.server !== null && this.opts?.allowInput === true;
  }

  /**
   * #3846 — whether someone could answer a permission gate raised right now,
   * by the grant `POST /api/approvals/:id` checks for one (mayInput): a live
   * stream whose caller holds it, or a paired, unrevoked device that holds it,
   * connected or not (a phone answers from a push). canResolveGates says a
   * gate can be answered at all; this says somebody is there to answer it.
   * A roster this server cannot read counts as an answerer, so the gate waits
   * as it did before.
   */
  get hasGateAnswerer(): boolean {
    if (!this.canResolveGates) return false;
    for (const streams of [this.clients, this.pendingStreams, this.eventClients] as Iterable<{ res: http.ServerResponse; principal: WebPrincipal }>[]) {
      // A stream whose response already ended (closing, or waiting on its
      // first screen after the caller left) has nobody behind it.
      for (const stream of streams) {
        if (!stream.res.destroyed && !stream.res.writableEnded && this.mayInput(stream.principal)) return true;
      }
    }
    const list = this.deps.devices?.list;
    if (!list) return true;
    return list.call(this.deps.devices).some((d) => d.revokedAt === undefined && d.allowInput);
  }

  /** Daemon-internal live state for safe option-only reconfiguration. */
  get currentStartState(): {
    tls: WebTlsConfig | undefined;
    tailscale: boolean;
    host: string;
    token: string;
    allowInput: boolean;
    allowUpload: boolean;
    allowTranscript: boolean;
    allowDangerousLaunch: boolean;
    allowGitWrite: boolean;
    allowPlaintextInput: boolean;
    gitWriteLogin?: string;
    inlineImages: boolean;
  } | undefined {
    if (!this.server || !this.opts) return undefined;
    return {
      tls: this.opts.tls ? { ...this.opts.tls } : undefined,
      tailscale: this.opts.tailscale === true,
      host: this.opts.host,
      token: this.token,
      // What a start that inherits unsent grants keeps (resolveWebStartGrants).
      allowInput: this.opts.allowInput === true,
      allowUpload: this.opts.allowUpload === true,
      allowTranscript: this.opts.allowTranscript === true,
      allowDangerousLaunch: this.opts.allowDangerousLaunch === true,
      allowGitWrite: this.opts.allowGitWrite === true,
      allowPlaintextInput: this.opts.allowPlaintextInput === true,
      ...(this.opts.gitWriteLogin ? { gitWriteLogin: this.opts.gitWriteLogin } : {}),
      inlineImages: this.opts.inlineImages !== false,
    };
  }

  /**
   * Start (or restart) the web server. A running server is stopped first so a
   * second `wmux web --allow-input` cleanly re-applies options.
   *
   * The web token is minted fresh unless the caller supplies one to reuse
   * (`options.token`, #596) — see the field doc for why that seam is
   * daemon-internal only. The pairing code always rotates: it is single-use
   * and short-lived by design, so carrying one across a restart would only
   * hand the phone an already-burned code.
   */
  async start(options: WebTerminalStartOptions): Promise<WebTerminalInfo> {
    // Before anything is built or stopped: a refused start leaves a running
    // server exactly as it was.
    const plaintextRefusal = plaintextNetworkInputRefusal({
      host: options.host,
      tls: options.tls,
      allowInput: options.allowInput,
      allowPlaintextInput: options.allowPlaintextInput === true,
    });
    if (plaintextRefusal) throw new Error(plaintextRefusal);
    // Build the transport before taking an existing listener down. Invalid,
    // unreadable or mismatched PEM files are configuration errors, not a
    // reason to interrupt a server that is already working.
    const server = createTransportServer(options, (req, res) => {
      // Never let a handler error escape into the daemon event loop.
      try {
        this.handle(req, res);
      } catch (err) {
        this.failRequest(res, err);
      }
    });

    if (this.server) {
      await this.stop();
    }
    this.loadAssets();
    this.token = options.token || crypto.randomUUID();
    this.opts = options;
    this.pendingDeviceName = undefined;
    this.pendingPairFlow = undefined;
    // AFTER `this.opts` is set — the default reads the flag from it.
    this.pendingDeviceAllowInput = this.defaultPendingGrant();
    this.pendingDeviceCanCreateWorkspace = false;
    this.generatePairCode();

    // A malformed request or a client that drops mid-handshake must not crash
    // the daemon. Log and move on.
    server.on('clientError', (_err, socket) => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('error', onError);
        server.removeListener('listening', onListening);
        if (server.listening) server.close();
        this.opts = null;
        this.token = '';
        this.pairCode = '';
        this.pairExpiresAt = 0;
        this.pairAttempts = 0;
        this.pendingDeviceName = undefined;
        this.pendingPairFlow = undefined;
        this.pendingDeviceAllowInput = false;
        this.pendingDeviceCanCreateWorkspace = false;
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(options.port, options.host);
      } catch (err) {
        onError(err as NodeJS.ErrnoException);
      }
    });

    // Bind failures are returned to the caller by the temporary listener
    // above. Log only errors from an established server here, so one failed
    // start does not produce two indistinguishable daemon log entries.
    server.on('error', (err) => {
      this.deps.log('error', `[web] server error: ${errMsg(err)}`);
    });

    this.server = server;
    // "Another PC reached this one": only an exposed bind can be reached from
    // elsewhere, and only an authenticated request counts (see the route
    // handler's authenticate()), so a LAN scanner's bare connect does not.
    this.inbound = isLoopbackHost(options.host) ? null : new InboundCounter();
    this.proxyRefusals = new Map();

    // Tee fleet-wide attention signals into EVERY connected SSE client — a
    // viewer watching pane A must still hear that pane B needs an answer.
    // Attached only AFTER the listen succeeded (a failed bind must not leak
    // listeners stop() would never remove) and removed in stop() so restarts
    // rotate cleanly.
    this.deps.sessionManager.on('session:critical', this.onSessionCritical);
    this.deps.sessionManager.on('session:notification', this.onSessionNotification);
    // Approval lifecycle rides the same channel; same attach point, same
    // restart hygiene (unsubscribed in stop(), so a restart never doubles up).
    this.approvalUnsub = this.deps.approvals?.onEvent(this.onApprovalEvent) ?? null;
    // §9 — channel.mention rides the same recorded channel; same attach point,
    // same restart hygiene (unsubscribed in stop(), so a restart never doubles up).
    this.channelMentionUnsub = this.deps.channels?.onMention(this.onChannelMention) ?? null;

    // Record the ACTUAL bound port so status()/urls report it even when the
    // caller requested port 0 (ephemeral — used by the unit tests for a
    // hermetic bind that never collides).
    const addr = server.address();
    if (addr && typeof addr === 'object') this.opts.port = addr.port;

    // Host allowlist: loopback names always (the PWA's own origin), plus every
    // concrete address we actually serve on, so a phone hitting the LAN /
    // tailnet IP is accepted while a rebound attacker domain is not.
    this.allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    if (options.host === '0.0.0.0' || options.host === '::') {
      for (const ip of collectIpv4()) this.allowedHosts.add(ip);
    }
    this.allowedHosts.add(options.host);
    // An IPv6 bind arrives in the Host header bracketed (`[fd00::5]:7681`),
    // which is the form the guard normalizes to — allow both spellings.
    if (options.host.includes(':') && !options.host.startsWith('[')) {
      this.allowedHosts.add(`[${options.host}]`.toLowerCase());
    }
    // Operator-supplied extra hostnames (e.g. the machine's MagicDNS name when
    // `tailscale serve` fronts the loopback bind and forwards Host verbatim).
    for (const extra of options.allowedHosts ?? []) {
      const name = extra.trim().toLowerCase();
      if (name) this.allowedHosts.add(name);
    }

    // Boot-time sweep. There is no timer, so this and the pre-write sweep are
    // the only two moments expired photos go away — and a daemon restart is
    // exactly when a directory left behind by yesterday's session gets seen.
    if (this.deps.uploadsDir) pruneUploads(this.deps.uploadsDir, this.now());

    this.deps.log(
      'info',
      `[web] ${options.tls ? 'HTTPS' : 'HTTP'} listening on ${this.opts.host}:${this.opts.port} (input ${options.allowInput ? 'ENABLED' : 'read-only'}, uploads ${options.allowUpload ? 'ENABLED' : 'off'}${options.allowDangerousLaunch ? ', dangerous chat launch ENABLED' : ''}${options.allowGitWrite ? ', git write ENABLED' : ''})`,
    );
    // N7 — the bridge's OpenCode watches poll the plugin once a second, so a
    // watch nobody reads any more has to end on its own. Unref'd: this timer
    // must never be what keeps the daemon alive.
    this.chatWatchSweep = setInterval(() => this.sweepChatWatches(), CHAT_WATCH_SWEEP_MS);
    this.chatWatchSweep.unref?.();
    this.servedDay = new ServedDay(this.now());
    this.unusedCheck = setInterval(() => this.checkUnusedDevices(), UNUSED_CHECK_MS);
    this.unusedCheck.unref?.();
    // A device seen shortly before a restart is still attached for the rest of its window.
    this.presence.start();
    return this.status();
  }

  /** Stop the server, end every SSE stream, and drop all bridge listeners. */
  async stop(opts: { shutdown?: boolean } = {}): Promise<{ stopped: boolean }> {
    if (!this.server) return { stopped: false };

    this.deps.sessionManager.off('session:critical', this.onSessionCritical);
    this.deps.sessionManager.off('session:notification', this.onSessionNotification);
    this.approvalUnsub?.();
    this.approvalUnsub = null;
    this.channelMentionUnsub?.();
    this.channelMentionUnsub = null;
    this.pairCode = '';
    this.pairExpiresAt = 0;
    this.pairAttempts = 0;
    this.pendingDeviceName = undefined;
    this.pendingPairFlow = undefined;
    this.pendingDeviceAllowInput = false;
    this.pendingDeviceCanCreateWorkspace = false;
    // Capabilities against a server that is going away. Nothing to preserve.
    this.streamTickets.clear();

    for (const client of this.clients) {
      try {
        client.detach();
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();

    // The attention log and epoch deliberately survive: a client that reconnects
    // after a web-server restart still has a valid cursor into the same daemon.
    for (const client of this.eventClients) {
      try {
        client.detach();
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    this.eventClients.clear();
    this.browserStreams.stopAll();
    this.presence.stop();
    // #782 — clear pending non-recording nudge timers and the watcher set; the
    // SSE clients they would reach are gone, and a fresh start() re-arms nothing
    // stale (a device re-opens its panes and re-registers as it reads them).
    for (const timer of this.transcriptNudgeTimers.values()) clearTimeout(timer);
    this.transcriptNudgeTimers.clear();
    for (const timer of this.livenessTimers.values()) clearTimeout(timer);
    this.livenessTimers.clear();
    this.pendingLiveness.clear();
    this.transcriptWatchers.clear();
    // Chat: no reader survives the stop, so every bridge watch this server
    // opened ends here rather than polling the plugin until the next start.
    if (this.chatWatchSweep) clearInterval(this.chatWatchSweep);
    this.chatWatchSweep = null;
    if (this.unusedCheck) clearInterval(this.unusedCheck);
    this.unusedCheck = null;
    this.chatV2PushOff?.();
    this.chatV2PushOff = null;
    this.chatV2PushHost = null;
    this.chatV2Cancels.dispose();
    const chat = this.deps.chat?.() ?? null;
    for (const id of this.chatWatchReads.keys()) {
      try {
        chat?.unwatch(id);
      } catch (err) {
        this.deps.log('warn', `[web] chat unwatch failed for ${id}: ${errMsg(err)}`);
      }
    }
    this.chatWatchReads.clear();
    for (const timer of this.chatBlockedTimers.values()) clearTimeout(timer);
    this.chatBlockedTimers.clear();
    this.chatBlockedState.clear();
    this.moaCardIds.clear();
    // A restarted server asks the desktop afresh rather than serving a
    // snapshot (or a remembered miss) from before the stop, and a refresh
    // still in flight from before it lands in a dead generation.
    this.desktopSidebarGeneration += 1;
    this.desktopSidebarCache = null;
    this.desktopSidebarInFlight = null;
    this.desktopSidebarFailedAt = 0;

    const server = this.server;
    this.server = null;
    this.opts = null;
    this.token = '';
    // A policy change restarts the server: nothing a phone queued under the
    // old one may be typed. The desktop never queues. A daemon shutdown is a
    // restart, not a revocation, and reads as one.
    this.dropChatQueue((owner) => owner !== 'desktop', opts.shutdown ? 'daemon-restart' : 'authorization-revoked');

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // close() only fires once every keep-alive socket (SSE streams) drains;
      // force them shut. closeAllConnections is Node 18.2+; guard for older types.
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    });
    this.deps.log('info', '[web] stopped');
    return { stopped: true };
  }

  /**
   * Mint a fresh pairing code on operator request.
   *
   * The lazy regeneration in `handlePair` is deliberately rate-limited because
   * it is reachable by whoever can hit the port. This path is different: it is
   * an authenticated control-plane call from the GUI, i.e. the operator asking
   * in person, so it mints immediately. Without it, a consumed or expired code
   * left no way to pair a second device short of restarting the server.
   */
  refreshPairCode(): WebTerminalInfo {
    if (!this.server) return { running: false };
    this.generatePairCode();
    return this.status();
  }

  /**
   * `daemon.web.pairStart {name}` — name the device, THEN mint its code (§3).
   *
   * Separate from `refreshPairCode` rather than a parameter on it because the
   * two answer different questions. `refreshPairCode` is "the code went stale,
   * give me another for whatever I was already doing"; this is "I am about to
   * pair THIS device", which is the only moment a human is present to say what
   * to call it, and the only moment the transport is worth refusing over.
   *
   * The transport check is deliberately made here as well as at redemption:
   * failing at redemption alone means the operator reads a code off the GUI,
   * walks to the phone, types it, and only then learns the server would never
   * have minted anything.
   */
  startPairing(
    params: { name?: string; allowInput?: boolean; flow?: PairFlow; grantCreateWorkspace?: boolean } = {},
  ): WebPairStartResult {
    if (!this.server) return { ok: false, error: 'the web server is not running — start it first' };
    // Same refusal as /api/pair, said before the operator reads a code that cannot be redeemed.
    if (!this.deps.devices) return { ok: false, error: 'pairing is unavailable — the device roster could not be loaded; check the daemon log' };
    const refusal = this.mintRefusal();
    if (refusal) return { ok: false, error: refusal };
    // A caller that predates flows is the phone card, which is all there was.
    const flow: PairFlow = params.flow === 'computer' ? 'computer' : 'phone';
    // One code slot, two cards. Refuse BEFORE minting: minting first would
    // rotate the code under the other card's QR or link on every refused
    // click. The operator ends the other pairing explicitly (`cancelPairing`).
    if (this.pendingPairFlow !== undefined && this.pendingPairFlow !== flow && this.pairIsLive()) {
      return {
        ok: false,
        reason: 'busy',
        error: 'another pairing is in progress — cancel it first',
      };
    }
    const label = typeof params.name === 'string' ? params.name.trim() : '';
    this.generatePairCode();
    this.pendingDeviceName = label || undefined;
    this.pendingPairFlow = label ? flow : undefined;
    // `??`, not `===`: an omitted grant inherits the server's, an explicit
    // `false` stays false. Collapsing those two would either mute the GUI's
    // unticked box or mute every headless pairing.
    this.pendingDeviceAllowInput = params.allowInput ?? this.defaultPendingGrant();
    // A phone never gets it, whatever the caller asked for; and a nameless
    // pairing has no flow to hold it.
    this.pendingDeviceCanCreateWorkspace = !!label && flow === 'computer' && params.grantCreateWorkspace === true;
    return { ok: true, code: this.pairCode, expiresAt: this.pairExpiresAt };
  }

  /**
   * `daemon.web.pairCancel` — end the pairing in progress, whichever card
   * started it. Burns the code with its name, grant and flow, so nothing the
   * operator was about to hand out survives the cancel.
   */
  cancelPairing(): WebTerminalInfo {
    if (!this.server) return { running: false };
    this.burnPairCode();
    return this.status();
  }

  /** Whether a named pairing is still redeemable (a live code with a name). */
  private pairIsLive(): boolean {
    return this.pendingDeviceName !== undefined && this.pairCode !== '' && Date.now() <= this.pairExpiresAt;
  }

  /**
   * Devices holding a live stream right now. One half of "active now": a
   * stream is opened with a ticket and never re-authenticates, so a phone
   * watching a pane for an hour has a stale `lastSeenAt` while plainly present.
   */
  liveDeviceIds(): Set<string> {
    const ids = new Set<string>();
    for (const client of this.clients) {
      if (client.principal.kind === 'device') ids.add(client.principal.deviceId);
    }
    for (const client of this.eventClients) {
      if (client.principal.kind === 'device') ids.add(client.principal.deviceId);
    }
    return ids;
  }

  /**
   * Every device on any kind of stream. Wider than `liveDeviceIds`: it also
   * has browser streams and streams still preparing their first screen.
   */
  private streamingDeviceIds(): Set<string> {
    const ids = this.liveDeviceIds();
    for (const client of this.pendingStreams) {
      if (client.principal.kind === 'device') ids.add(client.principal.deviceId);
    }
    for (const id of this.browserStreams.deviceIds()) ids.add(id);
    return ids;
  }

  /**
   * Runs every UNUSED_CHECK_MS while the server serves. Counting, ending and
   * the write are one step in the store; the ended devices' tickets and
   * streams go right after it, as on a revoke. No request can run in between.
   */
  private checkUnusedDevices(): void {
    const devices = this.deps.devices;
    if (!devices?.checkUnused || !this.servedDay) return;
    try {
      const ended = devices.checkUnused(this.streamingDeviceIds(), this.servedDay.check(this.now()));
      for (const deviceId of ended) this.disconnectDevice(deviceId);
    } catch (err) {
      this.deps.log('warn', `[web] unused device check failed: ${errMsg(err)}`);
    }
  }

  /**
   * Which panes each device is watching right now, by pty session id.
   * Device principals only (the operator's own streams are not a "phone"),
   * deduplicated per device. A device with no pane stream is absent.
   */
  liveSessionsByDevice(): Map<string, string[]> {
    const byDevice = new Map<string, Set<string>>();
    for (const client of this.clients) {
      if (client.principal.kind !== 'device') continue;
      const ids = byDevice.get(client.principal.deviceId) ?? new Set<string>();
      ids.add(client.sessionId);
      byDevice.set(client.principal.deviceId, ids);
    }
    return new Map([...byDevice].map(([deviceId, ids]) => [deviceId, [...ids]]));
  }

  /**
   * End every live SSE stream held by one device, right now.
   *
   * This is the teardown half of revocation (§5), and it is a METHOD rather
   * than a listener on the store so the ordering is visible at the call site:
   * `daemon.web.deviceRevoke` persists first, checks the write succeeded, and
   * only then calls this. A device the operator believes is gone must not be
   * watching panes until its next reconnect, and a stream that outlives the
   * roster entry is exactly that.
   *
   * Returns how many connections were closed, so the RPC can report it. The
   * operator's own streams and every other device's are untouched.
   */
  disconnectDevice(deviceId: string): number {
    if (!deviceId) return 0;
    const isTarget = (p: WebPrincipal): boolean => p.kind === 'device' && p.deviceId === deviceId;
    // Outstanding tickets die with the device (B3). Closing the streams alone
    // would leave a revoked phone holding a capability that reopens one for up
    // to the ticket TTL — a revocation with a two-minute hole in it.
    for (const [ticket, held] of [...this.streamTickets]) {
      if (held.deviceId === deviceId) this.streamTickets.delete(ticket);
    }
    let closed = 0;
    // A stream still building its first screen (#2125) holds no listeners yet,
    // but it must not survive the revocation to attach once the parse lands.
    for (const client of [...this.clients, ...this.pendingStreams]) {
      if (!isTarget(client.principal)) continue;
      this.clients.delete(client);
      this.pendingStreams.delete(client);
      closed += 1;
      try {
        client.detach();
        client.res.end();
      } catch {
        /* socket already gone — the end state we wanted either way */
      }
    }
    for (const client of [...this.eventClients]) {
      if (!isTarget(client.principal)) continue;
      this.eventClients.delete(client);
      closed += 1;
      try {
        client.detach();
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    closed += this.browserStreams.closeDevice(deviceId);
    if (closed > 0) {
      this.deps.log('info', `[web] revoked device ${deviceId}: closed ${closed} live stream(s)`);
    }
    // Revoke and a withdrawn input grant both land here: the device's queued
    // chat messages go with its streams, before any of them could be typed.
    this.dropChatQueue((owner) => owner === `device:${deviceId}`, 'authorization-revoked');
    // A revoked device no longer keeps the computer awake.
    this.presence.update();
    return closed;
  }

  /** Whether a paired phone is attached now (phonePresence.ts). */
  phoneAttached(): boolean {
    return this.presence.isAttached;
  }

  private get presence(): PhonePresence {
    this.presenceTracker ??= new PhonePresence({
      devices: () => (this.server ? this.deps.devices?.presenceDevices?.() ?? [] : []),
      liveDeviceIds: () => this.liveDeviceIds(),
      now: () => this.now(),
      onChange: (attached) => {
        this.deps.log('info', `[web] paired phone ${attached ? 'attached' : 'detached'}`);
        this.availableDesktop()?.notifyPhonePresence(attached);
      },
    });
    return this.presenceTracker;
  }

  private dropChatQueue(match: (owner: ChatOwner) => boolean, reason: 'authorization-revoked' | 'daemon-restart'): void {
    try {
      this.deps.chat?.()?.dropQueue?.(match, reason);
    } catch (err) {
      this.deps.log('warn', `[web] chat queue drop failed: ${errMsg(err)}`);
    }
  }

  /**
   * `POST /api/stream-ticket` — trade a device credential (header, as always)
   * for a short-lived capability that MAY ride a query string.
   *
   * Devices only. The operator token already opens a stream with `?token=`, and
   * handing the operator a second way in would grow this into a parallel auth
   * system for no gain — the ticket exists solely because `EventSource` cannot
   * set headers, and the native app (URLSession sets headers on a streaming
   * request freely) will never need one either.
   */
  private issueStreamTicket(principal: WebPrincipal): { ticket: string; expiresAt: number } | null {
    if (principal.kind !== 'device') return null;
    this.pruneStreamTickets();
    const ticket = crypto.randomBytes(STREAM_TICKET_BYTES).toString('base64url');
    const expiresAt = Date.now() + STREAM_TICKET_TTL_MS;
    this.streamTickets.set(ticket, {
      deviceId: principal.deviceId,
      ...(principal.name ? { name: principal.name } : {}),
      expiresAt,
    });
    return { ticket, expiresAt };
  }

  /**
   * Turn a presented ticket back into the device that asked for it, or `null`.
   *
   * A plain Map lookup, deliberately: the ticket is 256 bits of CSPRNG with a
   * two-minute life, so the only thing a timing difference could reveal is
   * whether a key the caller already chose exists — and finding one by guessing
   * is 2^256 work inside a 120-second window. There is no stored secret to
   * compare against here, which is the whole difference between a capability
   * and a credential.
   *
   * NOT single-use. `EventSource` retries the SAME url on its own, so burning
   * the ticket on first use would turn every ordinary reconnect into a
   * permanent failure with no way for the page to notice or recover.
   */
  private resolveStreamTicket(raw: string | null): WebPrincipal | null {
    if (!raw) return null;
    const held = this.streamTickets.get(raw);
    if (!held) return null;
    if (Date.now() > held.expiresAt) {
      this.streamTickets.delete(raw);
      return null;
    }
    // `allowInput: false`, ALWAYS — a stream ticket is a read capability, not a
    // credential. It is handed out for the two SSE routes because EventSource
    // cannot set headers, it lives two minutes, and it is not re-checked against
    // the roster while it does. Baking a grant into it would mean an input
    // permission that survives the operator taking it away, on the one object
    // here that is deliberately not revalidated. Nothing behind a ticket writes
    // today; this keeps that true if a future route forgets.
    return {
      kind: 'device',
      deviceId: held.deviceId,
      ...(held.name ? { name: held.name } : {}),
      allowInput: false,
    };
  }

  /** Drop expired tickets, then the oldest if the cap is still exceeded. */
  private pruneStreamTickets(): void {
    const now = Date.now();
    for (const [ticket, held] of [...this.streamTickets]) {
      if (now > held.expiresAt) this.streamTickets.delete(ticket);
    }
    if (this.streamTickets.size < MAX_STREAM_TICKETS) return;
    const byAge = [...this.streamTickets].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    const excess = this.streamTickets.size - MAX_STREAM_TICKETS + 1;
    for (let i = 0; i < excess && i < byAge.length; i++) this.streamTickets.delete(byAge[i][0]);
  }

  /**
   * Why a durable device secret must not be minted over this transport, or
   * `null` when it may be.
   *
   * The shared operator token was survivable in cleartext partly because it
   * died on restart; #599 made it durable and M3 makes the per-device one
   * durable too, so `--expose` without a TLS front now means handing a
   * long-lived secret to anything on the LAN. Loopback is fine (nothing
   * off-machine reaches it). A host the operator listed with `--allow-host` is
   * fine because `tailscale serve` fronts a loopback bind. A native TLS
   * listener is also fine because the listener type — unlike a Host header —
   * is server-controlled evidence that the handover was encrypted.
   *
   * The redeeming request's `Host` is deliberately irrelevant here: the caller
   * writes it. Only the server's bind can prove whether bytes stayed local.
   *
   * NOTE this refuses minting for a browser sitting at `127.0.0.1` on an
   * exposed server too. That is not an oversight: on a `0.0.0.0` bind the Host
   * header is caller-chosen and proves nothing about where the bytes came from,
   * so the bind is the only honest thing to judge. The operator token path is
   * untouched — this gate only guards NEW durable device credentials.
   */
  private mintRefusal(): string | null {
    // Unlike a Host header, the listener type is server-controlled evidence:
    // this connection reached an HTTPS socket before HTTP routing began.
    if (this.opts?.tls) return null;
    const bind = this.opts?.host ?? '';
    // The BIND is the only honest judge, and for a while this also accepted a
    // request whose `Host` matched `--allow-host`. That was wrong: `Host` is
    // written by the caller. On a wildcard bind anyone who could reach the port
    // — and had the pair code — could send `Host: <the tailnet name>` straight
    // to the plaintext LAN address, skip the TLS front entirely, and collect a
    // credential with no fixed end. A header cannot be evidence that a
    // connection was encrypted.
    //
    // Nothing legitimate is lost by dropping it. `wmux web --tailscale` binds
    // 127.0.0.1 and lets `tailscale serve` front it (see
    // decideTailscaleBinding), so the normal tailnet flow takes the loopback
    // exit above and never reaches here. What now refuses is specifically
    // `--expose` + `--allow-host`, where the port really is answering in
    // plaintext on every interface — the case the CLI already warns about.
    // `--allow-host` keeps its other job: the Host allowlist that blocks DNS
    // rebinding.
    if (webHostIsLoopback(bind)) return null;
    return (
      `refusing to mint a device credential: this server is bound to ${bind || 'a non-loopback address'} ` +
      'over plain HTTP, and a device secret does not expire while it is in use. Three ways forward: (1) add ' +
      '`--tls-cert <certificate>` and `--tls-key <private-key>` so wmux terminates HTTPS; ' +
      '(2) run `wmux web --tailscale` on its own, which binds loopback and lets ' +
      '`tailscale serve` terminate HTTPS for your tailnet; or (3) pair over loopback BEFORE exposing, which ' +
      'keeps the handover off the wire — though a plaintext bind still carries the credential ' +
      'on every later request, so (1) or (2) is what actually protects it.'
    );
  }

  status(): WebTerminalInfo {
    if (!this.server || !this.opts) return { running: false };
    // Ask BEFORE minting. `activePairCode` regenerates lazily, so on a server
    // that cannot mint a credential it would hand the operator a fresh code
    // every poll — each one guaranteed to answer 403 when a phone redeems it.
    // Reading the code off a screen onto a phone and only then learning it was
    // never going to work is the bug this closes.
    const refusal = this.pairRefusal();
    if (refusal) {
      return {
        running: true,
        port: this.opts.port,
        host: this.opts.host,
        allowInput: this.opts.allowInput,
        allowUpload: this.opts.allowUpload,
        allowTranscript: this.opts?.allowTranscript === true,
        allowDangerousLaunch: this.opts.allowDangerousLaunch === true,
        allowGitWrite: this.opts.allowGitWrite === true,
        ...(this.opts.allowPlaintextInput === true ? { allowPlaintextInput: true } : {}),
        ...(this.opts.gitWriteLogin ? { gitWriteLogin: this.opts.gitWriteLogin } : {}),
        inlineImages: this.opts.inlineImages !== false,
        tls: this.opts.tls !== undefined,
        token: this.token,
        urls: this.buildUrls(),
        clients: this.clients.size,
        deviceCredentials: !!this.deps.devices,
        allowedHosts: this.advertisedHosts(),
        tailscale: this.opts.tailscale === true,
        pairRefusal: refusal,
        ...this.inbound?.snapshot(),
        ...this.trustedProxyStatus(),
      };
    }
    const pair = this.activePairCode();
    return {
      running: true,
      port: this.opts.port,
      host: this.opts.host,
      allowInput: this.opts.allowInput,
      allowUpload: this.opts.allowUpload,
      allowTranscript: this.opts.allowTranscript === true,
      allowDangerousLaunch: this.opts.allowDangerousLaunch === true,
      allowGitWrite: this.opts.allowGitWrite === true,
      ...(this.opts.allowPlaintextInput === true ? { allowPlaintextInput: true } : {}),
      ...(this.opts.gitWriteLogin ? { gitWriteLogin: this.opts.gitWriteLogin } : {}),
      inlineImages: this.opts.inlineImages !== false,
      tls: this.opts.tls !== undefined,
      token: this.token,
      urls: this.buildUrls(),
      clients: this.clients.size,
      pairCode: pair.code,
      pairExpiresAt: pair.expiresAt,
      deviceCredentials: !!this.deps.devices,
      allowedHosts: this.advertisedHosts(),
      tailscale: this.opts.tailscale === true,
      ...this.inbound?.snapshot(),
      ...this.trustedProxyStatus(),
      // Only meaningful alongside a live code: `activePairCode` can regenerate
      // lazily, and a regenerated code has no name behind it even if the one it
      // replaced did.
      ...(pair.code && this.pendingDeviceName
        ? {
            pendingDeviceName: this.pendingDeviceName,
            pendingDeviceAllowInput: this.pendingDeviceAllowInput,
            pendingPairFlow: this.pendingPairFlow ?? 'phone',
          }
        : {}),
    };
  }

  private trustedProxyStatus(): { trustedProxy?: WebTrustedProxyInfo } {
    const proxy = this.opts?.trustedProxy;
    if (!proxy) return {};
    return {
      trustedProxy: {
        header: proxy.header,
        user: proxy.user,
        from: [...proxy.from],
        ...(this.proxyRefusals.size > 0 ? { refusals: Object.fromEntries(this.proxyRefusals) } : {}),
      },
    };
  }

  /**
   * The status-surface form of `mintRefusal`: a reason the UI can switch on,
   * plus the operator prose for logs and tooltips.
   *
   * Deliberately derived from `mintRefusal` rather than re-deriving the
   * predicate. Two copies of "can this server mint a credential?" would drift,
   * and the copy that drifts is the one that decides what the operator is
   * shown, not the one that decides what the wire allows.
   */
  private pairRefusal(): PairRefusal | undefined {
    const detail = this.mintRefusal();
    return detail ? { reason: 'insecure-transport', detail } : undefined;
  }

  /**
   * The pairing code as far as the OPERATOR surfaces (status/CLI/GUI) are
   * concerned. A code past its TTL must never be advertised — the phone would
   * only be told "expired" — so an expired code is dropped here and, when the
   * regeneration cooldown allows, replaced with a fresh one on the spot.
   */
  private activePairCode(): { code?: string; expiresAt?: number } {
    if (this.pairCode && Date.now() <= this.pairExpiresAt) {
      return { code: this.pairCode, expiresAt: this.pairExpiresAt };
    }
    this.pairCode = '';
    if (Date.now() - this.pairRegeneratedAt >= PAIR_REGEN_COOLDOWN_MS) {
      this.generatePairCode();
      return { code: this.pairCode, expiresAt: this.pairExpiresAt };
    }
    return {};
  }

  // --- request routing ---------------------------------------------------

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;

    // Reject anything addressed to a host we do not serve (DNS-rebinding guard).
    // Checked before routing so it also covers the unauthenticated /api/pair.
    const hostHeader = req.headers.host ?? '';
    // Strip the port; keep IPv6 literals ("[::1]:7681") intact.
    const hostname = hostHeader.startsWith('[')
      ? hostHeader.slice(0, hostHeader.indexOf(']') + 1).toLowerCase()
      : hostHeader.split(':')[0].toLowerCase();
    if (!this.allowedHosts.has(hostname)) {
      return this.json(res, 403, { error: 'host not allowed' });
    }

    // Cross-host A2A peer gate. Judged right after the Host guard and before
    // EVERY other branch (static pages, `/api/pair`, `authenticate()`, the route
    // table), so a peer credential reaches nothing but `/api/a2a/*`, and
    // `/api/a2a/*` never reaches the operator/device routes.
    if (isA2aRoute(p)) {
      this.handleA2a(req, res, url, p).catch((err: unknown) => this.failRequest(res, err));
      return;
    }
    if (looksLikePeerCredential(bearerOf(req))) {
      return this.json(res, 403, { ok: false, error: 'forbidden' satisfies A2aRemoteErrorCode });
    }
    // Guest bot gate, the same shape: a guest credential reaches nothing but
    // `/api/guest/*`, and `/api/guest/*` never reaches the operator/device
    // routes (guestBotRoutes.ts orders its own checks).
    if (isGuestRoute(p)) {
      this.handleGuest(req, res, url, p);
      return;
    }
    if (looksLikeGuestCredential(bearerOf(req))) {
      return this.json(res, 403, { ok: false, error: 'forbidden' });
    }

    // Static, unauthenticated pages (no secrets live in these). `/` is the
    // browser app (the desktop's own UI, app.html); `/classic` is the flat
    // client it falls back to on browsers that cannot run it, and `/pair` is
    // that same classic shell, which renders the pairing screen. A daemon
    // whose app page was not built keeps serving the classic page at `/`.
    const appPage = p === '/' || p === '/index.html' || p === '/app';
    if (req.method === 'GET' && appPage && this.appHtml) {
      // Same no-store reasoning as the classic shell below.
      return this.serveStatic(res, this.appHtml, 'text/html; charset=utf-8', {
        'Cache-Control': 'no-store',
        'Content-Security-Policy': this.appCsp,
      });
    }
    if (req.method === 'GET' && (appPage || p === '/classic' || p === '/pair')) {
      // The whole app is inlined into this one file and it is rebuilt on every
      // release, so a stale copy is not a slightly-old page — it is the old
      // client talking to a new daemon. With no Cache-Control and no validator
      // a browser is free to heuristically cache it, which during dogfooding
      // meant a phone kept running a build that had already been fixed, with
      // nothing on either side to say so. `no-store` because there is nothing
      // worth revalidating: the payload is either current or wrong.
      return this.serveStatic(res, this.terminalHtml, 'text/html; charset=utf-8', {
        'Cache-Control': 'no-store',
        ...(this.csp ? { 'Content-Security-Policy': this.csp } : {}),
      });
    }
    if (req.method === 'GET' && p.startsWith('/app/assets/')) {
      const font = this.appFonts.get(p.slice('/app/assets/'.length));
      if (!font) return this.json(res, 404, { error: 'not found' });
      // Content-hashed names: a changed font is a new URL.
      return this.serveStatic(res, font, 'font/woff2', { 'Cache-Control': 'public, max-age=31536000, immutable' });
    }
    if (req.method === 'GET' && p === '/manifest.webmanifest') {
      // Same reasoning as the shell: a cached manifest pins an installed app's
      // name, icons and start_url to whatever it first saw.
      return this.serveStatic(res, this.manifest, 'application/manifest+json; charset=utf-8', {
        'Cache-Control': 'no-cache',
      });
    }
    if (req.method === 'GET' && p === '/sw.js') {
      // A service worker may only control the scope it is served from; keep it
      // at the root and mark it non-cacheable so updates land immediately.
      return this.serveStatic(res, this.serviceWorker, 'text/javascript; charset=utf-8', {
        'Cache-Control': 'no-cache',
        'Service-Worker-Allowed': '/',
      });
    }
    if (req.method === 'GET' && (p === '/icon-192.png' || p === '/icon-512.png' || p === '/favicon.ico')) {
      return this.serveStatic(res, this.icon, 'image/png');
    }

    // Pairing exchange is the ONLY unauthenticated /api route: it trades a
    // short single-use code for the real token, so it cannot itself require the
    // token. Placed before the /api/* auth gate.
    if (req.method === 'GET' && p === '/api/pair') {
      // Cross-site loads (an `<img src="http://127.0.0.1:7681/api/pair?…">` on
      // any web page) pass the Host guard because they target the loopback
      // literal directly — and this is the one unauthenticated route, so five
      // such loads would burn the pairing code. Browsers stamp those requests
      // `Sec-Fetch-Site: cross-site`; refuse them before touching the attempt
      // budget. Same-origin fetches from the pairing page, direct navigation
      // ('none'), and non-browser clients (header absent) are unaffected.
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return this.json(res, 403, { error: 'cross-site request refused' });
      }
      this.handlePair(req, res, url).catch((err: unknown) => this.failRequest(res, err));
      return;
    }

    if (p.startsWith('/api/')) {
      // Verifying a device credential means running a KDF, which is async by
      // construction, so the whole /api/* branch sits behind one await. The
      // route table itself is unchanged — see handleApi.
      this.handleApi(req, res, url, p).catch((err: unknown) => this.failRequest(res, err));
      return;
    }

    res.writeHead(404);
    res.end();
  }

  /**
   * Everything under `/api/*`: authenticate, then route.
   *
   * Both credential forms are accepted here (operator token, device
   * credential), and the ROUTES do not care which — a paired phone can list
   * panes, watch a stream and answer an approval exactly as the operator can.
   * What differs is only what a revoke can take away, which is why the
   * principal is carried into the two SSE handlers and nowhere else.
   */
  private async handleApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    p: string,
  ): Promise<void> {
    // `/api/events` answers in two shapes on one route: an EventSource (which
    // cannot set headers, so it gets the same `?token=` exception as
    // `/api/stream`) and a plain JSON backlog fetch (Bearer only, like every
    // other endpoint). The Accept header decides which, and therefore also
    // which auth rule applies.
    const wantsEventStream =
      req.method === 'GET' &&
      p === '/api/events' &&
      String(req.headers.accept ?? '').includes('text/event-stream');
    const isStream = (req.method === 'GET' && p === '/api/stream') || wantsEventStream;
    const auth = await this.authenticate(req, url, isStream);
    // An authenticated request from another machine is "another PC reached
    // this one"; the trusted proxy's own connection is not.
    if (auth.ok && !(auth.principal.kind === 'operator' && auth.principal.proxyUser !== undefined)) {
      this.inbound?.note(req.socket.remoteAddress);
    }
    if (!auth.ok) {
      // The reason is the point: #599's 401 screen had to guess between "the
      // server restarted" and "you were thrown out", and guessed wrong either
      // way. `revoked` is the operator's decision and deserves its own copy.
      //
      // IT IS COPY, NOT A CLAIM. `revoked` comes from a deviceId lookup alone —
      // the store answers it WITHOUT verifying the secret, deliberately, so a
      // revoked phone reconnecting in a loop cannot force a KDF derivation per
      // retry. So this field says "a credential naming this device was
      // presented", not "the holder proved they are that device". Never let
      // anything but wording key on it.
      return this.json(res, 401, { error: 'unauthorized', reason: auth.reason, ...(auth.cause ? { cause: auth.cause } : {}) });
    }
    const principal = auth.principal;
    // Admit before opening a file or registering any long-lived listeners.
    const browserStream = req.method === 'GET' && BROWSER_STREAM_ROUTE.test(p);
    const streamsResponse = isStream || browserStream || (req.method === 'GET'
      && /^\/api\/sessions\/[^/]+\/turns\/(file|image)$/.test(p));
    if (streamsResponse && !this.streamResponses.acquire(this.watcherKey(principal), res, {
      exemptCeiling: principal.kind === 'operator',
      // A stream frame is up to 700 KiB of base64, written only once the one
      // before it went out.
      maxQueuedBytes: p === '/api/stream' ? 16 * 1024 * 1024 : browserStream ? BROWSER_STREAM_QUEUE_BYTES : undefined,
      log: (reason) => this.deps.log('warn', `[web] stream closed: ${reason}`),
    })) {
      res.setHeader('Retry-After', '1');
      return this.json(res, 429, { error: 'too-many-streams' });
    }

    // #1316 — one stamp for the whole authenticated surface. Placed after the
    // gate and before the route table so no route can forget it, and so a
    // failed credential never counts as someone using the daemon.
    this.lastApiActivityAt = this.now();
    // Desktop-internal: a paired PC compares agent environments with it
    // (shared/agentEnvSummary.ts). Names, versions and hashes only, read by
    // the desktop; not part of the phone contract.
    if (req.method === 'GET' && p === AGENT_ENV_ROUTE) return this.handleAgentEnv(res);
    if (req.method === 'GET' && p === '/api/config') {
      // The handshake rides HERE rather than on a route of its own: this is
      // already the first call a client makes after pairing, so a dedicated
      // /api/version would be a second round trip that only pre-handshake
      // daemons could fail — exactly the daemons it exists to detect. A client
      // talking to one of those gets a body with no version keys at all, which
      // reads as "protocol 0", the same way a missing `allowUpload` reads as
      // false.
      //
      // The desktop flags below ask the same question the desktop routes ask,
      // through the same helper, at request time. The getter is always wired,
      // so testing it for `undefined` advertised routes that answered 503.
      const desktopAvailable = this.availableDesktop() !== null;
      // `moa` comes from the desktop sidebar snapshot the list routes share:
      // immediate while one is cached, and on a cold start bounded by the same
      // first-paint wait — this is the first call a phone makes, so a
      // cache-only read would leave `moa` out of exactly the answer it keeps.
      const sidebar = await this.desktopSidebar();
      return this.json(res, 200, {
        // THIS CALLER's effective grant, not the server flag. A phone paired
        // read-only asks the same question a phone paired with input does, and
        // answering with the server-wide value would hand it a keyboard the
        // write routes then refuse — a read-only device showing a live composer
        // that 403s on every keystroke.
        allowInput: this.mayInput(principal),
        inputReceipts: this.mayInput(principal) && this.deps.inputReceipts !== undefined,
        // The panes' host OS: key encodings follow the machine the PTY runs on
        // (ConPTY's own ?9001h on win32), not the client drawing it.
        hostPlatform: process.platform,
        // Per caller as well: the upload routes refuse a caller that may not
        // type, so a read-only device is not offered the button.
        allowUpload: this.opts?.allowUpload === true && this.mayInput(principal),
        generalFileUpload: this.opts?.allowUpload === true && this.mayInput(principal) && this.deps.uploadsDir !== undefined,
        allowTranscript: this.opts?.allowTranscript === true,
        // Whether the browser terminal may draw inline images (#1641). The
        // client still refuses where WebAssembly cannot compile.
        inlineImages: this.opts?.inlineImages !== false,
        // Whether `/api/sessions/:id/turns/image` exists on this daemon, so the
        // phone decides ONCE instead of learning it from a 404 per thumbnail.
        // Only alongside the grant that opens the route: a client that reads
        // this as "images available" and then meets a 403 on every fetch is
        // worse off than one that never tried. A daemon predating the route
        // omits the key entirely, which a phone reads as false.
        ...(this.opts?.allowTranscript === true ? { turnImages: true } : {}),
        // Whether `/api/sessions/:id/turns/file` exists — the same question
        // `turnImages` answers for its route, behind the same grant, and
        // omitted rather than `false` for the same reason: that is the shape a
        // daemon predating the route serves, and a phone reads both as false.
        ...(this.opts?.allowTranscript === true ? { turnFiles: true } : {}),
        // Whether those two routes also serve a file the pane's agent sent with
        // `SendUserFile` (outside the spawn cwd and uploads). Same grant, same
        // omit-when-off shape; the phone shows chips for those files only on true.
        ...(this.opts?.allowTranscript === true ? { turnSentFiles: true } : {}),
        // Whether `/turns/image` also serves an image the pane's agent opened
        // with `Read` outside the spawn cwd (its session scratch folder, a temp
        // directory). Same grant, same omit-when-off shape.
        ...(this.opts?.allowTranscript === true ? { turnReadImages: true } : {}),
        // Advertised only when BOTH grants the route needs are held, the same
        // way `agentSettings` is: a phone that reads this as "browsable" and
        // then meets a 403 on every listing is worse off than one that never
        // showed the browser.
        workspaceFiles: this.mayInput(principal) && this.opts?.allowTranscript === true,
        liveActivityHostScope: true,
        agentSettings: this.mayInput(principal) && this.opts?.allowTranscript === true && this.deps.agentSettings !== undefined,
        // Contract v-next item 2. OMITTED, not false: needs the transcript
        // grant and a pane this caller may read that has a live Codex relay.
        ...(this.codexAccountStatusVisible() ? { codexAccountStatus: true } : {}),
        // Contract v-next item 1: `failure` on /turns, the session rows,
        // agent.liveness and history. Always, on every daemon that serves it.
        turnFailure: true,
        // Host features gated per capability (sshPcContract), not by protocol
        // version. Every one listed is implemented by this daemon and CLI.
        capabilities: HOST_CAPABILITY_LIST,
        agentLaunch: this.mayInput(principal) && this.deps.agentLaunchOptions !== undefined,
        // `agentLaunch.mode` is accepted, up to this ceiling (the one `chatLaunchModes` states).
        // OMITTED, not false, when `agentLaunch` is false.
        ...(this.mayInput(principal) && this.deps.agentLaunchOptions !== undefined
          ? { agentLaunchModes: launchModeCeiling(this.opts?.allowDangerousLaunch === true && this.opts?.allowTranscript === true) } : {}),
        // Contract v-next item 4. OMITTED, not false: `paneAccount` needs both
        // grants and a desktop that announced the account command on this connection.
        ...(this.mayInput(principal) && this.opts?.allowTranscript === true && this.deps.lifecycle &&
          this.availableDesktop()?.supports(DESKTOP_ACCOUNT_ENV_COMMAND) ? { paneAccount: true } : {}),
        ...(this.mayInput(principal) && this.deps.lifecycle ? { paneHandoff: true } : {}),
        folderBrowse: this.mayInput(principal) && homeIsBrowsable(),
        browserScrolling: this.mayInput(principal) && this.opts?.allowTranscript === true && desktopAvailable,
        workspaceBrowsers: this.mayInput(principal) && this.opts?.allowTranscript === true && desktopAvailable,
        browserCreation: this.mayInput(principal) && this.opts?.allowTranscript === true && desktopAvailable,
        browserKeyboard: this.mayInput(principal) && this.opts?.allowTranscript === true && desktopAvailable,
        browserPreview: this.opts?.allowTranscript === true && desktopAvailable,
        // `GET …/browser?chrome=1` also lists and drives dedicated-profile
        // Chrome tabs: the transcript consent and a desktop that announced it.
        // OMITTED otherwise (an older desktop announces nothing).
        ...(this.opts?.allowTranscript === true && this.availableDesktop()?.supports(BROWSER_CHROME_PREVIEW_CAPABILITY) === true ? { browserPreviewChrome: true } : {}),
        // `GET …/browser/stream` (live frames) and the stream's input rules:
        // the transcript consent and a desktop that announced it. OMITTED otherwise.
        ...(this.opts?.allowTranscript === true && this.availableDesktop()?.supports(BROWSER_STREAM_CAPABILITY) === true ? { browserStream: true } : {}),
        workspaceCreation: this.mayInput(principal) && desktopAvailable,
        quickCommands: this.opts?.allowTranscript === true && desktopAvailable,
        desktopAccounts: this.opts?.allowTranscript === true && desktopAvailable,
        gitControl: this.mayInput(principal),
        // Phone Git v1 (contract item 5): OMITTED, not false, without the grant.
        ...(this.mayInput(principal) ? { gitProjects: true, gitChecks: true } : {}),
        ...(this.mayInput(principal) && this.phoneWorktreeService()?.available ? { gitWorktrees: true } : {}),
        // Phone git write actions: OMITTED, not false, unless that action can
        // run for this caller (see PhoneGitWriteRoutes.configKeys).
        ...this.gitWriteRoutes.configKeys(principal),
        runHistory: this.opts?.allowTranscript === true && this.deps.runHistory !== undefined,
        // `GET /api/search`, and which of its scopes can answer. OMITTED, not
        // false, when none can — the shape a daemon predating the route serves.
        ...this.searchConfig(),
        // Native chat (contract §4). OMITTED, not false, when the bridge is not
        // wired: that is the shape a daemon predating the routes serves, and a
        // phone reads both as "no native chat here".
        ...this.chatConfig(principal),
        // Whether this daemon can drive a Live Activity over APNs. A phone that
        // sees it true registers a push-to-start token and lets the daemon
        // start the activity; a phone talking to a daemon that omits the key
        // keeps starting it locally, which is what every build did before this.
        //
        // OMITTED, not `false`, when the pusher is inert (no relay configured)
        // or the getter was never wired — the same shape an older daemon
        // serves, because it is the same instruction to the phone.
        ...(this.deps.liveActivityPush?.() === true ? { liveActivityPush: true } : {}),
        // #783 — the gated-tools list so the phone can say "this Bash call is
        // waiting because Bash is in the gate list". Absent gateConfig → empty
        // array (a daemon that predates the gate or did not wire it).
        gatedTools: this.deps.gateConfig?.().gatedTools ?? [],
        // #783 — whether the gate is armed right now, so a client's toggle opens
        // showing the truth instead of a default it has to correct on first
        // write. Omitted (not defaulted) when the daemon did not wire the getter:
        // a client reading a missing key as "off" would be wrong on every daemon
        // that predates this, and the gate defaults to ON.
        //
        // EFFECTIVE, not the runtime flag alone. The daemon arms the gate only
        // when `gateRuntimeOff` is clear AND this server can actually resolve a
        // gate — a read-only server (the default) raises cards nobody can
        // answer, so it lets every tool through. Reporting the flag by itself
        // would tell a phone the gate is on while nothing is being held.
        ...(this.deps.gateEnabled
          ? { gateEnabled: this.deps.gateEnabled() && this.canResolveGates }
          : {}),
        // This daemon merges the desktop sidebar's fields into
        // `/api/sessions` and `/api/workspaces` whenever the desktop answers.
        // It says the daemon SUPPORTS them — a desktop bridge is wired — not
        // that they are present now: each field is omitted while the desktop
        // is away. Omitted without a bridge, and by an older daemon.
        ...(this.deps.desktop ? { fleetSidebar: true } : {}),
        // `/api/workspaces` can carry Moa's delegated jobs (`moaDelegations`).
        // Same meaning as `fleetSidebar`: supported here, present only while
        // a desktop new enough to compute it answers.
        ...(this.deps.desktop ? { moaDelegations: true } : {}),
        // `/api/workspaces` can carry `fleetTickets` and `nextScheduleAt`,
        // and `GET /api/fleet/tickets/<id>` answers (see fleetTickets.ts).
        // Same meaning as `moaDelegations`.
        ...(this.deps.desktop ? { fleetTickets: true } : {}),
        // Moa (the desktop's HQ main bot) is on and its HQ workspace exists.
        // OMITTED, not false, otherwise — Moa off, no HQ, no desktop attached,
        // or an older desktop or daemon: the phone reads all of them as "no Moa".
        //
        // `moaSessionId`: the Moa pane's session id, for its turns, chat and
        // input routes. Only beside `moa` and only while main vouches for a
        // live HQ brain TUI (see moaSession): omitted with Moa off, the HQ
        // missing or changed, or before the brain's first turn has started
        // its TUI.
        //
        // `moaWake`: `POST /api/moa/messages` can start Moa's brain: Moa on,
        // no Moa pane yet, an attached desktop that announced `moa.wake`, and
        // a caller the chat write gates admit. Omitted otherwise. Where every
        // one of those holds but the desktop says the HQ's agent mode is off,
        // the wake would only end 409 `moa-mode-off`: serve `moaWakeBlocked`
        // with that reason INSTEAD of `moaWake`. Never both.
        //
        // With the desktop's agent factory on, Moa is its HQ bot and these
        // keys follow the factory instead (`factory`, `rooms`; see
        // factoryConfig.ts).
        ...moaConfigFields({
          sidebar,
          legacySessionId: () => this.moaSessionIdField().moaSessionId,
          writable: !!this.deps.moaWake && this.chatWriteRefusal(principal) === null,
          supportsWake: this.availableDesktop()?.supports(MOA_WAKE_COMMAND) === true,
          supportsFactory: this.availableDesktop()?.supports(FACTORY_PHONE_MESSAGE_CAPABILITY) === true,
          roomsReadable: this.opts?.allowTranscript === true && roomsSupported(this.availableDesktop()),
          roomsClient: clientCaps(req).roomsV1 === true,
        }),
        // The Bots page (bots.ts): `GET /api/bots` answers here (transcript,
        // and a desktop that announced the list), and `POST
        // /api/rooms/:workspaceId/messages` would pass its gates for this
        // caller (the chat write gates, and a desktop that takes a message
        // for one conversation). OMITTED, not false, otherwise.
        ...(this.opts?.allowTranscript === true && botsSupported(this.availableDesktop()) ? { bots: true } : {}),
        ...(this.roomMessageWritable(principal) ? { botMessages: true } : {}),
        // Photos on those messages: the upload grant and a desktop that takes them.
        ...(this.roomAttachmentsWritable(principal) ? { botAttachments: true } : {}),
        // `GET /api/rooms/:ws/attachments/:id` answers: the transcript grant and a desktop that serves them.
        ...(this.opts?.allowTranscript === true && this.availableDesktop()?.supports(PHONE_ROOM_ATTACHMENT_COMMAND) === true ? { roomAttachments: true } : {}),
        // `GET /api/rooms/:ws/files/:id` answers: the same, for the files on bot cards.
        ...(this.opts?.allowTranscript === true && this.availableDesktop()?.supports(PHONE_ROOM_FILE_COMMAND) === true ? { roomFiles: true } : {}),
        // Phone channel Inbox (§9): the four `/api/channels*` routes answer
        // here. OMITTED, not false, exactly when they would answer 503
        // `channels-unavailable` — the shape a pre-channels daemon serves.
        ...(this.deps.channels ? { channels: true } : {}),
        // `/api/bot-approvals/*` answer here: a desktop that announced both
        // commands. OMITTED otherwise. A decision still needs the grant.
        ...(botApprovalsSupported(this.availableDesktop()) ? { botApprovals: true } : {}),
        // `/api/browser-help` answers here and `browser.help` frames arrive on
        // `/api/events`: the transcript consent (the list carries the agent's
        // prompt) and a desktop that announced `browser.help`. OMITTED
        // otherwise. A decision still needs the grant.
        ...(browserHelpSupported(this.availableDesktop(), this.opts?.allowTranscript === true) ? { browserHelp: true } : {}),
        // `POST /api/bot-tasks/:taskId/resume` answers here: a desktop that
        // announced the command. OMITTED otherwise. A resume still needs the grant.
        ...(workerResumeSupported(this.availableDesktop()) ? { workerResume: true } : {}),
        // `POST /api/sessions/:id/hand/take-back` answers here: a desktop that
        // announced the command. Then true only for a caller that may type; a
        // view-only pairing gets false (it sees a pane's `hand`, not the
        // button). OMITTED otherwise.
        ...(handTakeBackSupported(this.availableDesktop()) ? { handTakeBack: this.mayInput(principal) } : {}),
        // Whether `/api/devices` answers here, and how much of the roster this
        // caller may see and act on (see handleDeviceList). OMITTED, not
        // false, when the device store cannot list, revoke and set grants —
        // the shape an older daemon serves.
        ...(this.deviceManagement() ? { deviceManagement: { scope: this.deviceScope(principal) } } : {}),
        // `terminal_prompt` extras: `GET /api/approvals/:id/detail` (the full
        // command) and `POST /api/approvals/:id/decline` (one Esc). OMITTED,
        // not false, when approvals are not wired — the shape an older daemon
        // serves. Decline, like every write, only with this caller's input grant.
        ...(this.deps.approvals
          ? {
              terminalPromptDetail: this.opts?.allowTranscript === true,
              terminalPromptDecline: this.mayInput(principal),
              // decision-v2 (docs/phone-client-contract.md): the form kinds
              // this daemon produces, and whether this caller may use
              // `/chat/cancel` (the route's own caller gates, plus a chat bridge).
              decisionForms: this.decisionForms(),
              chatCancel: this.chatWritable(principal),
              // Contract v-next item 3: `cancel` progress, its receipt route and SSE `chat.cancel`.
              ...(this.chatWritable(principal) && this.deps.chat?.()?.cancelOutcomeEnabled?.() === true ? { chatCancelOutcome: true } : {}),
              // Whether this caller's `chat-queue` sends are held by the daemon,
              // and DELETE …/chat/queue/:id (which needs `dequeue`) answers.
              chatQueue: this.chatQueueWorks(principal),
              // `deliver:"steer"` on a queued send, and PATCH …/chat/queue/:id (which needs `steer`):
              // only beside a working queue.
              ...(this.chatQueueWorks(principal) && typeof this.deps.chat?.()?.steer === 'function' ? { chatSteer: true } : {}),
            }
          : {}),
        // Keep the computer awake: the desktop's mode and whether it holds
        // off sleep now. Omitted with no desktop attached, or before it reported.
        ...(this.availableDesktop()?.keepAwake ? { keepAwake: this.availableDesktop()?.keepAwake } : {}),
        protocolVersion: PHONE_PROTOCOL_VERSION,
        minProtocolVersion: MIN_PHONE_PROTOCOL_VERSION,
        serverVersion: daemonServerVersion(),
      });
    }
    if (req.method === 'GET' && p === '/api/sessions') {
      return this.handleSessionsList(res, principal);
    }
    if (req.method === 'GET' && p === '/api/history') {
      if (this.opts?.allowTranscript !== true) return this.json(res, 403, {error:'history-disabled'});
      if (!this.deps.runHistory) return this.json(res, 503, {error:'history-unavailable'});
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000) return this.json(res, 400, {error:'invalid-offset'});
      try { return this.json(res, 200, this.deps.runHistory().list(offset), {'Cache-Control':'no-store'}); }
      catch { return this.json(res, 503, {error:'history-unavailable'}); }
    }
    if (req.method === 'GET' && p === '/api/search') {
      return this.handleSearch(res, url, principal);
    }
    if (req.method === 'GET' && p === '/api/git/projects') {
      return this.handlePhoneGitRead(res, null, principal, 'projects');
    }
    if (req.method === 'GET' && p === '/api/workspaces') {
      return this.handleWorkspacesList(res);
    }
    if (req.method === 'POST' && p === '/api/sessions') {
      return this.handleSessionCreate(req, res, principal, url);
    }
    if (p === '/api/moa/messages' && req.method === 'POST') {
      return this.handleMoaSend(req, res, url, principal);
    }
    if (req.method === 'GET' && p === BOTS_ROUTE) {
      void botsResponse({ allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop() })
        .then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store'}));
      return;
    }
    const roomMessageRoute = req.method === 'POST' ? ROOM_MESSAGES_ROUTE.exec(p) : null;
    if (roomMessageRoute) {
      return this.handleRoomMessage(req, res, url, principal, roomMessageRoute[1]);
    }
    if (req.method === 'GET' && p.startsWith('/api/moa/messages/')) {
      return this.handleMoaSendReceipt(res, p.slice('/api/moa/messages/'.length), principal);
    }
    // A pane handed to a bot, taken back: a phone write, so a caller that may
    // not type is refused before the body is read (handTakeBack.ts).
    const handTakeBackRoute = req.method === 'POST' ? HAND_TAKE_BACK_ROUTE.exec(p) : null;
    if (handTakeBackRoute) {
      if (!this.mayInput(principal)) return this.refuseInput(res, principal, 'Taking a pane back from a bot requires input permission');
      this.readJsonBody(req,res,(_body: unknown, raw: string) => void (async () => {
        // The credential is checked again once the body is in, as the same
        // caller still allowed to type: a revoke or unpair in between refuses.
        const now = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
        if (!now.ok || !sameCaller(principal, now.principal)) return this.json(res,401,{error:'authorization-expired'},{'Cache-Control':'no-store'});
        if (!this.mayInput(now.principal)) return this.refuseInput(res, now.principal, 'Taking a pane back from a bot requires input permission');
        // The body as sent (JSON.parse with no reviver adds no prototype):
        // a key the pollution guard would drop still makes it not `{}`.
        let sent: unknown = null;
        try { sent = raw ? JSON.parse(raw) : null; } catch { sent = null; }
        const r = await handTakeBackResponse(handTakeBackRoute[1], sent, this.availableDesktop());
        this.json(res,r.status,r.body,{'Cache-Control':'no-store'});
      })());
      return;
    }
    if (p.startsWith('/api/sessions/')) {
      const rest = p.slice('/api/sessions/'.length);
      // Native chat writes and their receipts nest under the pane (contract
      // §3.2), so the pane is resolved and checked before any body is read.
      const chatRoute = /^([^/]+)\/chat\/(messages|launch|cancel|queue)(?:\/([^/]+))?$/.exec(rest);
      if (chatRoute) {
        const [, rawId, kind, rawReceipt] = chatRoute;
        if (kind === 'queue') {
          if (req.method === 'DELETE' && rawReceipt !== undefined) return this.handleChatDequeue(res, rawId, rawReceipt, principal);
          if (req.method === 'PATCH' && rawReceipt !== undefined) return this.handleChatSteer(req, res, rawId, rawReceipt, principal);
        } else if (kind === 'cancel') {
          if (req.method === 'POST' && rawReceipt === undefined) return this.handleChatCancel(req, res, rawId, url, principal);
          if (req.method === 'GET' && rawReceipt !== undefined) return this.handleChatCancelReceipt(res, rawId, rawReceipt, principal);
        } else if (req.method === 'POST' && rawReceipt === undefined) {
          return kind === 'messages'
            ? this.handleChatSend(req, res, rawId, url, principal)
            : this.handleChatLaunch(req, res, rawId, url, principal);
        }
        if ((kind === 'messages' || kind === 'launch') && req.method === 'GET' && rawReceipt !== undefined) {
          return kind === 'messages'
            ? this.handleChatSendReceipt(res, rawId, rawReceipt, principal)
            : this.handleChatLaunchReceipt(res, rawId, rawReceipt, principal);
        }
      }
      if ((req.method === 'GET' || req.method === 'POST') && rest.endsWith('/agent-settings')) return this.handleAgentSettings(req,res,rest.slice(0,-'/agent-settings'.length),url,principal);
      if (req.method === 'GET' && rest.endsWith('/browser/stream')) {
        void this.handleBrowserStream(req,res,rest.slice(0,-'/browser/stream'.length),url,principal,'session');
        return;
      }
      if ((req.method === 'GET' || req.method === 'POST') && rest.endsWith('/browser')) return this.handlePhoneBrowser(req,res,rest.slice(0,-'/browser'.length),url,principal);
      if (req.method === 'GET' && rest.endsWith('/codex/account-status')) {
        return this.handleCodexAccountStatus(res, rest.slice(0, -'/codex/account-status'.length));
      }
      if ((req.method === 'GET' || req.method === 'POST') && rest.endsWith('/accounts')) {
        return this.handleSessionAccounts(req,res,rest.slice(0,-'/accounts'.length),url,principal);
      }
      // Before the `/git/pr` list and `/git` matches below: POST `…/git/pr` is pr.create.
      const gitWrite = matchPhoneGitWriteRoute(req.method, rest);
      if (gitWrite) {
        void this.gitWriteRoutes.handle(req, res, gitWrite, url, principal).catch((err: unknown) => this.failRequest(res, err));
        return;
      }
      const phoneGitRead = req.method === 'GET' ? /^([^/]+)\/git\/(branches|checks)$/.exec(rest) : null;
      if (phoneGitRead) return this.handlePhoneGitRead(res, phoneGitRead[1], principal, phoneGitRead[2] as 'branches' | 'checks');
      const worktreeRoute = /^([^/]+)\/git\/worktree(?:\/([^/]+))?$/.exec(rest);
      if (worktreeRoute && (req.method === 'POST' ? worktreeRoute[2] === undefined : req.method === 'GET' && worktreeRoute[2] !== undefined)) {
        return this.handlePhoneWorktree(req, res, worktreeRoute[1], worktreeRoute[2], url, principal);
      }
      if (req.method === 'GET' && rest.endsWith('/git/pr')) {
        return this.handleSessionGit(req, res, rest.slice(0, -'/git/pr'.length), url, principal, true);
      }
      if ((req.method === 'GET' || req.method === 'POST') && rest.endsWith('/git')) {
        return this.handleSessionGit(req, res, rest.slice(0, -'/git'.length), url, principal);
      }
      if (req.method === 'GET' && rest.endsWith('/files')) {
        return this.handleSessionFiles(res, rest.slice(0, -'/files'.length), url, principal);
      }
      if (req.method === 'GET' && rest.endsWith('/diff')) {
        return this.handleSessionDiff(res, rest.slice(0, -'/diff'.length), principal);
      }
      if (req.method === 'GET' && rest.endsWith('/commands')) {
        return this.handleSessionCommands(res, rest.slice(0, -'/commands'.length), url, principal);
      }
      if (req.method === 'GET' && rest.endsWith('/turns/image')) {
        return this.handleSessionTurnImage(req, res, rest.slice(0, -'/turns/image'.length), principal);
      }
      if (req.method === 'GET' && rest.endsWith('/turns/file')) {
        return this.handleSessionTurnFile(req, res, rest.slice(0, -'/turns/file'.length), principal);
      }
      if (req.method === 'GET' && rest.endsWith('/turns/block')) {
        return this.handleSessionTurnBlock(req, res, rest.slice(0, -'/turns/block'.length));
      }
      if (req.method === 'GET' && rest.endsWith('/turns')) {
        return this.handleSessionTurns(req, res, rest.slice(0, -'/turns'.length), principal);
      }
      if (req.method === 'POST' && rest.endsWith('/resize')) {
        return this.handleSessionResize(req, res, rest.slice(0, -'/resize'.length), principal);
      }
      if (req.method === 'DELETE') {
        return this.handleSessionDelete(res, rest, principal);
      }
    }
    if (req.method === 'GET' && p === '/api/agent-launch-options') {
      if (!this.mayInput(principal)) return this.refuseInput(res,principal,'Agent launch requires input permission');
      if (!this.deps.agentLaunchOptions) return this.json(res,503,{error:'agent-launch-unavailable'});
      const workspaceId = url.searchParams.get('workspaceId') ?? '';
      const accountId = url.searchParams.get('accountId');
      if (accountId !== null) {
        if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
        const parsed = parsePaneAccountFields({accountId,...(workspaceId ? {workspaceId} : {})});
        if (!parsed.ok) return this.json(res,400,{error:parsed.error,effect:'none'});
      }
      if (workspaceId) { const bad = this.rejectWorkspaceId(workspaceId,principal); if (bad) return this.json(res,400,bad); }
      void (async () => {
        // Every answer below follows a desktop round trip, so an account
        // answer is given only to a caller that still holds the grant.
        const stillAuthorized = async () => {
          const now = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
          return now.ok && this.mayInput(now.principal);
        };
        const chosen = accountId === null ? null : await resolvePaneAccount(this.availableDesktop(),workspaceId,accountId);
        if (chosen && !await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
        if (chosen && !chosen.ok) return this.json(res,chosen.refusal.status,chosen.refusal.body);
        let agents: AgentLaunchOptions[];
        try { agents = await this.agentOptionsForWorkspace(workspaceId,chosen?.account); }
        catch (error) {
          const failure = paneAccountFailure(error);
          if (!failure) throw error;
          if (chosen && !await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
          return this.json(res,failure.status,failure.body);
        }
        if (chosen && !await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
        return this.json(res,200,{agents},{'Cache-Control':'no-store'});
      })().catch(() => this.json(res,503,{error:'agent-launch-unavailable'}));
      return;
    }
    if (req.method === 'GET' && p === '/api/folders') {
      // Folder names under home, for choosing where a new pane starts. The
      // pane it feeds already needs input permission, so the picker does too.
      if (!this.mayInput(principal)) return this.refuseInput(res,principal,'Folder browsing requires input permission');
      void listFolders(url.searchParams.get('path') ?? undefined, { hidden: url.searchParams.get('hidden') === '1' })
        .then(listing => this.json(res,200,listing,{'Cache-Control':'no-store'}))
        .catch(error => error instanceof FolderBrowseError
          ? this.json(res,error.status,{error:error.tag})
          : this.json(res,500,{error:'folder-list-failed'}));
      return;
    }
    if (req.method === 'GET' && p.startsWith('/api/desktop-workspaces/') && p.endsWith('/browser/stream')) {
      void this.handleBrowserStream(req,res,p.slice('/api/desktop-workspaces/'.length,-'/browser/stream'.length),url,principal,'workspace');
      return;
    }
    if ((req.method === 'GET' || req.method === 'POST') && p.startsWith('/api/desktop-workspaces/') && p.endsWith('/browser')) {
      void this.handleWorkspaceBrowser(req,res,p.slice('/api/desktop-workspaces/'.length,-'/browser'.length),url,principal);
      return;
    }
    if (req.method === 'GET' && p.startsWith(FLEET_TICKET_ROUTE_PREFIX)) {
      void fleetTicketDetailResponse(p.slice(FLEET_TICKET_ROUTE_PREFIX.length), { allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop() })
        .then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store'}));
      return;
    }
    const roomAttachmentRoute = req.method === 'GET' ? ROOM_ATTACHMENT_ROUTE.exec(p) : null;
    if (roomAttachmentRoute) {
      void roomAttachmentResponse(roomAttachmentRoute[1], roomAttachmentRoute[2], url.searchParams, {
        allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop(), roomAttachmentsDir: this.deps.roomAttachmentsDir,
      }).then((r) => {
        if (!('bytes' in r)) return this.json(res, r.status, r.body, { 'Cache-Control': 'no-store' });
        res.writeHead(200, {
          ...this.securityHeaders(),
          'Content-Type': r.contentType,
          'Content-Length': String(r.bytes.length),
          'Content-Disposition': 'inline',
          'Cache-Control': 'no-store',
          // Inert even if opened as a document.
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        res.end(r.bytes);
      }).catch((err: unknown) => this.failRequest(res, err));
      return;
    }
    const roomFileRoute = req.method === 'GET' ? ROOM_FILE_ROUTE.exec(p) : null;
    if (roomFileRoute) {
      const caller = principal.kind === 'device' ? principal.deviceId : 'operator';
      const open = this.roomFileStreams.get(caller) ?? 0;
      if (open >= ROOM_FILE_STREAMS_PER_CALLER) {
        this.json(res, 429, { error: 'too-many-downloads' }, { 'Cache-Control': 'no-store', 'Retry-After': '1' });
        return;
      }
      this.roomFileStreams.set(caller, open + 1);
      void roomFileResponse(roomFileRoute[1], roomFileRoute[2], {
        allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop(), roomFilesDir: this.deps.roomFilesDir,
      }).then((r) => {
        if (!('handle' in r)) return this.json(res, r.status, r.body, { 'Cache-Control': 'no-store' });
        return sendRoomFile(res, r, this.securityHeaders());
      }).catch((err: unknown) => this.failRequest(res, err)).finally(() => {
        const left = (this.roomFileStreams.get(caller) ?? 1) - 1;
        if (left > 0) this.roomFileStreams.set(caller, left);
        else this.roomFileStreams.delete(caller);
      });
      return;
    }
    const roomsRoute = req.method === 'GET' ? ROOMS_ROUTE.exec(p) : null;
    if (roomsRoute) {
      void roomsResponse(roomsRoute[1], roomsRoute[2] as 'threads' | 'cards', url.searchParams, { allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop() })
        .then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store'}));
      return;
    }
    // A bot's approval request: read by any caller, decided by the operator
    // or a device with an explicit input grant (botApprovals.ts).
    const botApprovalRoute = BOT_APPROVALS_ROUTE.exec(p);
    if (botApprovalRoute && ((req.method === 'GET' && !botApprovalRoute[2]) || (req.method === 'POST' && botApprovalRoute[2]))) {
      const caller = this.botApprovalsCaller(principal);
      const readOnly = this.opts?.allowInput !== true;
      const reauthorize = async () => {
        const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
        return fresh.ok && sameCaller(principal, fresh.principal) ? this.botApprovalsCaller(fresh.principal) : null;
      };
      const answer = (body: unknown) => void botApprovalsResponse(botApprovalRoute[1], botApprovalRoute[2] ? 'decision' : 'get', body, { caller, desktop: this.availableDesktop(), readOnly, reauthorize })
        .then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store'}));
      if (req.method === 'GET') { answer(undefined); return; }
      // Refused before the body is read; checked again once it is in.
      const refused = botApprovalDecisionRefusal(caller, readOnly);
      if (refused) this.json(res,refused.status,refused.body,{'Cache-Control':'no-store'});
      else this.readJsonBody(req,res,answer);
      return;
    }
    // Browser help requests: listed from the daemon's table, answered by the
    // operator or a device with an explicit input grant (browserHelp.ts).
    if (req.method === 'GET' && p === BROWSER_HELP_LIST_ROUTE) {
      const r = browserHelpListResponse({
        allowTranscript: this.opts?.allowTranscript === true, desktop: this.availableDesktop(), table: this.deps.browserHelp?.() ?? null,
        isBrainPane: (ptyId) => this.isBrainApproval(ptyId),
        // A pane /api/sessions lists: a live session (listLiveSessions'
        // states); brain panes never get here (phoneRow answers them first).
        requesterSession: (ptyId) => {
          const managed = this.deps.sessionManager.getSession(ptyId);
          return managed && (managed.meta.state === 'attached' || managed.meta.state === 'detached') ? ptyId : undefined;
        },
      });
      return this.json(res, r.status, r.body, { 'Cache-Control': 'no-store' });
    }
    const browserHelpRoute = req.method === 'POST' ? BROWSER_HELP_DECISION_ROUTE.exec(p) : null;
    if (browserHelpRoute) {
      const caller = this.botApprovalsCaller(principal);
      const gates = { readOnly: this.opts?.allowInput !== true, allowTranscript: this.opts?.allowTranscript === true };
      const reauthorize = async () => {
        const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
        return fresh.ok && sameCaller(principal, fresh.principal) ? this.botApprovalsCaller(fresh.principal) : null;
      };
      // Refused before the body is read; checked again once it is in.
      const refused = browserHelpDecisionRefusal(caller, gates);
      if (refused) this.json(res,refused.status,refused.body,{'Cache-Control':'no-store'});
      else this.readJsonBody(req,res,(body: unknown) => void browserHelpDecisionResponse(browserHelpRoute[1], body, {
        caller, desktop: this.availableDesktop(), table: this.deps.browserHelp?.() ?? null, ...gates, reauthorize,
        isBrainPane: (ptyId) => this.isBrainApproval(ptyId),
      }).then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store'})));
      return;
    }
    // A stopped bot worker's Resume: the operator, or a device with an
    // explicit input grant, as for a bot approval's decision (workerResume.ts).
    const workerResumeRoute = req.method === 'POST' ? WORKER_RESUME_ROUTE.exec(p) : null;
    if (workerResumeRoute) {
      const caller = this.botApprovalsCaller(principal);
      const readOnly = this.opts?.allowInput !== true;
      const reauthorize = async () => {
        const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
        return fresh.ok && sameCaller(principal, fresh.principal) ? this.botApprovalsCaller(fresh.principal) : null;
      };
      // Refused before the body is read; checked again once it is in.
      const refused = workerResumeRefusal(caller, readOnly);
      if (refused) this.json(res,refused.status,refused.body,{'Cache-Control':'no-store'});
      else this.readJsonBody(req,res,(body: unknown) => void workerResumeResponse(workerResumeRoute[1], body, { caller, desktop: this.availableDesktop(), readOnly, reauthorize })
        .then(r => this.json(res,r.status,r.body,{'Cache-Control':'no-store',...r.headers})));
      return;
    }
    if ((req.method === 'GET' && p === '/api/desktop-workspaces') || (req.method === 'POST' && p === '/api/workspaces')) return this.handlePhoneWorkspaces(req,res,url,principal);
    if ((req.method === 'GET' || req.method === 'POST') && p === '/api/quick-commands') return this.handleQuickCommands(req,res,url,principal);
    if (req.method === 'GET' && p === '/api/stream') {
      return this.handleStream(req, res, url, principal);
    }
    if (req.method === 'GET' && p === '/api/events') {
      return wantsEventStream
        ? this.handleEventStream(req, res, url, principal)
        : this.handleEventBacklog(res, url);
    }
    if (req.method === 'POST' && p === '/api/stream-ticket') {
      const issued = this.issueStreamTicket(principal);
      if (!issued) {
        return this.json(res, 403, {
          error: 'tickets-are-for-devices',
          detail:
            'stream tickets exist so a paired device can open an EventSource, which cannot set headers. ' +
            'The operator token opens a stream with ?token= directly.',
        });
      }
      return this.json(res, 200, issued);
    }
    if (req.method === 'POST' && p === '/api/push-registration') {
      return this.handlePushRegistration(req, res, principal);
    }
    if (req.method === 'POST' && p === '/api/live-activity-registration') {
      return this.handleLiveActivityRegistration(req, res, principal);
    }
    const deviceRoute = /^\/api\/devices(?:\/([^/]+)\/(revoke|grants))?$/.exec(p);
    if (deviceRoute) {
      const [, rawId = '', verb] = deviceRoute;
      if (req.method === 'GET' && !verb) return this.handleDeviceList(res, principal);
      if (req.method === 'POST' && verb === 'revoke') return this.handleDeviceRevoke(res, rawId, principal);
      if (req.method === 'PATCH' && verb === 'grants') return this.handleDeviceGrants(req, res, rawId, principal);
    }
    if (req.method === 'POST' && p === '/api/input') {
      return this.handleInput(req, res, url, principal);
    }
    if (req.method === 'POST' && p === '/api/upload') {
      return this.handleUpload(req, res, url, principal);
    }
    if (req.method === 'POST' && p === '/api/upload-file') {
      const extension = req.headers['x-wmux-file-extension'] ?? 'bin';
      if (typeof extension !== 'string' || !/^[a-zA-Z0-9]{1,12}$/.test(extension)) {
        return this.json(res, 400, { error: 'invalid-file-extension' });
      }
      return this.handleUpload(req, res, url, principal, extension.toLowerCase());
    }
    if (req.method === 'GET' && p === '/api/approvals') {
      return this.handleApprovalsList(res, principal, {
        ...clientCaps(req),
        terminalPromptDetail: this.opts?.allowTranscript === true,
      });
    }
    // Before the `/api/approvals/:id` catch-all below, which would read
    // `:id/answer` as an id with a slash in it.
    const answerRoute = /^\/api\/approvals\/([^/]+)\/answer(?:\/([^/]+))?$/.exec(p);
    if (answerRoute && req.method === 'POST' && answerRoute[2] === undefined) {
      return this.handleApprovalAnswer(req, res, answerRoute[1]!, principal, url);
    }
    if (answerRoute && req.method === 'GET' && answerRoute[2] !== undefined) {
      return this.handleAnswerReceipt(res, answerRoute[1]!, answerRoute[2], principal);
    }
    if (req.method === 'GET' && p.startsWith('/api/approvals/') && p.endsWith('/detail')) {
      return this.handleApprovalDetail(req, res, p.slice('/api/approvals/'.length, -'/detail'.length), principal);
    }
    if (req.method === 'POST' && p.startsWith('/api/approvals/') && p.endsWith('/decline')) {
      return this.handleApprovalDecline(req, res, p.slice('/api/approvals/'.length, -'/decline'.length), principal, url);
    }
    if (req.method === 'POST' && p.startsWith('/api/approvals/')) {
      return this.handleApprovalResolve(req, res, p.slice('/api/approvals/'.length), principal, url);
    }
    // #783 — runtime escape hatch: stop holding tool calls for a remote answer,
    // from the next call on. This WIDENS what proceeds without remote review
    // (high-risk tools stop waiting for the phone), so it takes the same grant
    // as typing — a view-only device must not be able to disarm the gate
    // (review: Claude). `/api/gate/on` re-arms it, so the hatch is symmetric
    // and a phone that turned it off can put it back.
    if (req.method === 'POST' && (p === '/api/gate/off' || p === '/api/gate/on')) {
      if (!this.mayInput(principal)) {
        return this.refuseInput(
          res,
          principal,
          'disarming the permission gate lets tools run without remote review — it needs the same grant as typing',
        );
      }
      if (!this.deps.setGateEnabled) return this.json(res, 503, { error: 'gate control unavailable' });
      const enable = p === '/api/gate/on';
      this.deps.setGateEnabled(enable);
      // The gate is DAEMON-wide, so a phone that disarms it changes what every
      // other paired device is looking at. Without this push the other devices
      // keep showing the old toggle until something else makes them re-read
      // `/api/config`, which for a screen nobody navigated away from is never.
      this.broadcastGateState(enable);
      return this.json(res, 200, {
        ok: true,
        gateEnabled: enable,
        detail: enable
          ? 'gate on — gated tools wait for a remote answer again'
          : 'gate off — the next tool call proceeds without prompting',
      });
    }
    // Phone channel Inbox (contract §9) — read, read cursor and join. Reading and
    // acking work on a read-only server and for a read-only device (marking what
    // you read is part of reading); join is a write and needs the input grant.
    if (req.method === 'GET' && p === '/api/channels') {
      return this.handleChannelsList(res);
    }
    if (p.startsWith('/api/channels/')) {
      const rest = p.slice('/api/channels/'.length);
      if (req.method === 'GET' && rest.endsWith('/messages')) {
        return this.handleChannelsMessages(res, url, rest.slice(0, -'/messages'.length));
      }
      if (req.method === 'POST' && rest.endsWith('/ack')) {
        return this.handleChannelsAck(req, res, url, principal, rest.slice(0, -'/ack'.length));
      }
      if (req.method === 'POST' && rest.endsWith('/join')) {
        return this.handleChannelsJoin(res, principal, rest.slice(0, -'/join'.length));
      }
    }
    return this.json(res, 404, { error: 'not found' });
  }

  /** Last-resort 500 for a handler that threw or rejected. */
  private failRequest(res: http.ServerResponse, err: unknown): void {
    this.deps.log('warn', `[web] request handler threw: ${errMsg(err)}`);
    try {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    } catch {
      /* socket already gone */
    }
  }

  private listSessions(principal?: WebPrincipal): Array<{
    id: string;
    incarnationId?: string;
    cwd: string;
    /**
     * The directory the daemon actually spawned the pane in. `cwd` follows
     * OSC 7 and the prompt, so it can name a deleted worktree or a remote
     * path; this one existed when the shell started. Absent for a session
     * record written before the field existed.
     */
    spawnCwd?: string;
    cols: number;
    rows: number;
    state: string;
    agent: string | null;
    lastActivity: string;
    workspace?: string;
    /**
     * The pane's workspace id — the `WMUX_WORKSPACE_ID` main stamps at spawn,
     * the same provenance `/api/workspaces` groups by. Daemon-side, so it is
     * present with or without the desktop.
     */
    workspaceId?: string;
    /** Short program name (`pwsh`, `bash`) — what to call a pane with no agent. */
    shell?: string;
    /**
     * The agent the daemon last DETECTED running in this pane, as the canonical
     * slug (`claude`, `codex`, …) — #1319.
     *
     * `agent` above is a mixed vocabulary: creation-time role metadata when the
     * pane has any, otherwise this same slug, otherwise null. A client holding
     * only that field cannot tell "Codex" the role label from `codex` the
     * detection, and cannot tell a plain shell from an agent whose role was
     * never stamped — which is how every shell pane's chip collapsed to the
     * word "pane". This says one thing and says it in one vocabulary.
     *
     * Nothing new is exposed: the same value already reaches the phone through
     * `agent`'s fallback.
     *
     * STICKY, and that is the one thing a client must know about it. It is the
     * persisted last detection, so it outlives the agent process and every
     * reboot — `/api/workspaces` refuses this very field for exactly that
     * reason (a ROSTER row has to vanish when its agent exits). Here it is a
     * LABEL and stickiness is the point: a pane that ran Claude is still "the
     * Claude pane" while the shell sits at a prompt. It answers "what is this
     * pane", never "is an agent running right now" — `liveness` below and the
     * `agent.liveness` frames answer that, and a client that reads this one as
     * presence will show a dead agent as alive forever.
     *
     * Typed `string` on the wire rather than the `AgentSlug` union it comes
     * from: the daemon rehydrates the field from persisted JSON without
     * re-validating it (`src/daemon/index.ts` recovery path), so promising a
     * closed 9-value set here would strand a client that switched on it. Treat
     * an unrecognised value as "some agent", the same additive rule the
     * liveness `state` union follows.
     */
    lastDetectedAgent?: string;
    /**
     * Whether the pane's agent is running right now: the PRESENCE answer that
     * `agent` and `lastDetectedAgent` refuse to be. `agentAliveVerdict` decides
     * it from the daemon's canonical agent state, the same reading a Claude or
     * Codex transcript binding's `/turns` `agentAlive` is built on. `/turns`
     * also requires the live agent to own the bound conversation, so row false
     * implies `/turns` false and `/turns` true implies row true, never the
     * reverse. A live chat-v2 record answers from its driver instead, as its
     * `/turns` does (see agentAliveRow). Map reads only: no process scan.
     *
     * `true`: a live, attributed process of the pane's agent. `false`: the
     * daemon names no agent for the pane (shell back at its prompt, agent
     * exited, or no evidence of one at all), whatever `agent` still says.
     * ABSENT: the daemon cannot tell, or predates the field. An agent is named
     * but no live process proves it yet, as for a moment after a launch.
     */
    agentAlive?: boolean;
    /**
     * Last segment of `cwd` — the phone's label of last resort (#1319). See
     * `cwdLeafOf`. Absent for a pane whose cwd is empty or a bare root.
     *
     * Deliberately ONE segment, which is what the issue asked for and what the
     * field name promises. The bundled browser client builds its own row label
     * from the last TWO segments (`shortenCwd` in `frontend/app.js`); that is a
     * client's presentation choice and is left alone rather than renamed into
     * this contract.
     */
    cwdLeaf?: string;
    /**
     * What the pane's agent is doing, when the daemon has seen a liveness
     * signal for it recently enough to believe. ADDITIVE and OPTIONAL: absent
     * means "not known", never "idle".
     *
     * See `latestLiveness` for why this is a deliberate widening of a
     * watcher-only channel, and `livenessSummary` for what is withheld.
     */
    liveness?: { state: AgentLivenessState; at: number };
    /**
     * Contract v-next item 1: the pane's last turn failure, until the next turn
     * starts. `message` only on a server started with `--allow-transcript`.
     */
    lastFailure?: TurnFailure;
    /**
     * The agent's last message to the human, flattened to one line and cut to
     * `LAST_ASSISTANT_GRAPHEMES`. Present only on a server started with
     * `--allow-transcript` — it is conversation content, and it rides the same
     * grant `/api/sessions/:id/turns` does.
     *
     * ABSENT UNTIL READ. The transcript tail is read off the event loop, so the
     * first poll after a pane's transcript changes carries no field and the
     * next one carries the new text. A polled list may lag by one poll; it may
     * not hold the HTTP surface behind a disk read.
     */
    lastAssistantText?: string;
    /**
     * The daemon recovered this pane after its own restart and is holding its
     * output until a viewer attaches. Opening the pane's stream or sending it
     * input activates it; the held output (the shell's prompt) then arrives as
     * live bytes.
     */
    deferred: boolean;
  }> {
    const sessions = this.deps.sessionManager.listLiveSessions();
    // Against the FULL live set, not the filtered rows: the brain pane is
    // excluded from the list but is a real session, and evicting its entries
    // here would just make the next liveness signal re-create them.
    this.evictClosedSessionState(new Set(sessions.map((s) => s.id)));
    const reads = { left: MAX_LAST_ASSISTANT_READS_PER_POLL };
    return sessions
      // The orchestrator brain's own TUI is not a worker pane: it must not show
      // up in the phone's pane list (nor be attachable/approvable from there),
      // exactly as the fleet pane listing already excludes it. Same shared
      // predicate — env marker first, id prefix as the fallback.
      .filter((s) => !isBrainPty({ id: s.id, env: s.env }))
      .map((s) => ({
        id: s.id,
        incarnationId: this.deps.sessionManager.getSession(s.id)?.meta.incarnationId,
        cwd: s.cwd,
        ...spawnCwdOf(this.deps.sessionManager.getSession(s.id)?.meta.spawnCwd),
        cols: s.cols,
        rows: s.rows,
        state: s.state,
        agent: s.agent?.displayName ?? s.lastDetectedAgent ?? null,
        lastActivity: s.lastActivity,
        ...(s.lastDetectedAgent ? { lastDetectedAgent: s.lastDetectedAgent } : {}),
        ...this.agentAliveRow(s.id),
        ...cwdLeafOf(s.cwd),
        ...workspaceLabelOf(s.env),
        ...workspaceIdOf(s.env),
        ...shellLabelOf(s.cmd),
        ...this.handoffRow(this.deps.sessionManager.getSession(s.id)?.meta.handoffFrom, principal),
        ...this.livenessSummary(s.id),
        ...this.lastFailureSummary(s.id),
        ...this.lastAssistantSummary(s.id, reads),
        deferred: this.deps.sessionManager.getSession(s.id)?.deferred === true,
      }));
  }

  /**
   * Drop per-session snapshot state for panes that are no longer live.
   *
   * `DELETE /api/sessions/:id` cleans up its own pane, but that is not the only
   * way a pane ends: a process exits, a machine sleeps, an agent is killed. The
   * web server does not observe PTY exit (it subscribes to `session:critical` /
   * `session:notification`, neither of which is a death), so without this sweep
   * a long-lived daemon accumulates one liveness entry and one cached preview
   * per pane it has ever seen. `/api/sessions` is the natural place for it:
   * it already has the authoritative live set in hand.
   *
   * In-flight reads are dropped from the set but not cancelled — the read
   * itself checks the session is still there before it writes a cache entry.
   */
  private evictClosedSessionState(liveIds: Set<string>): void {
    for (const id of this.latestLiveness.keys()) {
      if (!liveIds.has(id)) this.latestLiveness.delete(id);
    }
    for (const id of this.lastAssistantCache.keys()) {
      if (!liveIds.has(id)) this.lastAssistantCache.delete(id);
    }
    for (const id of this.lastAssistantReads) {
      if (!liveIds.has(id)) this.lastAssistantReads.delete(id);
    }
  }

  /**
   * The list row's `agentAlive`, or nothing. A live chat-v2 record answers
   * `/turns` from its driver (a daemon child, not the pane shell's), so the row
   * reads that record too; every other pane reads the canonical agent state.
   */
  private agentAliveRow(sessionId: string): { agentAlive?: boolean } {
    const agentAlive = chatV2AgentAlive(this.deps.chatV2?.()?.bindingForPane(sessionId))
      ?? agentAliveVerdict(this.deps.agentState?.(sessionId));
    return agentAlive === undefined ? {} : { agentAlive };
  }

  /** The list row's `lastFailure`, without `message` unless the transcript grant is held. */
  private lastFailureSummary(sessionId: string): { lastFailure?: TurnFailure } {
    const held = this.deps.turnFailure?.(sessionId);
    if (!held) return {};
    return { lastFailure: this.opts?.allowTranscript === true ? { ...held.failure } : withoutMessage(held.failure) };
  }

  /**
   * The list row's view of a pane's liveness, or nothing.
   *
   * `tool` — the name of the tool the agent is running — is deliberately NOT
   * carried. It is agent-authored text off the hook pipe, and the SSE channel
   * that does carry it only ever reaches a device that already opened the
   * pane's turn view. Widening the STATE to every paired device is the point of
   * the field; widening what the pane is typing is not.
   */
  private livenessSummary(sessionId: string): { liveness?: { state: AgentLivenessState; at: number } } {
    const seen = this.latestLiveness.get(sessionId);
    if (!seen) return {};
    const working = seen.state === 'busy' || seen.state === 'tool';
    if (working && this.now() - seen.at > LIVENESS_SNAPSHOT_STALE_MS) return {};
    return { liveness: { state: seen.state, at: seen.at } };
  }

  /**
   * The list row's one-line summary of the agent's last message, or nothing.
   *
   * Gated on `--allow-transcript`, the same grant `/api/sessions/:id/turns`
   * refuses without (`transcript-disabled:`) — this is a shorter serving of
   * exactly the same content, so it cannot be readable where that route is not.
   * A daemon with no projector wired has no path to read and returns nothing,
   * matching that route's 503 rather than inventing a fallback.
   */
  private lastAssistantSummary(
    sessionId: string,
    reads: { left: number },
  ): { lastAssistantText?: string } {
    if (this.opts?.allowTranscript !== true) return {};
    const projector = this.deps.projector?.() ?? null;
    if (!projector) return {};
    // ONE resolve, not two. `status()` and `transcriptPath()` both walk the
    // resume binding and both re-run the containment check, and calling them
    // together on every row of every poll doubles that for a size and an mtime
    // this can stat for itself.
    const transcriptPath = projector.transcriptPath(sessionId);
    if (!transcriptPath) return {};
    // lstat ONLY — no open, no read. A stat is a constant-time metadata call
    // (the same one the projector's own watch fallback polls with); it is the
    // 256 KB read that may not happen on this thread. lstat and a regular-file
    // check for the same reason the reader does it: a FIFO must never be
    // opened here.
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(transcriptPath);
    } catch {
      return {}; // purged, rotated away, unmounted — the pane simply has no preview
    }
    if (!stat.isFile()) return {};
    // NUL-delimited: a path may contain anything a filename may contain, and
    // concatenating without a separator lets two different (path, size) pairs
    // collide into one key.
    const key = `${transcriptPath}\u0000${stat.size}\u0000${stat.mtimeMs}`;
    const cached = this.lastAssistantCache.get(sessionId);
    if (cached?.key === key) {
      return cached.text === null ? {} : { lastAssistantText: cached.text };
    }
    // Miss: answer WITHOUT the field and read in the background. The previous
    // text is deliberately not served — it belongs to a transcript that has
    // since changed, and a stale last message is exactly the lie this field
    // exists to remove. The next poll carries the fresh one.
    if (reads.left > 0 && !this.lastAssistantReads.has(sessionId)) {
      reads.left -= 1;
      this.startLastAssistantRead(sessionId, transcriptPath, key);
    }
    return {};
  }

  /** Read one pane's transcript tail off the event loop and memoize the result. */
  private startLastAssistantRead(sessionId: string, transcriptPath: string, key: string): void {
    this.lastAssistantReads.add(sessionId);
    // Bounded (256 KB tail) and null on every failure — see
    // lastAssistantMessage.ts, including why it lstats before it opens.
    void readLastAssistantMessageAsync(transcriptPath)
      .then((message) => {
        // The pane may have closed while the disk was busy. Writing the entry
        // now would re-create exactly what `evictClosedSessionState` just swept.
        if (!this.deps.sessionManager.getSession(sessionId)) return;
        const text = message ? assistantPreview(message.text) : null;
        this.lastAssistantCache.set(sessionId, { key, text });
      })
      .catch(() => {
        /* best-effort: a pane with no preview is a normal row */
      })
      .finally(() => {
        this.lastAssistantReads.delete(sessionId);
      });
  }

  /**
   * `GET /api/workspaces` — live workspaces, derived from session env.
   *
   * Same provenance as `rejectWorkspaceId` (main force-stamps
   * `WMUX_WORKSPACE_ID` at spawn; the daemon persists the resolved env), so a
   * workspace exists here iff at least one live pane runs in it. The uuid id
   * IS surfaced (and `/api/sessions` carries it as `workspaceId`, never as
   * the `workspace` label) because attach needs an address, and this route
   * sits behind the same bearer auth that already exposes full scrollback.
   *
   * While the desktop is attached, each row also carries the sidebar's own
   * fields (see `desktopSidebar`), merged onto rows this list already holds.
   */
  private async handleWorkspacesList(res: http.ServerResponse): Promise<void> {
    const [sidebar] = await Promise.all([this.desktopSidebar(), this.deps.beforeResumeStates?.()]);
    const byId = new Map<string, { id: string; name: string; panes: (RemotePaneSummary & { lastActivity?: string })[] }>();
    // Workspaces holding a brain pane, so the empty rows below never list one.
    const brainWorkspaces = new Set<string>();
    for (const s of this.deps.sessionManager.listLiveSessions()) {
      // Same exclusion as /api/sessions: the orchestrator brain pane must be
      // neither listed nor allowed to synthesize a phantom workspace row.
      if (isBrainPty({ id: s.id, env: s.env })) {
        const brainWs = s.env?.[ENV_KEYS.WORKSPACE_ID];
        if (typeof brainWs === 'string' && brainWs) brainWorkspaces.add(brainWs);
        continue;
      }
      const id = s.env?.[ENV_KEYS.WORKSPACE_ID];
      if (typeof id !== 'string' || !id) continue; // no workspace id → unaddressable, omitted
      const entry = byId.get(id) ?? { id, name: '', panes: [] };
      if (!entry.name) {
        const n = s.env?.[ENV_KEYS.WORKSPACE_NAME];
        if (typeof n === 'string' && n.trim()) entry.name = n.trim();
      }
      entry.panes.push({
        sessionId: s.id,
        ...shellLabelOf(s.cmd),
        ...(s.cwd ? { cwd: s.cwd } : {}),
        // The session's last output stamp (ISO), so a viewer can draw the
        // host sidebar's idle label. Additive-optional.
        ...(typeof s.lastActivity === 'string' && s.lastActivity ? { lastActivity: s.lastActivity } : {}),
        // #1163 — per-session agent metadata, so the attaching desktop's
        // roster can count remote agents. The name is creation-time role
        // metadata, then the daemon's CANONICAL answer (the one
        // daemon.getAgentName gives the desktop). Never the raw detector
        // (sticky screen truth after exit) nor the persisted slug (outlives
        // the agent and every reboot): a remote row must vanish when its agent
        // exits, exactly as a local one does. Both fields stay absent when
        // nothing is known — additive-optional.
        // #1342 — the resume half of local/remote parity. The host decides the
        // cwd question (the desktop cannot compare a path on another machine)
        // and the transcript path NEVER leaves this process: it is a host-local
        // filesystem path with no meaning to the attaching desktop, and the
        // binding's existence probe has already used it here.
        ...(() => {
          const resume = this.deps.resumeState?.(s.id);
          if (!resume) return {};
          return {
            ...(resume.binding ? { resume: resumeInfoOf(resume.binding, s.cwd) } : {}),
            ...(typeof resume.commandRunning === 'boolean'
              ? { commandRunning: resume.commandRunning }
              : {}),
            ...(typeof resume.agentProcessAlive === 'boolean'
              ? { agentProcessAlive: resume.agentProcessAlive }
              : {}),
          };
        })(),
        ...(() => {
          const state = this.deps.agentState?.(s.id);
          const agentName = s.agent?.displayName ?? state?.agentName ?? null;
          // #1754 — the canonical answer as a slug, never the role label (and
          // never hidden by an empty one): a mirror keys native Windows
          // Codex's newline on it, and it drops when the agent exits.
          const agentSlug = agentDisplayToSlug(state?.agentName ?? '');
          if (!agentName) return agentSlug ? { agentSlug } : {};
          return {
            agentName,
            ...(state && isRemoteAgentStatus(state.agentStatus) ? { agentStatus: state.agentStatus } : {}),
            ...(agentSlug ? { agentSlug } : {}),
          };
        })(),
        // #1754 — the other two facts that newline needs, as the local pane
        // reads them: the PTY's OS, and whether its shell enters WSL (the
        // local pane's predicate, over the same `cmd`). Additive-optional.
        hostPlatform: process.platform,
        wsl: s.wslTarget !== undefined || isWslShell(s.cmd),
      });
      byId.set(id, entry);
    }
    const workspaces = [...byId.values()]
      .map((w) => ({ ...w, panes: w.panes.sort((a, b) => a.sessionId.localeCompare(b.sessionId)) }))
      // Named workspaces sort first, alphabetically; unnamed ones sort last.
      // An explicit boolean tiebreak (not a '￿' sentinel) because ICU
      // collation may treat noncharacters as ignorable, which would invert
      // the unnamed-last intent depending on locale.
      .sort((a, b) => {
        const aUnnamed = a.name === '';
        const bUnnamed = b.name === '';
        if (aUnnamed !== bUnnamed) return aUnnamed ? 1 : -1;
        return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      });
    if (!sidebar) return this.json(res, 200, { workspaces });
    // Merged onto the daemon's own rows only: a workspace still exists here iff
    // a live, non-brain pane runs in it, and the desktop cannot add one.
    const fields = new Map(sidebar.workspaces.map((w) => [w.id, w]));
    // Desktop pane ids of the sessions this reply lists, each under the
    // workspace both sides agree it runs in: the only panes a task may be
    // filed under.
    const sidebarPanes = new Map(sidebar.panes.map((p) => [p.ptyId, p]));
    const listedPanes = new Map<string, string>();
    for (const w of workspaces) {
      for (const pane of w.panes) {
        const label = sidebarPanes.get(pane.sessionId);
        if (label?.paneId !== undefined && label.workspaceId === w.id) listedPanes.set(label.paneId, w.id);
      }
    }
    const nesting = phoneTaskNesting(sidebar.workspaces, new Set(byId.keys()), listedPanes);
    const botWorkers = botWorkerIndex(sidebar);
    const merged = workspaces.map((w) => {
      const extra = fields.get(w.id);
      const panes = w.panes.map((pane) => {
        const label = sidebarPanes.get(pane.sessionId);
        // The desktop's own pane name ("w1-1" or its label) and tab title,
        // as its sidebar draws them. Additive-optional, like paneId.
        // Who holds the pane rides with the workspace agreement alone: it
        // stays when the budget dropped the pane ids.
        const held = label?.hand !== undefined && label.workspaceId === w.id ? { hand: label.hand } : {};
        return label?.paneId !== undefined && label.workspaceId === w.id
          ? {
              ...pane,
              paneId: label.paneId,
              ...(label.paneName ? { paneName: label.paneName } : {}),
              ...(label.surfaceTitle ? { surfaceTitle: label.surfaceTitle } : {}),
              ...held,
            }
          : { ...pane, ...held };
      });
      return extra
        ? {
            ...w,
            panes,
            ...sidebarWorkspaceFields(extra, nesting.nested.get(w.id), nesting.summaries.get(w.id), nesting.placement.get(w.id), nesting.deep.get(w.id)),
            // The tree may name only this row's own sessions (see phoneWorkspaceLayout).
            ...(extra.layout ? { layout: phoneWorkspaceLayout(extra.layout, w.panes.map((pane) => pane.sessionId)) } : {}),
            ...hqRole(sidebar, w.id),
            ...botWorkerField(botWorkers, w.id),
          }
        : { ...w, panes, ...hqRole(sidebar, w.id), ...botWorkerField(botWorkers, w.id) };
    });
    // Workspaces the desktop shows that have no live terminal: listed as
    // `empty: true` rows with no panes (and no name or layout — the snapshot
    // carries neither, and a name only arrives with a session's env), after
    // the live ones. Moa's HQ is never one: its only pane is the brain, which
    // must not synthesize a row, and neither does a fan-out task workspace
    // (it nests under its owner), nor one the desktop still lists a pane for
    // (a hidden brain pane, or one whose session is gone). No desktop
    // (locked, occluded, headless), no empty rows: this list cannot know
    // about them.
    const paneWorkspaces = new Set(sidebar.panes.map((p) => p.workspaceId));
    const empty = sidebar.workspaces
      .filter((w) => !byId.has(w.id) && !brainWorkspaces.has(w.id) && !paneWorkspaces.has(w.id) && w.id !== sidebar.hqWorkspaceId && w.task === undefined)
      .map((w) => ({ id: w.id, name: '', panes: [], empty: true as const, ...sidebarWorkspaceFields(w, undefined, undefined, undefined) }));
    // Only an id this reply lists, so the active workspace cannot name one the
    // phone is not allowed to see (a brain-only workspace, for one).
    const active = sidebar.activeWorkspaceId;
    return this.json(res, 200, {
      workspaces: [...merged, ...empty],
      ...(active && byId.has(active) ? { activeWorkspaceId: active } : {}),
      // Not limited to the listed rows: a finished job's workspace is often
      // closed by then, and its id names nothing the phone may not see.
      ...(sidebar.moaDelegations !== undefined ? { moaDelegations: sidebar.moaDelegations } : {}),
      ...fleetTicketsFields(sidebar, this.opts?.allowTranscript === true),
    });
  }

  /**
   * `GET /api/sessions` — the pane list, with the desktop sidebar's per-pane
   * labels merged by ptyId when the desktop answers in time. Brain panes are
   * already gone from `listSessions`, and nothing is added for a ptyId the
   * list does not hold.
   */
  private async handleSessionsList(res: http.ServerResponse, principal?: WebPrincipal): Promise<void> {
    const sidebar = await this.desktopSidebar();
    const sessions = this.listSessions(principal);
    if (!sidebar) return this.json(res, 200, { sessions });
    const labels = new Map(sidebar.panes.map((p) => [p.ptyId, p]));
    const botWorkers = botWorkerIndex(sidebar);
    const stepsShown = new Set<unknown>((sidebar.botWorkers ?? []).filter((w) => w.showSteps).map((w) => w.workspaceId));
    const stepsUntil = performance.now() + WORKER_STEPS_BUDGET_MS;
    return this.json(res, 200, {
      sessions: sessions.map((s) => {
        const pane = labels.get(s.id);
        // By the daemon's own record of the session's workspace, label or not
        // (a bot worker's panes are never labeled: the desktop leaves them out).
        const worker = botWorkerField(botWorkers, s.workspaceId).botWorker;
        const steps = worker && stepsShown.has(s.workspaceId) ? this.workerStepsOf(s.id, stepsUntil) : null;
        const role = { ...hqRole(sidebar, s.workspaceId), ...(worker ? { botWorker: { ...worker, ...(steps ? { steps } : {}) } } : {}) };
        if (!pane) return { ...s, ...role };
        return {
          ...s,
          // Same rule as /api/workspaces: a pane id only where the desktop and
          // this daemon agree which workspace the session runs in.
          ...(pane.paneId !== undefined && pane.workspaceId === s.workspaceId ? { paneId: pane.paneId } : {}),
          ...(pane.surfaceTitle !== undefined ? { surfaceTitle: pane.surfaceTitle } : {}),
          ...(pane.paneName !== undefined ? { paneName: pane.paneName } : {}),
          // Who holds the pane, where both sides agree on its workspace.
          ...(pane.hand !== undefined && pane.workspaceId === s.workspaceId ? { hand: pane.hand } : {}),
          ...role,
        };
      }),
    });
  }

  /**
   * A bot worker's steps for its pane's row (shared/workerNow.ts). They say
   * what its conversation holds, so they need the grant that conversation
   * needs (`--allow-transcript`), and main's word that they may be shown
   * (PhoneSidebarBotWorker.showSteps).
   */
  private workerStepsOf(sessionId: string, until: number): PhoneWorkerSteps | null {
    const left = until - performance.now();
    if (this.opts?.allowTranscript !== true || left <= 0) return null;
    const file = this.deps.projector?.()?.sentFileBinding(sessionId);
    const steps = file ? this.workerSteps.read(file.transcriptPath, file.agent, left) : null;
    if (!steps || steps === 'reading' || steps.count === 0 || steps.startedAt === undefined || steps.lastAt === undefined) return null;
    const last = steps.recent[steps.recent.length - 1];
    return { count: steps.count, seconds: Math.max(0, Math.floor((steps.lastAt - steps.startedAt) / 1000)), ...(last ? { last } : {}) };
  }

  /** GET /api/agent-env: this PC's agent environment summary, from the desktop, in the reader's bounds. */
  private async handleAgentEnv(res: http.ServerResponse): Promise<void> {
    const desktop = this.availableDesktop();
    if (!desktop || !desktop.supports(AGENT_ENV_COMMAND)) return this.json(res, 503, { error: 'desktop-unavailable' });
    let reply: unknown;
    try {
      reply = await desktop.request(AGENT_ENV_COMMAND, {});
    } catch (err) {
      return this.json(res, 503, { error: err instanceof DesktopPhoneError ? err.tag : 'desktop-unavailable' });
    }
    // Main's answer goes out only in the shape and bounds a reader enforces.
    const summary = parseAgentEnvSummary(reply);
    return summary ? this.json(res, 200, summary) : this.json(res, 503, { error: 'desktop-unavailable' });
  }

  /**
   * The desktop sidebar snapshot for the two polled list routes, or null.
   * Stale-while-revalidate (see DESKTOP_SIDEBAR_TTL_MS): answers from the
   * current snapshot at once and refreshes it in the background; only a poll
   * with no snapshot at all may wait, and only until the shared first-paint
   * deadline. Never rejects: a list route must not fail because the desktop did.
   */
  private async desktopSidebar(): Promise<PhoneSidebarSnapshot | null> {
    const desktop = this.availableDesktop();
    if (!desktop) {
      // Gone, not slow: its fields go with it.
      this.desktopSidebarCache = null;
      return null;
    }
    const now = this.now();
    const cached = this.desktopSidebarCache;
    if ((!cached || now - cached.at >= DESKTOP_SIDEBAR_TTL_MS) && now - this.desktopSidebarFailedAt >= DESKTOP_SIDEBAR_RETRY_MS) {
      this.refreshDesktopSidebar(desktop);
    }
    if (cached && now - cached.at <= DESKTOP_SIDEBAR_MAX_STALE_MS) return cached.value;
    // No servable snapshot: none yet, or one too old to serve as-is. "Too old"
    // is usually NOT a failing desktop — it is a quiet spell with nobody
    // polling, so nothing refreshed it (a phone in the background, a client
    // polling every 15 s). That case must paint like a first poll: the refresh
    // just started above, so wait for it until the shared first-paint
    // deadline. A desktop that is actually failing is in back-off with no
    // refresh running, and answers at once without the fields.
    const inFlight = this.desktopSidebarInFlight;
    if (!inFlight) return null;
    const firstPaintMs = this.deps.desktopSidebarFirstPaintMs ?? DESKTOP_SIDEBAR_FIRST_PAINT_MS;
    const remaining = inFlight.startedAt + firstPaintMs - now;
    if (remaining <= 0) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([inFlight.promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); })]);
    clearTimeout(timer);
    const fresh = this.desktopSidebarCache;
    return fresh && this.now() - fresh.at <= DESKTOP_SIDEBAR_MAX_STALE_MS ? fresh.value : null;
  }

  /**
   * Log what the sidebar parse dropped — reason tags only, never values —
   * when the set of reasons changes, not on every refresh (one a second while
   * a phone polls).
   */
  private warnDesktopSidebar(summary: string): void {
    if (summary === this.desktopSidebarLastWarning) return;
    this.desktopSidebarLastWarning = summary;
    if (summary) this.deps.log('warn', `[web] desktop sidebar fields left out: ${summary}`);
  }

  /** Start the single background refresh, unless one is already running. */
  private refreshDesktopSidebar(desktop: DesktopPhoneBridge): void {
    if (this.desktopSidebarInFlight) return;
    const generation = this.desktopSidebarGeneration;
    const entry: { promise: Promise<void>; startedAt: number } = { promise: Promise.resolve(), startedAt: this.now() };
    entry.promise = desktop.request('workspaces.list', {})
      .then(
        (reply) => {
          if (generation !== this.desktopSidebarGeneration) return;
          const raw = (reply as { sidebar?: unknown } | null)?.sidebar;
          const drops = createSidebarDropLog();
          const value = parsePhoneSidebarSnapshot(raw, drops.report);
          if (!value && raw !== undefined) drops.report('sidebar.notSnapshot');
          this.warnDesktopSidebar(drops.summary());
          if (value) {
            const wasFactory = factoryOn(this.desktopSidebarCache?.value ?? null);
            this.desktopSidebarCache = { at: this.now(), value };
            this.desktopSidebarFailedAt = 0;
            // The `moa` event names no pane while the factory is on: a switch
            // either way re-sends it.
            if (factoryOn(value) !== wasFactory) this.emitMoaChanged();
          } else {
            // The desktop answered and has no sidebar to give (an older build,
            // or a renderer still starting): nothing to keep serving.
            this.desktopSidebarCache = null;
            this.desktopSidebarFailedAt = this.now();
          }
        },
        (error: unknown) => {
          if (generation !== this.desktopSidebarGeneration) return;
          this.desktopSidebarFailedAt = this.now();
          // A desktop that is gone drops its fields now. Anything else — the
          // bridge's slots full, a timeout, a failed renderer call — is
          // transient: the last good snapshot keeps serving until MAX_STALE.
          if (error instanceof DesktopPhoneError && (error.tag === 'desktop-unavailable' || error.tag === 'desktop-disconnected')) {
            this.desktopSidebarCache = null;
          }
        },
      )
      .finally(() => {
        if (this.desktopSidebarInFlight === entry) this.desktopSidebarInFlight = null;
      });
    this.desktopSidebarInFlight = entry;
  }

  // --- host search -----------------------------------------------------------

  /**
   * The scopes `GET /api/search` can answer for any caller. Transcript scopes
   * ride `--allow-transcript`, exactly as `/turns` and `/api/history` do.
   * Scrollback is the `/api/stream` grant — every authenticated caller holds
   * it — plus the daemon's text reader. A read, so input is never asked for.
   */
  private searchConfig(): { search?: true; searchScopes?: SearchScope[] } {
    const scopes: SearchScope[] = [
      ...(this.opts?.allowTranscript === true ? ['turns', 'sessions'] as const : []),
      ...(this.deps.sessionText ? ['scrollback'] as const : []),
    ];
    return scopes.length > 0 ? { search: true, searchScopes: scopes } : {};
  }

  /**
   * `GET /api/search?q=&scope=&limit=&cursor=` — see hostSearch.ts for the
   * matching, the ordering and every bound. Each pane is read through the
   * predicate its own route uses: turns and pane metadata through
   * `readableSession` (as `/turns`: no brain pane for anyone), scrollback
   * through `attachableSession` (as `/api/stream`). Both reach dead-session
   * tombstones, which come back `alive: false`.
   *
   * Only the transcript grant can refuse the whole request, and only when
   * every requested scope needs it; otherwise a gated scope reports its panes
   * as `transcript-disabled` and the rest still answers.
   */
  private handleSearch(res: http.ServerResponse, url: URL, principal: WebPrincipal): void {
    const noStore = { 'Cache-Control': 'no-store' };
    let request: SearchRequest;
    let after: SearchAfter | null;
    try {
      request = parseSearchRequest(url.searchParams);
      after = request.cursor === null ? null : this.searchCursors.decode(request, request.cursor);
    } catch (error) {
      if (error instanceof SearchError) return this.json(res, error.status, { error: error.tag }, noStore);
      throw error;
    }
    const allowTranscript = this.opts?.allowTranscript === true;
    if (searchForbidden(request.scopes, allowTranscript)) return this.json(res, 403, { error: 'transcript-disabled' }, noStore);
    const slots = this.deps.searchSlots ?? this.ownSearchSlots;
    if (slots.inFlight >= slots.max) {
      return this.json(res, 429, { error: 'search-busy' }, { ...noStore, 'Retry-After': '1' });
    }
    // Take the slots only after the synchronous pane listing: a throw there
    // must not leak a slot that only the promise's finally gives back.
    const { readable, attachable } = this.searchPanes(principal);
    // One caller runs one search at a time within a small burst, so a single
    // device cannot hold both daemon-wide slots.
    const caller = principal.kind === 'operator' ? 'operator' : `device:${principal.deviceId}`;
    const admitted = this.searchAdmission.admit(caller);
    if (!admitted.ok) {
      return this.json(res, 429, { error: 'search-busy' }, { ...noStore, 'Retry-After': String(admitted.retryAfterSec) });
    }
    if (!slots.take()) {
      this.searchAdmission.release(caller);
      return this.json(res, 429, { error: 'search-busy' }, { ...noStore, 'Retry-After': '1' });
    }
    // Before the answer, a close means the phone gave up: stop reading.
    let gone = false;
    res.on('close', () => { gone = true; });
    const runHistory = this.deps.runHistory;
    const sessionText = this.deps.sessionText;
    void runSearch(request, after, {
      panes: readable,
      scrollbackPanes: attachable,
      allowTranscript,
      ...(runHistory ? { history: () => runHistory().list(0, 1000).entries } : {}),
      turns: (id) => this.searchTurnSource(id),
      ...(sessionText ? {
        scrollback: {
          cached: (id: string) => {
            const managed = this.attachableSession(principal, id);
            return managed ? this.scrollbackText.get(id, scrollbackKey(managed)) : undefined;
          },
          read: async (id: string) => {
            const managed = this.attachableSession(principal, id);
            if (!managed) return null;
            // One extraction per pane at a time, and a daemon-wide cap that
            // counts the ones a timed-out search left behind.
            const job = this.scrollbackExtractions.run(id, async () => {
              // Keyed BEFORE the read: bytes that land meanwhile make the entry
              // stale on the next search rather than silently current.
              const key = scrollbackKey(managed);
              const rows = await sessionText(id);
              // The queued job looks the pane up again when it runs: text from
              // an incarnation that replaced this one under the same id is not
              // this pane's, so it is neither cached nor returned.
              if (!rows || this.deps.sessionManager.getSession(id) !== managed) return null;
              const lines = joinWrappedRows(rows);
              this.scrollbackText.set(id, key, lines);
              return lines;
            });
            return job ?? 'busy';
          },
        },
      } : {}),
      now: () => this.now(),
      stopped: () => gone,
    }, this.searchCursors)
      .then((body) => { if (!gone) this.json(res, 200, body, noStore); })
      .catch((err: unknown) => this.failRequest(res, err))
      .finally(() => {
        slots.release();
        this.searchAdmission.release(caller);
      });
  }

  /**
   * Every pane the session manager still holds — live ones and dead-session
   * tombstones — split by the two read predicates, most recently active first.
   * `surfaceTitle` comes from the sidebar snapshot already cached, never a
   * fresh desktop request: a search must not add a round trip to the desktop.
   */
  private searchPanes(principal: WebPrincipal): { readable: SearchPane[]; attachable: SearchPane[] } {
    const sidebar = this.cachedDesktopSidebar();
    const titles = new Map((sidebar?.panes ?? []).map((pane) => [pane.ptyId, pane.surfaceTitle]));
    const sessions = this.deps.sessionManager.listManagedSessions();
    const attachable: SearchPane[] = [];
    const held = new Set<string>();
    for (const managed of sessions) {
      held.add(managed.meta.id);
      if (this.attachableSession(principal, managed.meta.id) === managed) {
        attachable.push(searchPaneOf(managed, titles.get(managed.meta.id)));
      }
    }
    this.scrollbackText.retain(held);
    return { readable: listReadableSearchPanes(sessions, titles), attachable: attachable.sort(newestFirst) };
  }

  /** The sidebar snapshot already held, or null. Never starts a refresh. */
  private cachedDesktopSidebar(): PhoneSidebarSnapshot | null {
    const cached = this.desktopSidebarCache;
    if (!cached || this.availableDesktop() === null) return null;
    return this.now() - cached.at <= DESKTOP_SIDEBAR_MAX_STALE_MS ? cached.value : null;
  }

  /**
   * Where the `turns` scope reads a pane's conversation: the reader `/turns`
   * would pick. With the chat bridge wired, its resolution decides — an
   * OpenCode or managed page it already holds is searched as is, a transcript
   * file is paged backward through the projector. The page a hit opens on is
   * named by `turnCursor`, in the cursor format `/turns` reads right now.
   */
  private searchTurnSource(sessionId: string): Promise<TurnSource> {
    return resolveTurnSource(sessionId, this.deps.chat?.() ?? null, this.deps.projector?.() ?? null);
  }

  // --- pane diff (read-only git) -------------------------------------------

  /**
   * `GET /api/sessions/:id/diff` — what has this pane's repository changed?
   *
   * The route exists for the approval screen. Answering "may I edit this file?"
   * from a phone means deciding with a screen tail and nothing else; the pane's
   * working tree already holds the real answer, so this reads it.
   *
   * READ-ONLY, and available on a read-only server — it is strictly narrower
   * than `/api/approvals/:id` (which writes keystrokes): it runs four fixed
   * read-only git commands and returns text. It is NOT gated on `--allow-input`
   * for that reason, and the same Bearer gate as every other route still
   * applies, so this is not a new reader.
   *
   * The cwd is looked up from the daemon's own session record. Nothing in the
   * request names a directory, a ref, or a pathspec — see sessionDiff.ts for
   * why the argv is a constant.
   *
   * IT IS `meta.spawnCwd`, NOT `meta.cwd`. `meta.cwd` is live: the daemon
   * rewrites it whenever the pane's process emits an OSC 7 sequence
   * (DaemonSessionManager's `cwd` bridge handler), and ANY process running in
   * that pane can emit one — it is three bytes of terminal output, not a
   * privileged operation. Diffing `meta.cwd` would therefore let a hostile
   * process inside a pane aim this route at any directory on the machine and
   * read the resulting patch back over the web API. `spawnCwd` is written once
   * at spawn from the daemon's own record and never updated, so the directory
   * being read is the one an operator actually chose.
   *
   * `not-a-git-repo` is a 409, not a 500: a pane running in `~` is completely
   * normal and the phone should say "no repository here", not "something broke".
   */
  private async handleSessionFiles(res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal): Promise<void> {
    // Two grants, not one. The root is `meta.spawnCwd`, which for a plain shell
    // pane is the operator's home directory — a read-only device's transcript
    // consent is consent to see what the agent said, not a file browser over
    // $HOME. `--allow-input` is the grant that already means "this device acts
    // on this machine", so the route lives behind both.
    if (this.opts?.allowTranscript !== true) return this.json(res, 403, { error: 'files-disabled' });
    if (!this.mayInput(principal)) return this.refuseInput(res, principal, 'Workspace files require input permission');
    const id = decodePathSegment(rawId);
    const managed = id === null ? null : this.attachableSession(principal, id);
    if (!managed?.meta.spawnCwd) return this.json(res, 404, { error: 'session not found' });
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) return this.json(res, 400, { error: 'invalid-offset' });
    try {
      const query = url.searchParams.get('query');
      const result = query !== null
        ? await searchSessionFiles(managed.meta.spawnCwd, url.searchParams.get('path') ?? '', query)
        : await sessionFiles(managed.meta.spawnCwd, url.searchParams.get('path') ?? '', offset, url.searchParams.get('preview') === '1');
      return this.json(res, 200, result, { 'Cache-Control': 'no-store' });
    } catch (error) {
      if (error instanceof SessionFileError) return this.json(res, error.status, { error: error.tag });
      return this.json(res, 404, { error: 'file-unavailable' });
    }
  }

  private async handleWorkspaceBrowser(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal): Promise<void> {
    if (!this.mayInput(principal) || this.opts?.allowTranscript !== true) return this.json(res,403,{error:'workspace-browser-disabled'});
    const workspaceId = decodePathSegment(rawId);
    if (!workspaceId || !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) || ['__proto__','constructor','prototype'].includes(workspaceId)) return this.json(res,400,{error:'invalid-workspace'});
    const desktop = this.availableDesktop();
    if (!desktop) return this.json(res,503,{error:'desktop-unavailable'});
    try {
      const registry = await desktop.request('workspaces.list',{}) as {workspaces?:unknown};
      if (!Array.isArray(registry?.workspaces) || !registry.workspaces.some(row => row && typeof row === 'object' && row.id === workspaceId)) return this.json(res,404,{error:'workspace-not-found'});
      const fresh = await this.authenticate(req,url,false);
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      return this.handlePhoneBrowser(req,res,rawId,url,fresh.principal,workspaceId);
    } catch { return this.json(res,503,{error:'workspace-browser-unavailable'}); }
  }

  private handlePhoneBrowser(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal, knownWorkspace?: string): void {
    if (this.opts?.allowTranscript !== true) return this.json(res,403,{error:'browser-preview-disabled'});
    if (req.method === 'POST' && !this.mayInput(principal)) return this.refuseInput(res,principal,'Browser changes require input permission');
    const id = decodePathSegment(rawId);
    const session = knownWorkspace !== undefined || id === null ? null : this.attachableSession(principal,id);
    if (!knownWorkspace && !session) return this.json(res,404,{error:'session not found'});
    const workspaceId = knownWorkspace ?? session?.meta.env?.[ENV_KEYS.WORKSPACE_ID];
    if (!workspaceId) return this.json(res,409,{error:'workspace-required'});
    const desktop = this.availableDesktop();
    if (!desktop) return this.json(res,503,{error:'desktop-unavailable'});
    const send = (command: 'browser.list' | 'browser.capture' | 'browser.viewport' | 'browser.navigate' | 'browser.type' | 'browser.key' | 'browser.tap' | 'browser.open' | 'browser.scroll' | 'browser.focus' | 'browser.history', payload: Record<string,unknown>) => {
      void desktop.request(command,{...payload,workspaceId}).then(result => {
        // Main's words for a failure ride inside a successful reply
        // (shared/phoneBrowserPreview.ts); an unknown code is just a failure.
        if (result && typeof result === 'object' && 'error' in result) {
          const code = (result as {error?:unknown}).error;
          return isPhoneBrowserErrorCode(code) ? this.json(res,PHONE_BROWSER_ERROR_STATUS[code],{error:code},{'Cache-Control':'no-store'})
            : this.json(res,503,{error:'browser-preview-unavailable'});
        }
        // A tap's `focus` reaches the phone only in the contract's shape (v1.6).
        return this.json(res,200,command === 'browser.tap' ? phoneBrowserTapReply(result) : result,{'Cache-Control':'no-store'});
      }).catch(() => this.json(res,503,{error:'browser-preview-unavailable'}));
    };
    if (req.method === 'GET') {
      const surfaceId = url.searchParams.get('surfaceId');
      if (surfaceId !== null && (!surfaceId || surfaceId.length > 128)) return this.json(res,400,{error:'invalid-browser-surface'});
      // `?chrome=1`: this phone also takes dedicated-profile Chrome tabs. Asked
      // of a desktop that announced it only; any other ask lists as before.
      const chrome = url.searchParams.get('chrome') === '1' && desktop.supports(BROWSER_CHROME_PREVIEW_CAPABILITY);
      return surfaceId ? send('browser.capture',{surfaceId}) : send('browser.list',chrome ? {chrome:true} : {});
    }
    this.readJsonBody(req,res,async body => {
      const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      if (session && (this.attachableSession(fresh.principal,id!) !== session || session.meta.env?.[ENV_KEYS.WORKSPACE_ID] !== workspaceId)) return this.json(res,404,{error:'session not found'});
      if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res,400,{error:'invalid-browser-request'});
      const value = body as Record<string,unknown>;
      if (value.action === 'open' && typeof value.url === 'string' && value.url.length <= 4096) {
        if (value.backend !== undefined && value.backend !== 'builtin' && value.backend !== 'chrome') return this.json(res,400,{error:'invalid-browser-request'});
        return send('browser.open',{url:value.url,...(value.backend !== undefined ? {backend:value.backend} : {})});
      }
      if (typeof value.surfaceId !== 'string' || !value.surfaceId || value.surfaceId.length > 128) return this.json(res,400,{error:'invalid-browser-surface'});
      // Bring the tab forward on the desktop: only ever on this explicit ask.
      if (value.action === 'focus') return send('browser.focus',{surfaceId:value.surfaceId});
      if (value.action === 'viewport' && (value.mode === 'mobile' || value.mode === 'desktop')) return send('browser.viewport',{surfaceId:value.surfaceId,mode:value.mode});
      if (value.action === 'navigate' && typeof value.url === 'string' && value.url.length <= 4096) return send('browser.navigate',{surfaceId:value.surfaceId,url:value.url});
      if ((value.action === 'type' || value.action === 'key' || value.action === 'tap' || value.action === 'scroll' || value.action === 'history') && typeof value.expectedURL === 'string' && value.expectedURL.length <= 4096) {
        // Input from a phone that may see the stream (the desktop announced
        // it, transcript consent is on) is marked `stream:true`: main then
        // answers it by the stream's rules. Unmarked input is answered as before.
        const stream = this.opts?.allowTranscript === true && desktop.supports(BROWSER_STREAM_CAPABILITY);
        const scope = {surfaceId:value.surfaceId,expectedURL:value.expectedURL,...(stream ? {stream:true} : {})};
        if ((value.action === 'tap' || value.action === 'scroll') && typeof value.x === 'number' && value.x >= 0 && value.x < 1 && typeof value.y === 'number' && value.y >= 0 && value.y < 1 && value.geometry && typeof value.geometry === 'object') {
          if (value.action === 'tap') return send('browser.tap',{...scope,x:value.x,y:value.y,geometry:value.geometry});
          if (typeof value.deltaX === 'number' && Math.abs(value.deltaX) <= 1 && typeof value.deltaY === 'number' && Math.abs(value.deltaY) <= 1) return send('browser.scroll',{...scope,x:value.x,y:value.y,geometry:value.geometry,deltaX:value.deltaX,deltaY:value.deltaY});
        }
        if (value.action === 'type' && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= 4096) {
          if (value.helpRequestId === undefined) return send('browser.type',{...scope,text:value.text});
          // Help-card typing: only into the tab the open request is about, at
          // the origin its row showed. The origin is the daemon's, never the body's.
          if (!isBrowserHelpId(value.helpRequestId)) return this.json(res,400,{error:'invalid-browser-request'});
          // Another workspace's request, or another tab's, reads as unknown, closed or not.
          const found = this.deps.browserHelp?.()?.lookup(value.helpRequestId) ?? null;
          const about = found && ('closed' in found ? found : found.row);
          if (!found || !about || about.workspaceId !== workspaceId || about.surfaceId !== value.surfaceId) return this.json(res,404,{error:'browser-help-not-found'});
          if ('closed' in found) return this.json(res,409,{error:'browser-help-closed'});
          if (found.row.origin === undefined) return this.json(res,409,{error:'browser-help-origin-changed'});
          return send('browser.type',{...scope,text:value.text,helpOrigin:found.row.origin});
        }
        if (value.action === 'key' && (['Tab','Shift+Tab','Enter','Backspace','Escape','PageUp','PageDown'].includes(value.key as string) || (stream && BROWSER_STREAM_KEYS.includes(value.key as string)))) return send('browser.key',{...scope,key:value.key});
        if (stream && value.action === 'history' && (value.direction === 'back' || value.direction === 'forward')) return send('browser.history',{...scope,direction:value.direction});
      }
      return this.json(res,400,{error:'invalid-browser-request'});
    });
  }

  /**
   * `GET …/browser/stream`: the live preview of one tab, as SSE
   * (browserStream.ts). The same consent and workspace checks as the
   * capture GET on that route; a desktop that did not announce the stream
   * gets today's 404.
   */
  private async handleBrowserStream(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal, route: 'session' | 'workspace'): Promise<void> {
    const noStore = { 'Cache-Control': 'no-store' };
    const desktop = this.availableDesktop();
    if (!desktop?.supports(BROWSER_STREAM_CAPABILITY)) return this.json(res, 404, { error: 'not found' });
    if (route === 'workspace' && (!this.mayInput(principal) || this.opts?.allowTranscript !== true)) return this.json(res, 403, { error: 'workspace-browser-disabled' });
    if (this.opts?.allowTranscript !== true) return this.json(res, 403, { error: 'browser-preview-disabled' });
    const id = decodePathSegment(rawId);
    let workspaceId: string | undefined;
    let session: ReturnType<WebTerminalServer['attachableSession']> | null = null;
    if (route === 'workspace') {
      if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) return this.json(res, 400, { error: 'invalid-workspace' });
      workspaceId = id;
    } else {
      session = id === null ? null : this.attachableSession(principal, id) ?? null;
      if (!session) return this.json(res, 404, { error: 'session not found' });
      workspaceId = session.meta.env?.[ENV_KEYS.WORKSPACE_ID];
      if (!workspaceId) return this.json(res, 409, { error: 'workspace-required' });
    }
    const surfaceId = url.searchParams.get('surfaceId');
    if (!surfaceId || surfaceId.length > 128) return this.json(res, 400, { error: 'invalid-browser-surface' });
    const params = parseBrowserStreamQuery(url.searchParams);
    if (!params) return this.json(res, 400, { error: 'invalid-browser-stream' });
    // The mobile viewport changes the Mac's tab: it needs input consent.
    if (params.mobile && !this.mayInput(principal)) return this.refuseInput(res, principal, 'A mobile viewport requires input permission');
    let current = principal;
    if (route === 'workspace') {
      try {
        const registry = await desktop.request('workspaces.list', {}) as { workspaces?: unknown };
        if (!Array.isArray(registry?.workspaces) || !registry.workspaces.some(row => row && typeof row === 'object' && row.id === workspaceId)) return this.json(res, 404, { error: 'workspace-not-found' });
      } catch { return this.json(res, 503, { error: 'workspace-browser-unavailable' }); }
      const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      if (!fresh.ok) return this.json(res, 401, { error: 'authorization-expired' });
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res, fresh.principal, 'Input permission changed');
      current = fresh.principal;
    }
    if (res.destroyed) return;
    const who: BrowserStreamWho = { principalKey: this.watcherKey(current), operator: current.kind === 'operator', ...(current.kind === 'device' ? { deviceId: current.deviceId } : {}) };
    const reservation = this.browserStreams.reserve(desktop, workspaceId, surfaceId, who, params);
    if ('status' in reservation) {
      return this.json(res, reservation.status, { error: reservation.error }, { ...noStore, ...(reservation.retryAfter ? { 'Retry-After': String(reservation.retryAfter) } : {}) });
    }
    // The client may leave while the screencast starts.
    res.once('close', () => reservation.cancel());
    const started = await reservation.start();
    if ('status' in started) {
      reservation.cancel();
      return this.json(res, started.status, { error: started.error }, noStore);
    }
    const openedOpts = this.opts;
    const workspace = workspaceId;
    /** Whether the stream may go on: re-read on every keepalive tick. */
    const authorize = (): boolean => {
      if (!this.server || !openedOpts || this.opts !== openedOpts || openedOpts.allowTranscript !== true) return false;
      if (this.availableDesktop()?.supports(BROWSER_STREAM_CAPABILITY) !== true) return false;
      const opened = current;
      let who: WebPrincipal = opened;
      if (opened.kind === 'device') {
        let row: WebDeviceSummary | undefined;
        try { row = this.deps.devices?.list?.().find((d) => d.deviceId === opened.deviceId); } catch { return false; }
        if (!row || row.revokedAt !== undefined) return false;
        who = { ...opened, allowInput: row.allowInput };
      }
      if ((route === 'workspace' || params.mobile) && !this.mayInput(who)) return false;
      if (session && (this.attachableSession(who, id!) !== session || session.meta.env?.[ENV_KEYS.WORKSPACE_ID] !== workspace)) return false;
      return true;
    };
    // The same checks after the start's await, as the capture GET does.
    const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
    if (!fresh.ok) { reservation.cancel(); return this.json(res, 401, { error: 'authorization-expired' }); }
    if (fresh.principal.kind !== current.kind || (fresh.principal.kind === 'device' && current.kind === 'device' && fresh.principal.deviceId !== current.deviceId)) {
      reservation.cancel();
      return this.json(res, 401, { error: 'authorization-expired' });
    }
    current = fresh.principal;
    if (!authorize()) {
      reservation.cancel();
      if (route === 'workspace' || params.mobile) {
        if (!this.mayInput(current)) return this.refuseInput(res, current, 'Input permission changed');
      }
      return this.json(res, 404, { error: route === 'session' ? 'session not found' : 'workspace-not-found' });
    }
    if (res.destroyed) { reservation.cancel(); return; }
    const refused = reservation.open(res, authorize, () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...this.securityHeaders(),
      });
      res.flushHeaders();
    });
    if (refused) return this.json(res, refused.status, { error: refused.error }, noStore);
  }

  /**
   * One of main's pushes for a phone browser stream (`daemon.phone.browserStream`).
   * The caller has checked that `clientId` is the registered desktop.
   */
  browserStreamPush(clientId: string, params: Record<string, unknown>): { ok: boolean; known: boolean } {
    return this.browserStreams.push(clientId, params);
  }

  private handlePhoneWorkspaces(req: http.IncomingMessage, res: http.ServerResponse, url: URL, principal: WebPrincipal): void {
    if (!this.mayInput(principal)) return this.refuseInput(res,principal,'Workspace management requires input permission');
    const desktop = this.availableDesktop();
    if (!desktop) return this.json(res,503,{error:'desktop-unavailable'});
    const send = (command: 'workspaces.list' | 'workspaces.create', payload: Record<string,unknown>) => {
      void desktop.request(command,payload).then(result => {
        if (command === 'workspaces.create' && result && typeof result === 'object' && 'error' in result &&
            ['workspace-request-closed','workspace-request-history-full'].includes(String(result.error))) return this.json(res,409,{error:result.error});
        if (command === 'workspaces.list' && result && typeof result === 'object') {
          const rows = (result as {workspaces?: unknown}).workspaces;
          if (!Array.isArray(rows)) throw new Error('invalid workspaces');
          // The HQ id rides in the sidebar projection; the projection itself
          // is not part of this reply.
          const sidebar = parsePhoneSidebarSnapshot((result as {sidebar?: unknown}).sidebar);
          result = {workspaces: rows.map(row => ({id:row.id,name:row.name,
            sessionId: typeof row.sessionId === 'string' && this.attachableSession(principal,row.sessionId) ? row.sessionId : null,
            // Additive settle state (visibility only, desktop-owned).
            ...(row.settled === true ? {settled:true} : {}),
            ...(typeof row.snoozedUntil === 'number' && Number.isFinite(row.snoozedUntil) ? {snoozedUntil:row.snoozedUntil} : {}),
            ...hqRole(sidebar,row.id)}))};
        }
        this.json(res,200,result,{'Cache-Control':'no-store'});
      }).catch(() => this.json(res,503,{error:'workspace-request-unconfirmed'}));
    };
    if (req.method === 'GET') return send('workspaces.list',{});
    this.readJsonBody(req,res,async body => {
      // The snapshot above was taken when the HEADERS arrived. A device revoked
      // (or narrowed to read-only) while the body was still on the wire must not
      // reach the desktop — re-resolve the credential before forwarding.
      const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res,400,{error:'invalid-workspace-request'});
      const value = body as Record<string,unknown>;
      if (typeof value.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.requestId) ||
          typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100 ||
          (value.cwd !== undefined && typeof value.cwd !== 'string')) return this.json(res,400,{error:'invalid-workspace-request'});
      send('workspaces.create',{requestId:value.requestId,name:value.name,...(value.cwd !== undefined ? {cwd:value.cwd} : {})});
    });
  }

  private handleQuickCommands(req: http.IncomingMessage, res: http.ServerResponse, url: URL, principal: WebPrincipal): void {
    if (this.opts?.allowTranscript !== true) return this.json(res,403,{error:'quick-commands-disabled'});
    if (req.method === 'POST' && !this.mayInput(principal)) return this.refuseInput(res,principal,'Quick command edits require input permission');
    const desktop = this.availableDesktop();
    if (!desktop) return this.json(res,503,{error:'desktop-unavailable'});
    const send = (command: 'prompts.list' | 'prompts.replace', payload: Record<string,unknown>) => {
      void desktop.request(command,payload).then(result => this.json(res,200,result,{'Cache-Control':'no-store'})).catch(() => {
        this.json(res,503,{error:'quick-command-request-unconfirmed'});
      });
    };
    if (req.method === 'GET') return send('prompts.list',{});
    this.readJsonBody(req,res,async body => {
      // Re-authorized after the body, exactly as the input and browser routes
      // are: the entry snapshot is only as fresh as the request headers.
      const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res,400,{error:'invalid-quick-commands'});
      const value = body as Record<string,unknown>;
      if (typeof value.revision !== 'string' || !Array.isArray(value.commands)) return this.json(res,400,{error:'invalid-quick-commands'});
      send('prompts.replace',{revision:value.revision,commands:value.commands});
    }, 96 * 1024);
  }

  private handleSessionAccounts(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal): void {
    if (this.opts?.allowTranscript !== true) return this.json(res,403,{error:'accounts-disabled'});
    if (req.method === 'POST' && !this.mayInput(principal)) return this.refuseInput(res,principal,'Account changes require input permission');
    const id = decodePathSegment(rawId);
    const session = id === null ? null : this.attachableSession(principal,id);
    if (!session) return this.json(res,404,{error:'session not found'});
    const workspaceId = session.meta.env?.[ENV_KEYS.WORKSPACE_ID];
    if (!workspaceId) return this.json(res,409,{error:'workspace-required'});
    const desktop = this.availableDesktop();
    if (!desktop) return this.json(res,503,{error:'desktop-unavailable'});
    const send = (command: 'accounts.list' | 'accounts.bind' | 'accounts.usage', payload: Record<string,unknown>) => {
      void desktop.request(command,{...payload,workspaceId}).then(result => this.json(res,200,result,{'Cache-Control':'no-store'})).catch(error => {
        this.json(res,error instanceof DesktopPhoneError && error.tag === 'desktop-busy' ? 429 : 503,
          {error:error instanceof DesktopPhoneError ? error.tag : 'desktop-request-failed'});
      });
    };
    if (req.method === 'GET') return send('accounts.list',{});
    this.readJsonBody(req,res,async body => {
      // Re-resolve the credential and the pane it may reach: the entry snapshot
      // predates the body, and this write rebinds a workspace's agent account.
      const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      if (this.attachableSession(fresh.principal,id!) !== session ||
          session.meta.env?.[ENV_KEYS.WORKSPACE_ID] !== workspaceId) return this.json(res,404,{error:'session not found'});
      if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res,400,{error:'invalid-account-request'});
      const value = body as Record<string,unknown>;
      if (value.action === 'bind' && (value.vendor === 'claude' || value.vendor === 'codex') &&
          (value.accountId === null || (typeof value.accountId === 'string' && value.accountId.length <= 128))) {
        return send('accounts.bind',{vendor:value.vendor,accountId:value.accountId});
      }
      if (value.action === 'usage' && typeof value.accountId === 'string' && value.accountId.length <= 128) {
        return send('accounts.usage',{accountId:value.accountId});
      }
      return this.json(res,400,{error:'invalid-account-request'});
    });
  }

  /** Whether any pane this caller may read has a live Codex relay (the `codexAccountStatus` key). */
  private codexAccountStatusVisible(): boolean {
    const source = this.deps.codexAccountStatus;
    if (this.opts?.allowTranscript !== true || !source || process.platform === 'win32') return false;
    return source.liveIds().some((id) => !!this.readableSession(id) && source.accountHome(id) !== undefined);
  }

  /**
   * `GET /api/sessions/<id>/codex/account-status` (contract v-next item 2):
   * the auth state and plan limits of the account this pane's Codex runs on,
   * read from its already-running account server. Never tokens, e-mails or
   * account ids; never starts a server.
   */
  private handleCodexAccountStatus(res: http.ServerResponse, rawId: string): void {
    if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
    const id = decodePathSegment(rawId);
    const pane = id === null ? undefined : this.readableSession(id);
    if (!pane || id === null) return this.json(res, 404, { error: 'pane-not-found' });
    const unavailable = (reason: string) => this.json(res, 503, { error: 'unavailable', reason }, { 'Cache-Control': 'no-store' });
    if (process.platform === 'win32' || pane.meta.wslTarget) return unavailable('unsupported-platform');
    const source = this.deps.codexAccountStatus;
    const codeHome = source?.accountHome(id);
    if (!source || codeHome === undefined) return unavailable('no-account-server');
    void source.read(codeHome).then(
      (status) => {
        if (res.destroyed || res.writableEnded) return;
        this.json(res, 200, status, { 'Cache-Control': 'no-store' });
      },
      () => {
        if (res.destroyed || res.writableEnded) return;
        unavailable('upstream-failed');
      });
  }

  private handleAgentSettings(req:http.IncomingMessage,res:http.ServerResponse,rawId:string,url:URL,principal:WebPrincipal):void {
    if (!this.mayInput(principal)) return this.refuseInput(res,principal,'Agent settings require input permission');
    if (this.opts?.allowTranscript !== true) return this.json(res,403,{error:'transcript-disabled'});
    const id = decodePathSegment(rawId);
    const owned = id === null ? undefined : this.attachableSession(principal,id);
    if (!owned || !id) return this.json(res,404,{error:'session not found'});
    const control = this.deps.agentSettings;
    if (!control) return this.json(res,503,{error:'unavailable'});
    const authorized = async () => {
      if (res.destroyed || res.writableEnded || this.opts?.allowTranscript !== true) return false;
      const fresh = await this.authenticate(req,url,false);
      return fresh.ok && this.mayInput(fresh.principal) &&
        fresh.principal.kind === principal.kind &&
        (principal.kind !== 'device' || fresh.principal.kind === 'device' && fresh.principal.deviceId === principal.deviceId) &&
        this.attachableSession(fresh.principal,id) === owned;
    };
    const run = (choice?:PaneSettingsChoice) => {
      if (this.agentSettingsRequests.has(id) || this.agentSettingsRequests.size >= 4) return this.json(res,409,{error:'busy'});
      this.agentSettingsRequests.add(id);
      void (async()=>{
        if (!await authorized()) return this.json(res,401,{error:'authorization-expired'});
        const result = await control(id,authorized,choice);
        if (!await authorized()) return this.json(res,401,{error:'authorization-expired'});
        this.json(res,200,result,{'Cache-Control':'no-store'});
      })().catch(error=>{
        const reason = error instanceof LiveSettingsError ? error.reason : 'unavailable';
        this.json(res,reason === 'unavailable' ? 503 : 409,{error:reason});
      }).finally(()=>this.agentSettingsRequests.delete(id));
    };
    if (req.method === 'GET') return run();
    this.readJsonBody(req,res,body=>{
      if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res,400,{error:'invalid-settings-choice'});
      const value = body as Record<string,unknown>;
      if (Object.keys(value).length !== 3 || typeof value.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(value.model) ||
          typeof value.effort !== 'string' || !/^[a-z]{1,16}$/.test(value.effort) ||
          typeof value.expectedRevision !== 'string' || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(value.expectedRevision)) {
        return this.json(res,400,{error:'invalid-settings-choice'});
      }
      run({model:value.model,effort:value.effort,expectedRevision:value.expectedRevision});
    });
  }

  private handleSessionGit(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal, pullRequests = false): void {
    if (!this.mayInput(principal)) return this.refuseInput(res, principal, 'Git control requires input permission');
    const id = decodePathSegment(rawId);
    const managed = id === null ? null : this.attachableSession(principal, id);
    if (!managed) return this.json(res, 404, { error: 'session not found' });
    const cwd = managed.meta.spawnCwd;
    if (!cwd) return this.json(res, 409, { error: 'not-a-git-repo' });
    // Same shape as the agent-settings route: one predicate the handler re-runs
    // after the body, and the controller re-runs immediately before it moves a
    // ref — the preflight snapshot is async, and a revoke can land inside it.
    const authorized = async () => {
      if (res.destroyed || res.writableEnded) return false;
      const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      return fresh.ok && this.mayInput(fresh.principal) &&
        fresh.principal.kind === principal.kind &&
        (principal.kind !== 'device' || fresh.principal.kind === 'device' && fresh.principal.deviceId === principal.deviceId) &&
        this.attachableSession(fresh.principal, id!) === managed;
    };
    const respond = (work: () => Promise<unknown>) => {
      if (this.phoneGitRequests >= 4) return this.json(res, 429, { error: 'git-busy' });
      this.phoneGitRequests += 1;
      void work().then(result => this.json(res, 200, result, { 'Cache-Control': 'no-store' })).catch(error => {
        if (error instanceof SessionGitError) return this.json(res, error.status, { error: error.tag });
        return this.json(res, 500, { error: 'git-operation-failed' });
      }).finally(() => { this.phoneGitRequests -= 1; });
    };
    if (pullRequests) respond(() => sessionPullRequests(cwd));
    else if (req.method === 'GET') respond(() => this.phoneGit.read(cwd));
    else this.readJsonBody(req, res, async body => {
      const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      if (!fresh.ok) return this.json(res, 401, { error: 'authorization-expired' });
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res, fresh.principal, 'Input permission changed');
      if (this.attachableSession(fresh.principal, id!) !== managed) return this.json(res, 404, { error: 'session not found' });
      respond(() => this.phoneGit.mutate(cwd, body, authorized));
    });
  }

  /** The live sessions this caller may attach, for the phone Git reads (never the brain pane). */
  private phoneGitSessions(principal: WebPrincipal): PhoneGitSessionRef[] {
    return this.deps.sessionManager.listLiveSessions().flatMap((s) => {
      if (isBrainPty({ id: s.id, env: s.env })) return [];
      const spawnCwd = this.attachableSession(principal, s.id)?.meta.spawnCwd;
      return spawnCwd ? [{ id: s.id, spawnCwd, lastActivity: s.lastActivity }] : [];
    });
  }

  /** Phone Git v1 reads (contract item 5): same grant, pane rule and budget as `/git`. */
  private handlePhoneGitRead(res: http.ServerResponse, rawId: string | null, principal: WebPrincipal, kind: 'projects' | 'branches' | 'checks'): void {
    if (!this.mayInput(principal)) return this.refuseInput(res, principal, 'Git control requires input permission');
    const reads = this.phoneGitReads ??= new PhoneGitReads(this.deps.git ?? createGitRunner());
    let work = () => reads.projects(this.phoneGitSessions(principal), { aborted: () => res.destroyed || res.writableEnded }) as Promise<unknown>;
    if (rawId !== null) {
      const id = decodePathSegment(rawId);
      const managed = id === null ? null : this.attachableSession(principal, id);
      if (!managed) return this.json(res, 404, { error: 'session not found' });
      const cwd = managed.meta.spawnCwd;
      if (!cwd) return this.json(res, 409, { error: 'not-a-git-repo' });
      work = kind === 'branches' ? () => reads.branches(cwd, this.phoneGitSessions(principal)) : () => reads.checks(cwd);
    }
    if (this.phoneGitRequests >= 4) return this.json(res, 429, { error: 'git-busy' });
    this.phoneGitRequests += 1;
    void work().then(result => this.json(res, 200, result, { 'Cache-Control': 'no-store' })).catch(error => {
      if (error instanceof SessionGitError) return this.json(res, error.status, { error: error.tag });
      return this.json(res, 500, { error: 'git-operation-failed' });
    }).finally(() => { this.phoneGitRequests -= 1; });
  }

  private gitWriteRoutesInstance: PhoneGitWriteRoutes | undefined;

  /** Push, PR create and merge (phoneGitWriteRoutes.ts), reading this server's state at request time. */
  private get gitWriteRoutes(): PhoneGitWriteRoutes {
    return this.gitWriteRoutesInstance ??= new PhoneGitWriteRoutes({
      ceiling: () => ({
        allowGitWrite: this.server !== null && this.opts?.allowGitWrite === true,
        ...(this.opts?.gitWriteLogin ? { login: this.opts.gitWriteLogin } : {}),
      }),
      mayInput: (p) => this.mayInput(p as WebPrincipal),
      explicitInputGrant: (deviceId) => {
        try { return this.deps.devices?.hasExplicitInputGrant?.(deviceId) === true; } catch { return false; }
      },
      refuseInput: (res, p, detail) => this.refuseInput(res, p as WebPrincipal, detail),
      session: (p, id) => this.attachableSession(p as WebPrincipal, id)?.meta,
      stillAuthorized: async (req, url, p, id) => {
        const principal = p as WebPrincipal;
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || fresh.principal.kind !== principal.kind) return false;
        if (principal.kind === 'device' && (fresh.principal.kind !== 'device' || fresh.principal.deviceId !== principal.deviceId)) return false;
        if (!this.mayInput(fresh.principal)) return false;
        if (fresh.principal.kind === 'device' && this.deps.devices?.hasExplicitInputGrant?.(fresh.principal.deviceId) !== true) return false;
        return this.attachableSession(fresh.principal, id) !== undefined;
      },
      readJsonBody: (req, res, onBody, maxBytes) => this.readJsonBody(req, res, onBody, maxBytes),
      json: (res, status, body) => this.json(res, status, body, { 'Cache-Control': 'no-store' }),
      gate: () => this.deps.phoneGitWrite?.(),
      git: () => (this.git ??= this.deps.git ?? createGitRunner()),
      log: (level, msg) => this.deps.log(level, msg),
    });
  }

  /** The worktree service, or undefined when it is not wired or could not be built. */
  private phoneWorktreeService(): PhoneWorktreeService | undefined {
    try { return this.deps.phoneWorktrees?.(); } catch { return undefined; }
  }

  /** `POST …/git/worktree` and `GET …/git/worktree/<requestId>` (contract item 5). */
  private handlePhoneWorktree(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, rawReceipt: string | undefined, url: URL, principal: WebPrincipal): void {
    if (!this.mayInput(principal)) return this.refuseInput(res, principal, 'Git control requires input permission');
    const id = decodePathSegment(rawId);
    const managed = id === null ? null : this.attachableSession(principal, id);
    if (!managed || id === null) return this.json(res, 404, { error: 'session not found' });
    const service = this.phoneWorktreeService();
    if (!service?.available) return this.json(res, 503, { error: 'git-receipts-unavailable' });
    const owner = principal.kind === 'device' ? `device:${principal.deviceId}` : 'operator';
    if (rawReceipt !== undefined) {
      const requestId = decodePathSegment(rawReceipt);
      if (requestId === null || !PHONE_WORKTREE_REQUEST_ID.test(requestId)) return this.json(res, 400, { error: 'invalid-git-request' });
      return this.json(res, 200, service.receipt(owner, id, requestId), { 'Cache-Control': 'no-store' });
    }
    const cwd = managed.meta.spawnCwd;
    if (!cwd) return this.json(res, 409, { error: 'not-a-git-repo' });
    this.readJsonBody(req, res, async body => {
      // Re-authorized after the body, as `/git` writes are: the same credential
      // must still hold the grant and still reach this pane.
      const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      if (!fresh.ok || fresh.principal.kind !== principal.kind ||
          (principal.kind === 'device' && (fresh.principal.kind !== 'device' || fresh.principal.deviceId !== principal.deviceId))) {
        return this.json(res, 401, { error: 'authorization-expired' });
      }
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res, fresh.principal, 'Input permission changed');
      if (this.attachableSession(fresh.principal, id) !== managed) return this.json(res, 404, { error: 'session not found' });
      // Creations have their own budget in the service (one per caller, two
      // overall), so a queued checkout never holds one of the read slots.
      const result = service.submit({ owner, deviceId: principal.kind === 'device' ? principal.deviceId : '', sessionId: id, cwd, body });
      this.json(res, result.status, result.body, { 'Cache-Control': 'no-store' });
    });
  }

  private async handleSessionDiff(res: http.ServerResponse, rawId: string, principal: WebPrincipal): Promise<void> {
    const id = decodePathSegment(rawId);
    if (id === null) return this.json(res, 404, { error: 'session not found' });
    const managed = this.attachableSession(principal, id);
    if (!managed) return this.json(res, 404, { error: 'session not found' });

    // Absent only for a session record written before spawnCwd existed. Every
    // live session goes through DaemonSessionManager.createSession, which sets
    // it, so this is a belt-and-braces refusal rather than a reachable path —
    // and refusing is the right way round: falling back to `meta.cwd` would
    // reopen the hole above for exactly the sessions we cannot vouch for.
    const cwd = managed.meta.spawnCwd;
    if (!cwd) return this.json(res, 409, { error: 'not-a-git-repo' });

    // Built once and cached: the default runner closes over nothing per-call,
    // and constructing one per request would be noise in a hot approval screen.
    this.git ??= this.deps.git ?? createGitRunner();
    const git = this.git;

    let work = inFlightDiffs.get(id);
    if (!work) {
      if (activeDiffs >= MAX_CONCURRENT_DIFFS) {
        return this.json(res, 429, { error: 'busy' });
      }
      activeDiffs += 1;
      work = collectSessionDiff(cwd, git).finally(() => {
        activeDiffs -= 1;
        inFlightDiffs.delete(id);
      });
      inFlightDiffs.set(id, work);
    }

    let result: SessionDiffResult;
    try {
      result = await work;
    } catch (err) {
      // collectSessionDiff returns failures as data, so this is a bug rather
      // than a git problem — but an unhandled rejection here would take the
      // daemon down, and every coalesced waiter must be answered.
      this.deps.log('warn', `[web] diff threw for ${id}: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'git-failed' });
    }
    if (!result.ok) {
      if (result.reason === 'not-a-git-repo') {
        return this.json(res, 409, { error: 'not-a-git-repo' });
      }
      // Detail-free on the wire: git's stderr can name paths, remotes and
      // config keys, and the client's only useful action ("it broke, retry")
      // does not depend on which. The operator gets the text in the log.
      this.deps.log('warn', `[web] diff failed for ${id}: ${result.detail ?? ''}`);
      return this.json(res, 500, { error: 'git-failed' });
    }
    // `no-store`, like the app shell: a 200 GET with no validator is
    // heuristically cacheable, and this is the one payload an approval decision
    // is made against. A phone — or an intermediary — replaying yesterday's
    // patch under today's prompt is the exact failure this route exists to
    // prevent.
    return this.json(res, 200, result.diff, { 'Cache-Control': 'no-store' });
  }

  // --- pane slash commands + skills ----------------------------------------

  /**
   * `GET /api/sessions/:id/commands` — what can this pane's agent be asked to
   * run? The phone shows this the moment someone types `/` in the composer.
   *
   * The catalog is the CLI's own on-disk convention, read by
   * `scanSkillCatalog`: `.claude/skills/<name>/SKILL.md` and
   * `.claude/commands/<name>.md`, project entries shadowing user-global ones by
   * name. Only a NAME and a description leave the machine — no file contents,
   * no paths — which is why this takes the same Bearer gate as `/api/sessions`
   * and no new grant: the credential that reads this already reads the pane's
   * whole scrollback, so a list of filenames is strictly less than it has.
   *
   * IT IS `meta.spawnCwd`, NOT `meta.cwd`, for the reason spelled out on
   * handleSessionDiff: `meta.cwd` follows OSC 7, so any process inside a pane
   * could aim this scan at a directory an operator never chose. A session
   * record with no `spawnCwd` (written before the field existed) answers with
   * an empty list rather than a refusal — "this pane has no commands" is a
   * usable answer for a composer, "409" is not.
   */
  private handleSessionCommands(res: http.ServerResponse, rawId: string, url: URL, principal: WebPrincipal): void {
    const id = decodePathSegment(rawId);
    if (id === null) return this.json(res, 404, { error: 'session not found' });
    const agent = url.searchParams.get('agent');
    // The composer's skill list is part of the Moa pane's chat; the legacy
    // command list (a directory read) is not.
    const managed = this.attachableSession(principal, id) ?? (agent !== null ? this.moaSession(id) : undefined);
    if (!managed) return this.json(res, 404, { error: 'session not found' });
    if (agent !== null) {
      // Same pane rule as the other chat routes: the brain pane is nobody's
      // chat, whatever the credential, the Moa pane aside. The legacy list
      // keeps its old rule.
      if (!this.conversableSession(id)) return this.json(res, 404, { error: 'session not found' });
      void this.handleChatSkills(res, id, agent).catch((err: unknown) => this.failRequest(res, err));
      return;
    }

    const cwd = managed.meta.spawnCwd;
    if (!cwd) return this.json(res, 200, { commands: [] });

    const hit = this.skillCatalogCache.get(cwd);
    const now = Date.now();
    if (hit && now - hit.at < SKILL_CATALOG_TTL_MS) {
      return this.json(res, 200, { commands: hit.entries });
    }
    // `scanSkillCatalog` is SYNCHRONOUS, so this readdir walk runs on the event
    // loop — which is why it may only happen on a cache miss. It is bounded
    // (200 entries, 4 KB read per file, a 12-level walk up for the project
    // root) and fail-soft, so a miss costs a small fixed number of stats rather
    // than a directory tree of unknown size.
    const entries = scanSkillCatalog(cwd);
    this.skillCatalogCache.set(cwd, { at: now, entries });
    return this.json(res, 200, { commands: entries });
  }

  // --- pane geometry -------------------------------------------------------

  /**
   * `POST /api/sessions/:id/resize` — body `{cols, rows}`, answer
   * `{cols, rows, owner}`.
   *
   * WHY THE ROUTE EXISTS. A desk pane is commonly 151×47. A phone rendering
   * that faithfully has two choices, and both are bad: shrink the font until 151
   * columns fit (unreadable) or letterbox (a third of the screen wasted, and the
   * agent's output still wrapped for a screen nobody is looking at). The daemon
   * is the only thing that can fix it, because the wrapping happens in the PTY,
   * before any client sees a byte.
   *
   * WHO OWNS THE SIZE, when a desk and a phone watch the same PTY. The desk
   * does, whenever it is attached. There is exactly one PTY behind both views
   * and one geometry it can have, so this is a choice between breaking the
   * phone's layout and breaking the layout of a window somebody is looking at
   * on a 27" display — and the desk client re-derives its geometry from its own
   * pane bounds on every layout pass, so "let the last writer win" is not a
   * policy but a fight: the phone resizes, the desk's next frame resizes back,
   * and the PTY thrashes between two geometries while both views redraw.
   *
   * So (#766, visibility-based ownership): `attached` AND VISIBLE — a desk
   * renderer has this pane wired and is actually showing it (workspace + tab
   * active, window not hidden; `ManagedSession.viewerVisible`, reported by the
   * renderer) → `409 desk-owns-size`, carrying the current geometry so the
   * caller can render to it without a second request. `detached`, or attached
   * but not visible (background workspace, inactive tab, minimized window) →
   * the phone's numbers are applied: nobody is looking at the layout the
   * phone would break, so the fight the paragraph above describes cannot
   * start — the hidden renderer's fit is silent (zero-size container guard)
   * until the pane is revealed again. A pane the desk attaches or reveals
   * re-fits itself and resizes unconditionally, so ownership returns without
   * anything here having to take it back.
   *
   * NOT GATED ON `--allow-input`, on the same reasoning as
   * `GET /api/sessions/:id/diff` and `POST /api/approvals/:id`: this delivers a
   * SIGWINCH and changes two numbers on a struct. No byte reaches the child's
   * stdin, nothing is executed, and a caller who could resize but not type has
   * gained nothing it could not already do by reading the pane. The Bearer gate
   * still applies, so this is not a new reader either. The worst a hostile
   * paired device achieves is an awkward geometry on a pane nobody is attached
   * to, which the next desk attach corrects.
   */
  /**
   * `GET /api/sessions/:id/turns` — the phone turn-view contract (#782).
   * STATELESS: reads `delta()`/`snapshot()`, NEVER `subscribe()`. A phone that
   * opened the pane cannot scramble the desktop Chat View sharing the session.
   *
   * Gating mirrors the other grants: `--allow-transcript` off → 403 tagged
   * `transcript-disabled:`, the same machine-readable prefix convention
   * `/api/upload` set with `uploads-disabled:` — the prose after the colon may
   * be reworded, the tag may not, so a client matches on the tag. (A pre-flag
   * daemon returns no `allowTranscript` field at all, which the phone reads as
   * false → mirror fallback, without ever seeing this 403.)
   * A projector the daemon did not wire → 503. `no-binding` and friends are a
   * 200 body, never a 500 — the phone must distinguish "off" from "broken". */
  private handleSessionTurns(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    principal: WebPrincipal,
  ): void {
    // Transcript pages can contain thinking blocks, full tool inputs, and file
    // contents. Keep every response on this route out of client/intermediary
    // caches so revoking transcript access does not leave a replayable copy.
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) {
      this.json(res, 403, {
        error: 'transcript-disabled: server started without --allow-transcript',
        detail: 'restart with: wmux web --allow-transcript <your other flags>',
      });
      return;
    }
    // Unknown pane → 404, the same contract as the other `/api/sessions/:id/*`
    // routes: a phone that fetched a pane id the daemon no longer owns learns the
    // pane is gone, not that its conversation is unavailable. A brain pty answers
    // the same way — see readableSession.
    if (!this.conversableSession(sessionId)) {
      this.json(res, 404, { error: 'session not found' });
      return;
    }
    // A chat-v2 record owns the pane: read it from the host, ahead of the bridge.
    const v2 = this.chatV2For(sessionId);
    if (v2) {
      this.noteTranscriptWatcher(sessionId, principal);
      this.handleChatV2Turns(req, res, sessionId, v2.binding, v2.host);
      return;
    }
    // Native chat (contract §5): the same three-way dispatch the desktop uses.
    // Without the bridge the route stays byte-for-byte what it was.
    const chat = this.deps.chat?.() ?? null;
    if (chat) {
      this.noteTranscriptWatcher(sessionId, principal);
      void this.handleChatTurns(req, res, sessionId, principal, chat).catch((err: unknown) => this.failRequest(res, err));
      return;
    }
    const projector = this.deps.projector?.() ?? null;
    if (!projector) {
      this.json(res, 503, { error: 'transcript projector unavailable' });
      return;
    }
    // #782 — past the gates, this device is reading the pane's turn view, so
    // the non-recording nudge knows to reach it. Idempotent and never undone: a
    // device that closes its SSE simply is not in `eventClients` next time, and
    // a dangling watcher is a cheap no-op rather than a leak.
    this.noteTranscriptWatcher(sessionId, principal);

    const url = new URL(req.url ?? '/', 'http://localhost');
    const dir = (url.searchParams.get('dir') ?? 'forward') === 'back' ? 'back' : 'forward';
    const decoded = decodeTurnCursor(url.searchParams.get('cursor'));

    const status = projector.status(sessionId);
    if (!status.available) {
      this.json(res, 200, { available: false, reason: status.reason });
      return;
    }

    if (dir === 'back' || !decoded) {
      // First read (no cursor) or backward paging: a snapshot. The phone pages
      // BACK from a cursor's head; forward deltas ride the tail.
      const before = decoded && dir === 'back' ? decoded.head : undefined;
      const page = projector.snapshot(sessionId, before !== undefined ? { before } : undefined);
      if (!page) {
        this.json(res, 200, { available: false, reason: 'unreadable' });
        return;
      }
      this.json(res, 200, {
        available: true,
        events: this.moaPhoneEvents(sessionId, page.events),
        cursor: encodeTurnCursor(page.cursor),
        hasMore: page.hasMore,
        ...(page.truncatedHead ? { truncatedHead: true } : {}),
      });
      return;
    }

    const result = projector.delta(sessionId, decoded.tail, {
      cursorFileSize: decoded.fileSize,
    });
    if (!result) {
      this.json(res, 200, { available: false, reason: 'unreadable' });
      return;
    }
    this.json(res, 200, {
      available: true,
      events: this.moaPhoneEvents(sessionId, result.events),
      cursor: encodeTurnCursor(result.cursor),
      reset: result.reset,
      ...(result.budgetDropped ? { budgetDropped: true } : {}),
    });
  }

  // --- native chat bridge (contract v0.3.1) ---------------------------------

  /**
   * `/turns` with the bridge wired (N1, N2, N11). The binding is resolved
   * fresh on every read — `tui` (OpenCode plugin), `managed`, `file` (Claude
   * JSONL / Codex rollout) or `none` — and every 200 carries `chat`, so the
   * phone never has to infer what the pane is from the rows it holds.
   *
   * `reset` appears exactly when the request carried a cursor. Old clients
   * tell a snapshot from a delta by that key alone, and treat a delta as
   * upsert-plus-append, so a full `tui`/`managed` page answered without
   * `reset:true` would make them keep rows the page no longer has.
   */
  private async handleChatTurns(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    principal: WebPrincipal,
    chat: ChatBridge,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const dir = (url.searchParams.get('dir') ?? 'forward') === 'back' ? 'back' : 'forward';
    const rawCursor = url.searchParams.get('cursor');
    const carried = !!rawCursor;
    const cursor = decodeChatCursor(rawCursor);
    // Admitted as the Moa pane: Moa can be switched off (or the HQ change)
    // during either await below, and the page must not go out after that.
    const viaMoa = !this.readableSession(sessionId);
    const moaWithdrawn = (): boolean => {
      if (!viaMoa || this.moaSession(sessionId)) return false;
      this.json(res, 404, { error: 'session not found' });
      return true;
    };

    const resolution = await chat.resolve(sessionId);
    if (moaWithdrawn()) return;
    // The page is read before the blocked await (a screen render): a binding
    // that moved meanwhile must not have its rows served under this identity.
    const body = this.readChatTurnsPage(res, sessionId, principal, chat, resolution, dir, carried, cursor);
    if (!body) return;
    const blocked = await this.readChatBlocked(chat, sessionId, resolution);
    if (res.destroyed || res.writableEnded) return;
    if (moaWithdrawn()) return;
    this.noteChatBlocked(sessionId, resolution.status.terminal?.agent, blocked);
    const caps = clientCaps(req);
    // A file binding's episode is daemon-tracked; an OpenCode one comes from
    // its plugin's read. Only a caller that declared a cap that uses it is shown one.
    const wantsTurn = caps.chatCancel === true || caps.chatQueue === true;
    const turn = !wantsTurn ? undefined : resolution.source === 'file' ? chat.turn(sessionId)
      : resolution.source === 'tui' ? resolution.turn : undefined;
    const owner = chatOwner(principal);
    const queue = caps.chatQueue === true && chat.queueEnabled?.() === true ? chat.queue?.(owner, sessionId) ?? [] : undefined;
    // A Moa wake's row is tagged for any caller: it never went through chat.send.
    const wakeRows = this.moaWakeRows(sessionId, owner);
    // Before the tagging: it matches a row by the text the phone sent.
    const rows = viaMoa ? this.moaPhoneEvents(sessionId, body.events) : body.events;
    const events = queue !== undefined || wakeRows.length > 0
      ? this.tagDeliveredRows(chat, sessionId, owner, rows, queue !== undefined) : rows;
    // Only a terminal binding whose agent is not alive can be resumable; skip the lookup otherwise.
    const resumable = resolution.source === 'file' && resolution.status.agentAlive !== true
      ? await chat.resumable?.(sessionId).catch(() => false) ?? false : false;
    if (res.destroyed || res.writableEnded) return;
    if (moaWithdrawn()) return;
    // Contract v-next item 1: a failure held for a different conversation (the
    // pane moved on before any turn ran) is not this conversation's.
    const held = this.deps.turnFailure?.(sessionId);
    const conversation = resolutionAgentSessionId(resolution);
    const lastFailure = held && !(held.agentSessionId && conversation && held.agentSessionId !== conversation) ? held.failure : undefined;
    this.json(res, 200, { ...body, ...(events !== undefined ? { events } : {}), chat: buildChatObject(resolution, projectChatBlocked(blocked, caps),
      { ...(turn ? { turn } : {}), resumable, chatCancel: caps.chatCancel === true, ...(queue ? { queue } : {}),
        ...(lastFailure ? { lastFailure } : {}),
        accountStatus: this.opts?.allowTranscript === true && process.platform !== 'win32' &&
          this.deps.codexAccountStatus?.accountHome(sessionId) !== undefined }) });
  }

  /**
   * The pane's live chat-v2 record and its host, or null. A `handed-off` record
   * is skipped: its conversation now runs in the pane's TUI, which the bridge
   * reads as a terminal binding. The first call subscribes to the host's pushes
   * so a change nudges the pane's phone watchers.
   */
  private chatV2For(sessionId: string): { host: ChatV2PhoneHost; binding: ChatV2Binding } | null {
    const host = this.deps.chatV2?.() ?? null;
    if (!host) return null;
    if (this.chatV2PushHost !== host) {
      this.chatV2PushOff?.();
      this.chatV2PushHost = host;
      this.chatV2PushOff = host.onPush((push) => {
        if (this.chatV2PushHost !== host) return;
        this.chatV2Cancels.observe(push.paneId, host);
        this.emitTranscriptNudge(push.paneId);
      });
    }
    const binding = host.bindingForPane(sessionId);
    return binding && binding.status !== 'handed-off' ? { host, binding } : null;
  }

  /**
   * A pending decision of this record's driver, answerable through
   * `/api/approvals`: the pane's, made in this load of this conversation
   * (`threadId` = chatSessionId, `relayId` = epoch).
   */
  private chatV2Blocked(sessionId: string, binding: ChatV2Binding): ChatBlocked | undefined {
    if (this.isBrainApproval(sessionId)) return undefined;
    const pending = this.deps.approvals?.list().pending
      .find((record) => record.sessionId === sessionId && record.native?.via === 'chat-v2' && record.native.adapter === binding.agent
        && record.native.threadId === binding.chatSessionId && record.native.relayId === binding.epoch);
    return pending ? { by: 'approval', approvalId: pending.id } : undefined;
  }

  /**
   * `/turns` for a chat-v2 record. Like a managed record it is a full bounded
   * page on every read with no back paging, under a `managed` cursor bound to
   * the record's identity and `c2:` epoch, so a new epoch (a daemon restart)
   * resets the phone's rows.
   */
  private handleChatV2Turns(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    binding: ChatV2Binding,
    host: ChatV2PhoneHost,
  ): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const dir = (url.searchParams.get('dir') ?? 'forward') === 'back' ? 'back' : 'forward';
    const rawCursor = url.searchParams.get('cursor');
    const carried = !!rawCursor;
    const session = host.sessionForPane(sessionId);
    const identity = chatV2Identity(binding);
    const blocked = this.chatV2Blocked(sessionId, binding);
    // The first observation is recorded without an event, as on the bridge path.
    this.noteChatBlocked(sessionId, binding.agent, blocked);
    const page = session ? chatV2Page(session) : null;
    const caps = clientCaps(req);
    const chat = buildChatV2Object(binding, session, blocked,
      { chatCancel: caps.chatCancel === true, chatQueue: caps.chatQueue === true, historyTruncated: page?.truncatedHead === true });
    if (!session || !page) {
      this.json(res, 200, { available: false, reason: 'unreadable', ...(carried ? { reset: true, events: [] } : {}), chat });
      return;
    }
    const current = { src: 'managed' as const, agentSessionId: identity.agentSessionId, epoch: identity.historyEpoch };
    const cursor = encodeChatCursor({ v: 2, src: 'managed', a: identity.agentSessionId, e: identity.historyEpoch, head: 0 });
    if (carried && dir === 'back' && cursorMatches(decodeChatCursor(rawCursor), current)) {
      this.json(res, 200, { available: true, mode: 'older', reset: false, events: [], cursor, hasMore: false, chat });
      return;
    }
    this.json(res, 200, {
      available: true,
      mode: 'snapshot',
      ...(carried ? { reset: true } : {}),
      events: page.events,
      cursor,
      hasMore: false,
      ...(page.truncatedHead ? { truncatedHead: true } : {}),
      chat,
    });
  }

  /**
   * Best effort: a user row whose text is a message the daemon typed for this
   * caller carries its `clientMessageId`. Each delivery tags at most one row,
   * the first matching one at or after it was typed. Rows are copied, never
   * mutated (the projector may hand out shared objects).
   */
  private tagDeliveredRows(chat: ChatBridge, sessionId: string, owner: ChatOwner, events: unknown, queued = true): unknown {
    const delivered = [
      ...(queued ? chat.delivered?.(owner, sessionId) ?? [] : []),
      // The phone's first message to Moa went through main, not chat.send.
      ...this.moaWakeRows(sessionId, owner),
    ];
    if (!Array.isArray(events) || delivered.length === 0) return events;
    // Each delivery with its normal form (shared/promptMatch.ts), worked out once.
    const unused = delivered.map((m) => ({ ...m, normal: normalizeForPromptMatch(m.text) }));
    const photoMatches = typedPhotoTextMatcher(this.deps.uploadsDir);
    return events.map((event: Record<string, unknown>) => {
      if (event?.kind !== 'user_text' || typeof event.text !== 'string') return event;
      const text = event.text.trim();
      const ts = typeof event.ts === 'number' ? event.ts : undefined;
      const inTime = (m: ChatDeliveredMessage) => ts === undefined || ts >= m.at - CHAT_DELIVERY_SKEW_MS;
      // The exact text first; then the normal form, since Claude Code stores a
      // long or multi-line message inside paste markers with breaks around
      // them. The transcript keeps the first CAPPED_ROW_CHARS characters of a
      // longer one and an ellipsis: that row matches by its start.
      let index = unused.findIndex((m) => m.text.trim() === text && inTime(m));
      if (index < 0) {
        // At or over the cap: parseEntry backs off one unit rather than split an emoji.
        const capped = (event.text as string).length >= CAPPED_ROW_CHARS && text.endsWith('…');
        // A cut can leave part of the closing marker, down to a bare `<` or `</`.
        const normal = normalizeForPromptMatch(capped ? text.slice(0, -1).replace(/<\/?p[^>]*$|<\/?$/, '') : text);
        index = unused.findIndex((m) => (capped ? normal.length > 0 && m.normal.startsWith(normal) : m.normal === normal) && inTime(m));
      }
      // A photo row reads `[Image #N]` where the typed text held the upload path.
      // Photo sends of the same count read alike, so a row takes the unclaimed
      // send nearest its own time: one sent before the row first, then one in
      // the skew window after it, the later send on a tie. Two alike sends keep
      // their own ids, and a page with only the newest row does not take an
      // older send another page already showed. A row without a time cannot be
      // placed against the sends, so it is not paired this way.
      if (index < 0 && event.hasImage === true && ts !== undefined) {
        const rank = (m: ChatDeliveredMessage) => [m.at <= ts ? 0 : 1, Math.abs(ts - m.at), -m.at];
        const better = (m: ChatDeliveredMessage, than: ChatDeliveredMessage) => {
          const [x, y] = [rank(m), rank(than)];
          const k = x.findIndex((v, i) => v !== y[i]);
          return k >= 0 && x[k] < y[k];
        };
        unused.forEach((m, i) => {
          if (inTime(m) && photoMatches(m.text, stripPasteMarkers(text)) && (index < 0 || better(m, unused[index]))) index = i;
        });
      }
      if (index < 0) return event;
      const [match] = unused.splice(index, 1);
      return { ...event, clientMessageId: match.clientMessageId };
    });
  }

  /**
   * The Moa pane's rows as the desktop's Moa chat reads them (moaPhoneRows):
   * pasted turns as the prompt main sent, main's own prompts as turn starts,
   * Moa's working folded. Entry → prompt matches are kept per brain session so
   * a snapshot and the deltas after it agree.
   */
  private moaPhoneEvents(sessionId: string, events: unknown): unknown {
    const fact = this.deps.moaPane?.() ?? null;
    if (!Array.isArray(events) || fact?.sessionId !== sessionId) return events;
    // Per conversation too: a new one in the same pane can reuse fallback row ids.
    const key = `${sessionId}\u0000${fact.binding?.sessionId ?? ''}`;
    if (this.moaRowMatches?.key !== key) this.moaRowMatches = { key, assigned: new Map() };
    let prompts: NotedPrompt[] = [];
    try {
      prompts = (this.deps.moaPrompts?.() ?? []).filter((p) => p.hq === fact.workspaceId);
    } catch {
      /* no record: the rows still fold, and pasted ones read as turn starts */
    }
    return moaPhoneRows(events as TurnEvent[], prompts, this.moaRowMatches.assigned);
  }

  /** The owner's accepted Moa wake texts, when `sessionId` is the Moa pane. */
  private moaWakeRows(sessionId: string, owner: ChatOwner): ChatDeliveredMessage[] {
    return this.moaSession(sessionId) ? this.deps.moaWake?.().deliveredFor(owner) ?? [] : [];
  }

  /** The `/turns` page for a resolved binding, read synchronously; undefined once answered (503). */
  private readChatTurnsPage(
    res: http.ServerResponse,
    sessionId: string,
    principal: WebPrincipal,
    chat: ChatBridge,
    resolution: ChatResolution,
    dir: 'back' | 'forward',
    carried: boolean,
    cursor: ReturnType<typeof decodeChatCursor>,
  ): Record<string, unknown> | undefined {
    const reply = (body: Record<string, unknown>) => body;
    // No `cursor` on purpose: a client that had a conversation drops its rows
    // and reads again from nothing.
    const unavailable = (reason: string, cause?: ChatUnavailableCause) =>
      reply({ available: false, reason, ...(cause ? { cause } : {}), ...(carried ? { reset: true, events: [] } : {}) });

    if (resolution.source === 'none' || !hasConversation(resolution)) {
      return unavailable(resolution.status.reason, resolution.source === 'none' ? resolution.cause : undefined);
    }
    const src: ReadSource = resolution.source;
    const agentSessionId = resolutionAgentSessionId(resolution) ?? '';
    const epoch = resolutionEpoch(resolution) ?? '';
    const valid = cursorMatches(cursor, { src, agentSessionId, epoch }) ? cursor : null;
    const bound = { v: 2 as const, src, a: agentSessionId, e: epoch };

    if (resolution.source === 'file') {
      const projector = this.deps.projector?.() ?? null;
      if (!projector) {
        this.json(res, 503, { error: 'transcript projector unavailable' });
        return undefined;
      }
      const fileCursor = (c: TranscriptCursor) =>
        encodeChatCursor({ ...bound, head: c.headOffset, tail: c.tailOffset, fileSize: c.fileSize });
      // The tail of the CURRENT conversation, replacing whatever the client holds.
      const tail = () => {
        const page = projector.snapshot(sessionId);
        if (!page) return unavailable('unreadable');
        return reply({
          available: true,
          mode: 'snapshot',
          ...(carried ? { reset: true } : {}),
          events: page.events,
          cursor: fileCursor(page.cursor),
          hasMore: page.hasMore,
          ...(page.truncatedHead ? { truncatedHead: true } : {}),
        });
      };
      // Rules 1–4 failed (or a v1 cursor, or none at all).
      if (!valid || (dir === 'forward' && valid.tail === undefined)) return tail();
      if (dir === 'back') {
        // Same conversation, but the file may have been rewritten under the
        // cursor: the forward path's shrink and line-boundary checks apply.
        if (projector.staleCursor(sessionId, valid.head, valid.fileSize)) return tail();
        const page = projector.snapshot(sessionId, { before: valid.head });
        if (!page) return unavailable('unreadable');
        return reply({
          available: true,
          mode: 'older',
          reset: false,
          events: page.events,
          cursor: fileCursor(page.cursor),
          hasMore: page.hasMore,
          ...(page.truncatedHead ? { truncatedHead: true } : {}),
        });
      }
      const result = projector.delta(sessionId, valid.tail as number, { cursorFileSize: valid.fileSize });
      if (!result) return unavailable('unreadable');
      return reply({
        available: true,
        mode: result.reset ? 'snapshot' : 'delta',
        reset: result.reset,
        events: result.events,
        cursor: fileCursor(result.cursor),
        ...(result.budgetDropped ? { budgetDropped: true } : {}),
      });
    }

    // `tui` and `managed` are snapshot-only: a full bounded page on every
    // read, no back paging (managed eviction shifts positions, N9).
    const page = resolution.source === 'tui' ? resolution.page : chat.managedSnapshot(sessionId);
    if (!page) return unavailable('unreadable');
    const next = encodeChatCursor({ ...bound, head: page.cursor.headOffset });
    if (resolution.source === 'tui') this.noteChatWatch(chat, sessionId, principal);
    if (carried && dir === 'back' && valid) {
      return reply({ available: true, mode: 'older', reset: false, events: [], cursor: next, hasMore: false });
    }
    return reply({
      available: true,
      mode: 'snapshot',
      ...(carried ? { reset: true } : {}),
      events: page.events,
      cursor: next,
      hasMore: false,
      ...(page.truncatedHead ? { truncatedHead: true } : {}),
    });
  }

  /**
   * The read-time blocked state, or undefined. A bridge failure reads as "not
   * blocked" rather than failing the page: the send path re-checks every gate
   * itself, so a missed badge costs a refused send, not a wrong one.
   */
  private async readChatBlocked(chat: ChatBridge, sessionId: string, resolution: ChatResolution): Promise<ChatBlocked | undefined> {
    // The Moa pane's permission dialog: the bridge computes nothing for a
    // brain pane, so its record (#1772) is read here, shaped like any other
    // pane's — a capable caller sees `{by:'approval', approvalId}`. Main's
    // dialog flag alone, with no record yet, is the bare terminal block.
    if (this.moaSession(sessionId)) {
      const pending = this.deps.approvals?.list().pending
        .find((r) => r.sessionId === sessionId && r.kind === 'terminal_prompt' && !isNativeDecision(r));
      if (pending) {
        this.rememberMoaCard(pending.id);
        // Never answerable here: this also feeds the chat.blocked broadcast
        // every device hears, and a device never presses a Moa-pane record
        // (#1786); the desktop answers through its own RPC.
        return { by: 'terminal', terminalPrompt: { approvalId: pending.id, answerable: false } };
      }
      if (this.moaDialogUp(sessionId)) return { by: 'terminal' };
    }
    // Producer-side brain gate (#1397/#1402): computed for no brain pane but
    // the Moa pane, whichever path asks.
    if (this.isBrainApproval(sessionId) && !this.moaSession(sessionId)) return undefined;
    try {
      return await chat.blocked(sessionId, resolution);
    } catch (err) {
      this.deps.log('warn', `[web] chat.blocked failed for ${sessionId}: ${errMsg(err)}`);
      return undefined;
    }
  }

  /**
   * N3 — turn a changed read-time `chat.blocked` into a live event for the
   * pane's `/turns` watchers. The FIRST observation of a pane is recorded
   * without an event: whoever made it just read the value in `/turns`.
   */
  private noteChatBlocked(sessionId: string, agent: string | undefined, blocked: ChatBlocked | undefined): void {
    if (this.isBrainApproval(sessionId) && !this.moaSession(sessionId)) return;
    // Two views of one state: a capable client may see a `terminal_prompt` as
    // an approval, an older one sees the terminal. A transition in either view
    // is an event; each watcher gets its own view.
    const views = {
      legacy: projectChatBlocked(blocked, { terminalPromptAnswer: false }),
      capable: projectChatBlocked(blocked, { terminalPromptAnswer: true }),
    };
    const keyOf = (b: ChatBlocked | undefined): string => (b ? JSON.stringify([b.by, b.approvalId ?? null]) : '');
    const key = blocked ? JSON.stringify([keyOf(views.legacy), keyOf(views.capable)]) : '';
    const previous = this.chatBlockedState.get(sessionId);
    this.chatBlockedState.set(sessionId, key);
    if (previous === undefined || previous === key) return;
    const bodyOf = (view: ChatBlocked | undefined): { event: 'chat.blocked' | 'chat.unblocked'; body: string } => ({
      event: view ? 'chat.blocked' : 'chat.unblocked',
      body: JSON.stringify(view
        ? {
            sessionId,
            by: view.by,
            ...(view.approvalId ? { approvalId: view.approvalId } : {}),
            ...(agent ? { agent } : {}),
            at: this.now(),
          }
        : { sessionId, at: this.now() }),
    });
    const legacy = bodyOf(views.legacy);
    const capable = bodyOf(views.capable);
    this.deliverChatEvent(sessionId, (caps) => (caps.terminalPromptAnswer ? capable : legacy));
  }

  /** #1772 — a card a phone was shown as the Moa pane's (see `moaCardIds`). */
  private rememberMoaCard(id: string): void {
    if (this.moaCardIds.has(id)) return;
    this.moaCardIds.add(id);
    while (this.moaCardIds.size > MOA_CARD_IDS_MAX) {
      const oldest = this.moaCardIds.values().next();
      if (oldest.done) break;
      this.moaCardIds.delete(oldest.value);
    }
  }

  /**
   * #1772 — a Moa card settled after Moa was switched off: the recompute no
   * longer runs for the pane (it is a brain pane like any other now), so a
   * watcher that was told it is blocked hears `chat.unblocked` from here, once.
   */
  private releaseMoaChatBlocked(sessionId: string): void {
    if (!this.chatBlockedState.get(sessionId)) return;
    this.chatBlockedState.delete(sessionId);
    const body = JSON.stringify({ sessionId, at: this.now() });
    this.deliverChatEvent(sessionId, () => ({ event: 'chat.unblocked', body }));
  }

  /**
   * LIVE-ONLY, like `transcript.nudge`: no `id:`, never in `attentionLog`,
   * never replayed. A pane flapping between blocked and unblocked would
   * otherwise evict a pending approval from the 100-entry replay window, and a
   * phone replaying after a reconnect would clear a badge while a human is
   * still being waited on. `/turns` is the authoritative state.
   */
  private deliverChatEvent(
    sessionId: string,
    viewFor: (caps: ClientCaps) => { event: 'chat.blocked' | 'chat.unblocked' | 'chat.queue' | 'chat.cancel'; body: string },
    only?: (principal: WebPrincipal) => boolean,
  ): void {
    const watchers = this.transcriptWatchers.get(sessionId);
    if (!watchers || watchers.size === 0) return;
    for (const client of this.eventClients) {
      if (!watchers.has(this.watcherKey(client.principal))) continue;
      if (only && !only(client.principal)) continue;
      try {
        const { event, body } = viewFor(client.caps);
        writeSse(client.res, event, body);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  /** Whether some principal that read this pane's `/turns` holds `/api/events` open. */
  private hasLiveChatWatcher(sessionId: string): boolean {
    const watchers = this.transcriptWatchers.get(sessionId);
    if (!watchers || watchers.size === 0) return false;
    for (const client of this.eventClients) {
      if (watchers.has(this.watcherKey(client.principal))) return true;
    }
    return false;
  }

  /**
   * Something that can change a pane's blocked state happened (an approval
   * event, a liveness change, a transcript nudge). Recompute it once per
   * second at most, and only for a pane somebody is actually watching —
   * resolving a binding is a plugin read for OpenCode, not a map lookup.
   */
  private scheduleChatBlockedCheck(sessionId: string): void {
    if (this.opts?.allowTranscript !== true || this.chatBlockedTimers.has(sessionId)) return;
    if (!this.conversableSession(sessionId)) return;
    if ((!(this.deps.chat?.() ?? null) && !this.chatV2For(sessionId)) || !this.hasLiveChatWatcher(sessionId)) return;
    const timer = setTimeout(() => {
      this.chatBlockedTimers.delete(sessionId);
      void this.recomputeChatBlocked(sessionId).catch((err: unknown) =>
        this.deps.log('warn', `[web] chat blocked recompute failed for ${sessionId}: ${errMsg(err)}`),
      );
    }, CHAT_BLOCKED_COALESCE_MS);
    timer.unref?.();
    this.chatBlockedTimers.set(sessionId, timer);
  }

  private async recomputeChatBlocked(sessionId: string): Promise<void> {
    if (this.opts?.allowTranscript !== true) return;
    if (!this.conversableSession(sessionId)) {
      this.chatBlockedState.delete(sessionId);
      return;
    }
    if (!this.hasLiveChatWatcher(sessionId)) return;
    // A chat-v2 pane's `blocked` is the host's; the bridge's view would be another binding's.
    const v2 = this.chatV2For(sessionId);
    if (v2) {
      this.noteChatBlocked(sessionId, v2.binding.agent, this.chatV2Blocked(sessionId, v2.binding));
      return;
    }
    const chat = this.deps.chat?.() ?? null;
    if (!chat) return;
    const resolution = await chat.resolve(sessionId);
    const blocked = await this.readChatBlocked(chat, sessionId, resolution);
    if (!this.server) return;
    this.noteChatBlocked(sessionId, resolution.status.terminal?.agent, blocked);
  }

  /**
   * N7 — record a successful OpenCode read and (re)arm the bridge watch that
   * nudges this pane's phone watchers on TUI changes. `watch` is called on
   * every such read; the bridge keeps one watch per pane.
   */
  private noteChatWatch(chat: ChatBridge, sessionId: string, principal: WebPrincipal): void {
    let reads = this.chatWatchReads.get(sessionId);
    if (!reads) {
      reads = new Map();
      this.chatWatchReads.set(sessionId, reads);
    }
    reads.set(this.watcherKey(principal), this.now());
    try {
      chat.watch(sessionId);
    } catch (err) {
      this.deps.log('warn', `[web] chat watch failed for ${sessionId}: ${errMsg(err)}`);
    }
  }

  /**
   * End every bridge watch no reader holds any more: a watch survives only
   * while some principal that read the pane within `CHAT_WATCH_IDLE_MS` has
   * an `/api/events` connection open. `transcriptWatchers` is deliberately
   * never pruned; this map is the one with a lifetime.
   */
  private sweepChatWatches(): void {
    if (this.chatWatchReads.size === 0) return;
    const now = this.now();
    const connected = new Set<string>();
    for (const client of this.eventClients) connected.add(this.watcherKey(client.principal));
    const chat = this.deps.chat?.() ?? null;
    for (const [sessionId, reads] of this.chatWatchReads) {
      for (const [key, at] of reads) {
        if (now - at > CHAT_WATCH_IDLE_MS) reads.delete(key);
      }
      if ([...reads.keys()].some((key) => connected.has(key))) continue;
      this.chatWatchReads.delete(sessionId);
      try {
        chat?.unwatch(sessionId);
      } catch (err) {
        this.deps.log('warn', `[web] chat unwatch failed for ${sessionId}: ${errMsg(err)}`);
      }
    }
  }

  /** The log line for `POST /api/sessions {agentLaunch:{mode}}` in a mode other than
   *  default. The desktop notice is sent by the daemon at the spawn (`dangerousLaunch`). */
  private traceSessionLaunch(principal: WebPrincipal, agent: TerminalLaunchAgent, mode: TerminalLaunchMode, outcome: string, paneId?: string): void {
    const trace = { at: this.now(), owner: chatOwner(principal), ...(paneId ? { paneId } : {}), agent, mode, outcome };
    this.deps.log('info', `[web] dangerous-launch ${JSON.stringify(trace)}`);
  }

  /** The `/api/config` chat keys (contract §4), or none without the bridge. */
  private chatConfig(principal: WebPrincipal): Record<string, unknown> {
    if (!(this.deps.chat?.() ?? null)) return {};
    const chatBinding = this.opts?.allowTranscript === true;
    const writable = this.chatWritable(principal);
    const dangerous = this.opts?.allowDangerousLaunch === true;
    return {
      chatBinding,
      chatSend: writable,
      chatLaunch: writable,
      ...(writable
        ? {
            chatLaunchModes: launchModeCeiling(dangerous),
          }
        : {}),
      chatSkills: true,
      // Launch body capabilities: `prompt` may be omitted, and `resume: true` is accepted.
      chatLaunchBare: true,
      chatLaunchResume: true,
      // `resume: true` also continues a pane's own binding once its agent exited (`chat.resumable`).
      chatResumeBound: true,
      chatVersion: 1,
    };
  }

  private refuseTranscript(res: http.ServerResponse): void {
    return this.json(res, 403, {
      error: 'transcript-disabled: server started without --allow-transcript',
      detail: 'restart with: wmux web --allow-transcript <your other flags>',
    });
  }

  /**
   * §3.3 steps 3–5, after the body: the credential that sent the headers must
   * still be the same caller, still hold input, and the pane must still be the
   * SAME incarnation. Answers the request itself and returns null on refusal.
   * Every chat route resolves its pane with `conversableSession`, whatever
   * the principal: `/turns` 404s a brain pane for the operator too (the Moa
   * pane aside), so a chat write or receipt must not reach one either.
   */
  private async reauthorizeChatWrite(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    id: string,
    pane: ManagedSession,
    incarnation: string | undefined,
  ): Promise<WebPrincipal | null> {
    const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
    if (!fresh.ok || !sameCaller(principal, fresh.principal)) {
      this.json(res, 401, { error: 'authorization-expired' });
      return null;
    }
    if (!this.mayInput(fresh.principal)) {
      this.refuseInput(res, fresh.principal, 'Input permission changed');
      return null;
    }
    if (this.conversableSession(id) !== pane || pane.meta.incarnationId !== incarnation) {
      this.json(res, 409, { error: 'pane-incarnation-changed' });
      return null;
    }
    return fresh.principal;
  }

  /**
   * The predicate the daemon runs immediately before its first PTY/plugin
   * write and again before Enter (§3.3 steps 6–7): the same checks as above,
   * plus, before the first write only, a caller that is still waiting for the
   * answer — a phone that hung up has nobody to tell what was typed. Before
   * Enter a hang-up no longer stops the send: that would leave a half-typed
   * paste in the agent's composer, and the receipt GET recovers the outcome.
   */
  private chatWriteAuthorizer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    id: string,
    pane: ManagedSession,
    incarnation: string | undefined,
    extra?: () => boolean,
    kind: MoaWriteKind = 'send',
  ): (stage?: 'first-write' | 'submit') => Promise<boolean> {
    return async (stage) => {
      if (stage !== 'submit' && (res.destroyed || res.writableEnded)) return false;
      if (this.opts?.allowTranscript !== true) return false;
      if (extra && !extra()) return false;
      const now = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      const ok = now.ok && sameCaller(principal, now.principal) && this.mayInput(now.principal) &&
        this.conversableSession(id) === pane && pane.meta.incarnationId === incarnation;
      return this.moaWriteCleared(ok, principal, id, pane, stage, kind);
    };
  }

  /**
   * The Moa pane's part of a chat write check, after the caller's own: a send
   * is refused while Moa's permission dialog is up (Enter would answer it; a
   * cancel is ESC, which only declines it), and a cleared write to the Moa
   * pane is audited at its write boundary — a send at `submit`, after its text
   * is in the composer and nothing but Enter follows; a cancel at
   * `first-write`, immediately before the ESC. A queue drain's pre-check and a
   * write refused before anything was typed log nothing.
   */
  private moaWriteCleared(
    ok: boolean, principal: WebPrincipal, id: string, pane: ManagedSession,
    stage: 'first-write' | 'submit' | undefined, kind: MoaWriteKind,
  ): boolean {
    if (!ok || this.readableSession(id) === pane) return ok;
    // Captured with the check, so a withdrawal after it cannot drop the line.
    const viaMoa = this.moaSession(id) === pane;
    if (!viaMoa) return false;
    if (kind === 'send' && this.moaDialogUp(id)) return false;
    if (stage === (kind === 'send' ? 'submit' : 'first-write')) this.auditMoaSend(principal, id, 'chat');
    return true;
  }

  /**
   * The same predicate for a message the daemon queue delivers later, when
   * the request that queued it is long gone: nothing to re-authenticate, so
   * the owner is checked against the live roster instead. The server must
   * still run with the same policy object, the device must still be paired
   * and hold input, and the pane must be the same incarnation.
   */
  private queuedChatAuthorizer(
    principal: WebPrincipal,
    id: string,
    pane: ManagedSession,
    incarnation: string | undefined,
  ): (stage?: 'first-write' | 'submit') => Promise<boolean> {
    const opts = this.opts;
    return async (stage) => {
      if (!this.server || !opts || this.opts !== opts || opts.allowTranscript !== true || opts.allowInput !== true) return false;
      if (principal.kind === 'device') {
        let row: WebDeviceSummary | undefined;
        try { row = this.deps.devices?.list?.().find((d) => d.deviceId === principal.deviceId); } catch { return false; }
        if (!row || row.revokedAt !== undefined || !row.allowInput) return false;
      }
      const ok = this.conversableSession(id) === pane && pane.meta.incarnationId === incarnation;
      return this.moaWriteCleared(ok, principal, id, pane, stage, 'send');
    };
  }

  /**
   * `DELETE /api/sessions/:id/chat/queue/:clientMessageId`: take back a
   * queued message. Needs input, like the send that queued it; the owner is
   * the caller, so another device's item reads as not found.
   */
  private handleChatDequeue(res: http.ServerResponse, rawId: string, rawMessageId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Canceling a queued message changes what is typed into this pane');
    const id = decodePathSegment(rawId);
    if (id === null || !this.conversableSession(id)) return this.json(res, 404, { error: 'pane-not-found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat?.dequeue) return this.json(res, 503, { error: 'chat-unavailable' });
    const clientMessageId = decodePathSegment(rawMessageId) ?? '';
    const wire = dequeueResponse(chat.dequeue(chatOwner(principal), id, clientMessageId), clientMessageId);
    return this.json(res, wire.status, wire.body);
  }

  /**
   * `PATCH /api/sessions/:id/chat/queue/:clientMessageId {deliver:"steer"}`:
   * "send now" for a waiting item. Same gates and owner binding as DELETE.
   */
  private handleChatSteer(req: http.IncomingMessage, res: http.ServerResponse, rawId: string, rawMessageId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Sending a queued message now types into this pane');
    const id = decodePathSegment(rawId);
    if (id === null || !this.conversableSession(id)) return this.json(res, 404, { error: 'pane-not-found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat?.steer || chat.queueEnabled?.() !== true) return this.json(res, 503, { error: 'chat-unavailable' });
    const clientMessageId = decodePathSegment(rawMessageId) ?? '';
    this.readJsonBody(req, res, (body) => {
      if (!parseSteerBody(body)) return this.json(res, 400, { error: 'invalid-chat-request', detail: 'body must be {"deliver":"steer"}', clientMessageId });
      const wire = steerResponse(chat.steer!(chatOwner(principal), id, clientMessageId), clientMessageId);
      return this.json(res, wire.status, wire.body);
    }, CHAT_CANCEL_MAX_BODY_BYTES);
  }

  /**
   * `POST /api/sessions/:id/chat/messages` (N4). The route adds the principal
   * gates and the wire mapping; binding, identity, receipts and the guarded
   * write are the daemon's shared send path, the same one the desktop uses.
   */
  private handleChatSend(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    url: URL,
    principal: WebPrincipal,
  ): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Sending to a chat types into this pane');
    const id = decodePathSegment(rawId);
    const pane = id === null ? undefined : this.conversableSession(id);
    if (!pane || id === null) return this.json(res, 404, { error: 'session not found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat && !this.chatV2For(id)) return this.json(res, 503, { error: 'chat-unavailable' });
    const incarnation = pane.meta.incarnationId;

    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const fresh = await this.reauthorizeChatWrite(req, res, url, principal, id, pane, incarnation);
        if (!fresh) return;
        const parsed = parseSendBody(body);
        if (!parsed.ok) {
          return this.json(res, 400, {
            error: 'invalid-chat-request',
            detail: parsed.detail,
            effect: 'none',
            ...(parsed.clientMessageId !== undefined ? { clientMessageId: parsed.clientMessageId } : {}),
          });
        }
        return this.dispatchChatSend(req, res, url, principal, fresh, id, pane, incarnation, parsed.value);
      })().catch((err: unknown) => this.failRequest(res, err));
    }, CHAT_SEND_MAX_BODY_BYTES);
  }

  /**
   * The chat send after the body parsed and the caller was re-authorized: the
   * pane's refusals, the daemon queue opt-in, the shared send path and the
   * wire mapping. `POST /api/moa/messages` delegates here once the Moa pane exists.
   */
  private async dispatchChatSend(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    fresh: WebPrincipal,
    id: string,
    pane: ManagedSession,
    incarnation: string | undefined,
    value: Omit<SendBody, 'historyEpoch'> & { historyEpoch?: string },
  ): Promise<void> {
    const chat = this.deps.chat?.() ?? null;
    const { clientMessageId } = value;
    // A chat-v2 record is read + approve only on the phone, like a managed one.
    if (this.chatV2For(id)) {
      const refused = chatV2SendResponse(clientMessageId);
      return this.json(res, refused.status, refused.body);
    }
    if (!chat) return this.json(res, 503, { error: 'chat-unavailable' });
    // Moa's own permission dialog is up: Enter would answer it, and its only
    // answer path is the desktop. Same refusal as a dialog the screen shows.
    if (this.moaDialogUp(id)) {
      const blocked = sendResponse({ clientMessageId, replayed: false, result: 'blocked', effect: 'none', error: 'chat-blocked', blockedBy: 'terminal' }, clientMessageId);
      return this.json(res, blocked.status, blocked.body);
    }
    let outcome;
    try {
      // The cap on THIS request opts it into the daemon queue.
      const { deliver, ...send } = value;
      const queue = clientCaps(req).chatQueue === true && chat.queueEnabled?.() === true
        ? { authorized: this.queuedChatAuthorizer(fresh, id, pane, incarnation), ...(deliver ? { deliver } : {}) } : undefined;
      outcome = await chat.send({
        owner: chatOwner(fresh),
        id,
        ...send,
        managedReadOnly: true,
        authorized: this.chatWriteAuthorizer(req, res, url, principal, id, pane, incarnation),
        ...(queue ? { queue } : {}),
      });
    } catch (err) {
      // No `effect`: the write stage is unknown, and the client's rule for a
      // 5xx without one is "unknown — ask the receipt", never "nothing sent".
      this.deps.log('warn', `[web] chat send threw for ${id}: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'chat-send-failed', clientMessageId });
    }
    const wire = sendResponse(outcome, clientMessageId);
    this.json(res, wire.status, wire.body);
  }

  private moaWire(res: http.ServerResponse, wire: MoaWakeWire): void {
    return this.json(res, wire.status, wire.body, wire.headers);
  }

  /**
   * The `{clientMessageId, text}` body of a phone message (`POST
   * /api/moa/messages`, and `POST /api/rooms/:workspaceId/messages` with its
   * `threadId`): exactly those fields and `extra`, the chat send id and text
   * rules. Answers the 400 itself and returns null when the body fails them.
   */
  private parsePhoneMessageBody(
    res: http.ServerResponse,
    body: unknown,
    extra: readonly string[],
    opts: { allowEmptyText?: boolean } = {},
  ): { clientMessageId: string; text: string; fields: Record<string, unknown> } | null {
    const o = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const cmid = typeof o?.clientMessageId === 'string' ? o.clientMessageId : undefined;
    const invalid = (detail: string) => {
      this.json(res, 400, { error: 'invalid-chat-request', detail, effect: 'none', ...(cmid !== undefined ? { clientMessageId: cmid } : {}) });
      return null;
    };
    if (!o) return invalid('body must be a JSON object');
    const unknown = Object.keys(o).find((k) => k !== 'clientMessageId' && k !== 'text' && !extra.includes(k));
    if (unknown !== undefined) return invalid(`unknown field: ${unknown.slice(0, 64)}`);
    if (cmid === undefined) return invalid('clientMessageId must be a string');
    if (typeof o.text !== 'string') return invalid('text must be a string');
    const text = o.text;
    const idCheck = checkChatId(cmid, this.now(), CHAT_MESSAGE_RETENTION_MS);
    if (idCheck === 'invalid') return invalid('clientMessageId');
    if (idCheck === 'expired') {
      this.json(res, 400, { error: 'message-id-expired', effect: 'none', clientMessageId: cmid });
      return null;
    }
    if (!text.trim() && opts.allowEmptyText !== true) return invalid('text');
    // The chat send limit and its refusal, so a client has one rule.
    if (text.length > CHAT_SEND_MAX_UNITS) {
      this.json(res, 400, { error: 'text-too-long', result: 'error', limit: 'units', effect: 'none', clientMessageId: cmid });
      return null;
    }
    return { clientMessageId: cmid, text, fields: o };
  }

  /** `/api/config` `botMessages`: the room message route would pass its gates for this caller. */
  private roomMessageWritable(principal: WebPrincipal): boolean {
    const desktop = this.availableDesktop();
    return !!this.deps.moaWake && this.chatWriteRefusal(principal) === null &&
      desktop?.supports(MOA_WAKE_COMMAND) === true && desktop.supports(FACTORY_THREAD_MESSAGE_CAPABILITY);
  }

  /** `/api/config` `botAttachments`: the room message route takes photos from this caller. */
  private roomAttachmentsWritable(principal: WebPrincipal): boolean {
    return this.roomMessageWritable(principal) && this.opts?.allowUpload === true && this.deps.uploadsDir !== undefined &&
      this.availableDesktop()?.supports(FACTORY_THREAD_ATTACHMENTS_CAPABILITY) === true;
  }

  /**
   * The uploads a new room message names, read once its receipt is begun:
   * each a regular file of this server's uploads folder (never a link), at
   * most the upload cap, PNG or JPEG by its bytes; main copies it again from
   * its own path and checks it is these bytes. One that is gone is sent by
   * name alone (`missing`): a retry of a message whose card is already up
   * needs no file (main reuses the card's photos), and main refuses a new
   * one, which then answers `attachment-not-found`.
   */
  private async readRoomMessageUploads(uploads: readonly string[], clientMessageId: string): Promise<{ ok: true; attachments: MoaWakeAttachment[]; missing: number[] } | { ok: false; wire: { status: number; body: Record<string, unknown> } }> {
    const dir = this.deps.uploadsDir;
    const refuse = (status: number, error: string, index: number, extra: Record<string, unknown> = {}) =>
      ({ ok: false as const, wire: { status, body: { error, index, ...extra, effect: 'none', clientMessageId } } });
    const tooLarge = (index: number) => refuse(413, 'attachment-too-large', index, { limit: ROOM_ATTACHMENT_LIMITS.SOURCE_MAX_BYTES });
    const out: MoaWakeAttachment[] = [];
    const missing: number[] = [];
    for (const [index, name] of uploads.entries()) {
      let data: Buffer | null = null;
      if (dir) {
        const file = path.join(dir, name);
        try {
          const st = await fs.promises.lstat(file);
          if (st.isFile() && !st.isSymbolicLink()) {
            if (st.size > ROOM_ATTACHMENT_LIMITS.SOURCE_MAX_BYTES) return tooLarge(index);
            const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
            try {
              const fst = await handle.stat();
              if (fst.size > ROOM_ATTACHMENT_LIMITS.SOURCE_MAX_BYTES) return tooLarge(index);
              if (fst.isFile()) data = await handle.readFile();
            } finally {
              await handle.close().catch(() => undefined);
            }
          }
        } catch {
          data = null;
        }
      }
      if (!data) {
        missing.push(index);
        out.push({ uploadId: name });
        continue;
      }
      if (!sniffImageExt(data)) return refuse(415, 'attachment-unsupported', index);
      out.push({ uploadId: name, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
    }
    return { ok: true, attachments: out, missing };
  }

  /**
   * `POST /api/rooms/:workspaceId/messages` `{clientMessageId, text,
   * threadId}`: a message to one conversation of the desktop's Bots page — a
   * bot's 1:1 (`dm:<botId>`) or a group chat (`group:<groupId>`, or `general`
   * for a group made from the room). The gates, body rules and answers of
   * `POST /api/moa/messages` on the factory route, on the same receipt file:
   * the desktop posts the owner's card in that thread and queues a wake for
   * each bot it is for, or refuses before posting when no bot there is on.
   * Optional `attachments: [{uploadId}]`: photos this server's upload routes
   * stored, named in the receipt by their upload names and read only once
   * the id is new (readRoomMessageUploads); with them the text may be empty.
   */
  private handleRoomMessage(req: http.IncomingMessage, res: http.ServerResponse, url: URL, principal: WebPrincipal, rawWorkspaceId: string): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Sending to a bot needs input');
    const workspaceId = decodePathSegment(rawWorkspaceId);
    if (workspaceId === null || !isPhoneRoomWorkspaceId(workspaceId)) return this.json(res, 404, { error: 'room-not-found' });
    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || !sameCaller(principal, fresh.principal)) return this.json(res, 401, { error: 'authorization-expired' });
        if (this.chatWriteRefusal(fresh.principal) !== null) return this.refuseInput(res, fresh.principal, 'Input permission changed');
        const caller = fresh.principal;
        // With photos the words may be empty (a photo-only message).
        const withPhotos = !!body && typeof body === 'object' && Array.isArray((body as { attachments?: unknown }).attachments) &&
          ((body as { attachments: unknown[] }).attachments.length > 0);
        const parsed = this.parsePhoneMessageBody(res, body, ['threadId', 'attachments'], { allowEmptyText: withPhotos });
        if (!parsed) return;
        const { clientMessageId: cmid, text } = parsed;
        // A conversation's own thread only: a bot's 1:1 or a group chat's.
        const threadId = parseThreadId(parsed.fields.threadId);
        if (!threadId || !(dmThreadBot(threadId) || groupThreadGroup(threadId) || threadId === 'general')) {
          return this.json(res, 400, { error: 'invalid-chat-request', detail: 'threadId', effect: 'none', clientMessageId: cmid });
        }
        const uploads = parsed.fields.attachments === undefined ? [] : roomMessageUploads(parsed.fields.attachments);
        if (uploads === null) return this.json(res, 400, { error: 'invalid-chat-request', detail: 'attachments', effect: 'none', clientMessageId: cmid });
        const target = { workspaceId, threadId };
        const owner = chatOwner(caller);
        const wake = this.deps.moaWake?.() ?? null;
        if (!wake) return this.json(res, 503, { error: 'desktop-unavailable', clientMessageId: cmid });
        const seen = wake.peek(owner, cmid, text, target, uploads);
        if (seen) return this.moaWire(res, seen);
        // The chat path never carries a room message: an id it spent is reused.
        const prior = this.deps.chat?.()?.priorSend?.(owner, cmid);
        if (prior && prior.view.state !== 'unknown') return this.json(res, 409, { error: 'message-id-reused', clientMessageId: cmid });
        // A new message with photos (a replay answered above, whatever the
        // grants and the desktop are now): the upload grant, and a desktop
        // that takes photos.
        if (uploads.length > 0) {
          if (this.opts?.allowUpload !== true) {
            return this.json(res, 403, { error: 'uploads-disabled: server started without --allow-upload', effect: 'none', clientMessageId: cmid });
          }
          if (this.availableDesktop()?.supports(FACTORY_THREAD_ATTACHMENTS_CAPABILITY) !== true) {
            return this.json(res, 409, { error: 'attachments-unsupported', effect: 'none', clientMessageId: cmid });
          }
        }
        if (caller.kind === 'device') {
          try { this.deps.auditMoaSend?.({ deviceId: caller.deviceId, sessionId: `room:${workspaceId}`, route: 'wake' }); } catch { /* best-effort */ }
        } else {
          this.deps.log('info', '[web] bot message sent by the operator');
        }
        return this.moaWire(res, await wake.roomMessage({
          owner, clientMessageId: cmid, text, target, ...(caller.kind === 'device' ? { deviceId: caller.deviceId } : {}),
          ...(uploads.length > 0 ? { uploads, readAttachments: () => this.readRoomMessageUploads(uploads, cmid) } : {}),
        }));
      })().catch((err: unknown) => this.failRequest(res, err));
    }, CHAT_SEND_MAX_BODY_BYTES);
  }

  /**
   * `POST /api/moa/messages` `{clientMessageId, text}`: a message to Moa
   * whether or not its brain runs yet. Same gates as a chat send. A wake
   * receipt for the id answers first, so a retry after the pane appeared is
   * never a second turn; with the Moa pane up the message takes the chat send
   * path (same id, recorded in the chat receipt); without it, main starts the
   * brain with it (`moa.wake`, MoaWakeService).
   */
  private handleMoaSend(req: http.IncomingMessage, res: http.ServerResponse, url: URL, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Sending to Moa types into its pane');
    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || !sameCaller(principal, fresh.principal)) return this.json(res, 401, { error: 'authorization-expired' });
        if (this.chatWriteRefusal(fresh.principal) !== null) return this.refuseInput(res, fresh.principal, 'Input permission changed');
        const caller = fresh.principal;
        const parsed = this.parsePhoneMessageBody(res, body, []);
        if (!parsed) return;
        const { clientMessageId: cmid, text } = parsed;
        const owner = chatOwner(caller);
        const wake = this.deps.moaWake?.() ?? null;
        const seen = wake?.peek(owner, cmid, text);
        if (seen) return this.moaWire(res, seen);
        // A send the chat path already carried — maybe to a Moa pane that has
        // since gone away — replays; it never becomes a wake or a second send.
        const prior = this.moaPriorSend(owner, cmid, text);
        if (prior) return this.json(res, prior.status, prior.body);
        // A desktop whose agent factory is on takes the message as a queued
        // wake for its HQ bot (a room card answers it). Off: main says so,
        // the receipt is released, and the Moa path below runs unchanged.
        if (wake && this.availableDesktop()?.supports(FACTORY_PHONE_MESSAGE_CAPABILITY)) {
          const queued = await wake.factoryMessage({
            owner, clientMessageId: cmid, text, ...(caller.kind === 'device' ? { deviceId: caller.deviceId } : {}),
          });
          if (queued) {
            if (caller.kind === 'device') {
              try { this.deps.auditMoaSend?.({ deviceId: caller.deviceId, sessionId: 'moa-wake', route: 'wake' }); } catch { /* best-effort */ }
            } else {
              this.deps.log('info', '[web] Moa message queued for the factory by the operator');
            }
            return this.moaWire(res, queued);
          }
        }
        const sessionId = this.moaSessionIdField().moaSessionId;
        if (sessionId !== undefined) return this.moaDelegateSend(req, res, url, principal, caller, sessionId, cmid, text);
        if (!wake) return this.json(res, 503, { error: 'desktop-unavailable', clientMessageId: cmid });
        // An accepted wake is starting the brain and its pane is not up yet:
        // a second message cannot reach it either way, so it waits.
        if (wake.isStarting()) {
          return this.json(res, 409, { error: 'moa-starting', clientMessageId: cmid }, { 'Retry-After': MOA_WAKE_RETRY_AFTER.starting });
        }
        // The audit line is written before the request leaves, like a chat send's.
        if (caller.kind === 'device') {
          try { this.deps.auditMoaSend?.({ deviceId: caller.deviceId, sessionId: 'moa-wake', route: 'wake' }); } catch { /* best-effort */ }
        } else {
          this.deps.log('info', '[web] Moa wake requested by the operator');
        }
        return this.moaWire(res, await wake.wake({
          owner, clientMessageId: cmid, text, ...(caller.kind === 'device' ? { deviceId: caller.deviceId } : {}),
        }));
      })().catch((err: unknown) => this.failRequest(res, err));
    }, CHAT_SEND_MAX_BODY_BYTES);
  }

  /**
   * A chat send this caller already made under `clientMessageId`, on any pane,
   * as the chat route's replay would answer it; null when there is none. Moa
   * panes come and go, so the pane it went to need not be the current one —
   * but it must be a brain pane: an id spent on an ordinary pane, or on other
   * text, is reused.
   */
  private moaPriorSend(owner: ChatOwner, clientMessageId: string, text: string): WireResponse | null {
    const prior = this.deps.chat?.()?.priorSend?.(owner, clientMessageId, text);
    if (!prior || prior.view.state === 'unknown') return null;
    if (!isBrainPtyId(prior.paneId) || prior.sameText === false) {
      return { status: 409, body: { error: 'message-id-reused', clientMessageId } };
    }
    const view = prior.view;
    if (view.queue) {
      return sendResponse({ clientMessageId, replayed: true, queueState: view.queue.state, ...(view.queue.reason ? { queueReason: view.queue.reason } : {}) }, clientMessageId);
    }
    if (view.state === 'pending' || view.state === 'queued') return sendResponse({ clientMessageId, replayed: true, pending: true }, clientMessageId);
    const effect = view.state === 'submitted' ? 'submitted' : view.state === 'refused' ? 'none' : 'uncertain';
    return sendResponse({
      clientMessageId, replayed: true, effect,
      ...(view.result ? { result: view.result } : {}),
      ...(view.error ? { error: view.error } : {}),
      ...(view.queued ? { queued: true as const } : {}),
    }, clientMessageId);
  }

  /** The Moa pane exists: the chat send path, with the conversation the daemon resolves itself. */
  private async moaDelegateSend(
    req: http.IncomingMessage, res: http.ServerResponse, url: URL, principal: WebPrincipal,
    fresh: WebPrincipal, sessionId: string, clientMessageId: string, text: string,
  ): Promise<void> {
    const pane = this.moaSession(sessionId);
    const chat = this.deps.chat?.() ?? null;
    if (!pane) return this.json(res, 409, { error: 'moa-starting', clientMessageId }, { 'Retry-After': MOA_WAKE_RETRY_AFTER.starting });
    if (!chat) return this.json(res, 503, { error: 'chat-unavailable', clientMessageId });
    // Stopped on its own dialog or a startup screen: say so, not "starting" —
    // only the desktop can answer it, and the brain has no conversation yet.
    if (this.moaDialogUp(sessionId)) {
      const blocked = sendResponse({ clientMessageId, replayed: false, result: 'blocked', effect: 'none', error: 'chat-blocked', blockedBy: 'terminal' }, clientMessageId);
      return this.json(res, blocked.status, blocked.body);
    }
    const resolution = await chat.resolve(sessionId);
    const agentSessionId = hasConversation(resolution) ? resolutionAgentSessionId(resolution) : undefined;
    const historyEpoch = resolutionEpoch(resolution);
    // The pane is up but the brain has not reported its conversation yet.
    if (!agentSessionId) {
      return this.json(res, 409, { error: 'moa-starting', clientMessageId }, { 'Retry-After': MOA_WAKE_RETRY_AFTER.starting });
    }
    return this.dispatchChatSend(req, res, url, principal, fresh, sessionId, pane, pane.meta.incarnationId, {
      agentSessionId, ...(historyEpoch !== undefined ? { historyEpoch } : {}), clientMessageId, text,
    });
  }

  /**
   * `GET /api/moa/messages/:clientMessageId`: the caller's own message to
   * Moa, a wake or one the chat path carried. Transcript, not input, like
   * the chat receipt. `moaSessionId` rides along whenever the pane is up.
   */
  private handleMoaSendReceipt(res: http.ServerResponse, rawMessageId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
    const clientMessageId = decodePathSegment(rawMessageId) ?? '';
    const owner = chatOwner(principal);
    // With the factory on, Moa is a bot with no pane: no pane id rides along.
    const sessionId = factoryOn(this.desktopSidebarCache?.value ?? null) ? undefined : this.moaSessionIdField().moaSessionId;
    const withPane = sessionId !== undefined ? { moaSessionId: sessionId } : {};
    const view = this.deps.moaWake?.().view(owner, clientMessageId) ?? null;
    if (view) {
      return this.json(res, 200, {
        clientMessageId, state: view.state, ...(view.code ? { code: view.code } : {}),
        ...withPane,
      });
    }
    const prior = this.deps.chat?.()?.priorSend?.(owner, clientMessageId);
    // Only a send to a Moa (brain) pane is a message to Moa; the pane may be gone.
    const sent = prior && isBrainPtyId(prior.paneId) ? prior.view : null;
    if (!sent || sent.state === 'unknown') return this.json(res, 404, { error: 'unknown-message', clientMessageId });
    const state = sent.state === 'submitted' ? 'accepted'
      : sent.state === 'refused' ? 'failed'
        : sent.state === 'uncertain' ? 'uncertain' : 'pending';
    return this.json(res, 200, {
      clientMessageId, state,
      ...(state === 'failed' && sent.error ? { code: sent.error } : {}),
      ...withPane,
    });
  }

  /**
   * The global `moa` event: `{moaSessionId}` when the Moa pane appears or
   * changes, `{moaSessionId:null}` when it goes away. Index calls this on
   * every Moa pane push; it fires only when the resolved id changed.
   */
  emitMoaChanged(): void {
    const paneId = this.moaSessionIdField().moaSessionId ?? null;
    if (paneId !== null) this.deps.moaWake?.().paneAppeared();
    // With the factory on, Moa is a bot with no pane: the event names none.
    const sessionId = factoryOn(this.desktopSidebarCache?.value ?? null) ? null : paneId;
    if (sessionId === this.lastMoaEventId) return;
    this.lastMoaEventId = sessionId;
    const body = JSON.stringify({ moaSessionId: sessionId });
    for (const client of this.eventClients) {
      try {
        writeSse(client.res, 'moa', body);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  /**
   * The global `browser.help` event: one frame per browser help request that
   * opened or closed in main's table (see phone/BrowserHelpTable.ts). Live
   * only, like `moa`: never recorded in the attention log, so it can never
   * push a pending approval out of the backlog, and a reconnecting phone
   * reads `GET /api/browser-help` instead of a replay. Sent only under the
   * transcript consent, which the list needs too. The frame is serialized
   * from an allowlist, so no prompt can ride along.
   */
  emitBrowserHelp(frames: readonly PhoneBrowserHelpFrame[]): void {
    if (this.opts?.allowTranscript !== true || this.eventClients.size === 0) return;
    for (const frame of frames) {
      const body = browserHelpFrameJson(frame);
      for (const client of this.eventClients) {
        try {
          writeSse(client.res, 'browser.help', body);
        } catch {
          /* client stream broken — its own 'close' handler cleans up */
        }
      }
    }
  }

  /**
   * `POST /api/sessions/:id/chat/cancel`: one ESC into the pane's running
   * Claude/Codex turn. Same gate order as send; the 404 names `pane-not-found`
   * so a client can tell a missing pane from a daemon without the route. The
   * `chat-cancel` cap is not required here: the route existing is the opt-in.
   */
  private handleChatCancel(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    url: URL,
    principal: WebPrincipal,
  ): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Stopping a turn types into this pane');
    const id = decodePathSegment(rawId);
    const pane = id === null ? undefined : this.conversableSession(id);
    if (!pane || id === null) return this.json(res, 404, { error: 'pane-not-found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat && !this.chatV2For(id)) return this.json(res, 503, { error: 'chat-unavailable' });
    const incarnation = pane.meta.incarnationId;

    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const fresh = await this.reauthorizeChatWrite(req, res, url, principal, id, pane, incarnation);
        if (!fresh) return;
        const parsed = parseCancelBody(body);
        if (!parsed.ok) {
          return this.json(res, 400, {
            error: 'invalid-chat-request',
            detail: parsed.detail,
            effect: 'none',
            ...(parsed.clientCancelId !== undefined ? { clientCancelId: parsed.clientCancelId } : {}),
          });
        }
        const { clientCancelId } = parsed.value;
        const authorize = this.chatWriteAuthorizer(req, res, url, principal, id, pane, incarnation, undefined, 'cancel');
        const v2 = this.chatV2For(id);
        if (v2) {
          const v2Outcome = await this.chatV2Cancels.cancel({
            owner: chatOwner(fresh), paneId: id, body: parsed.value, host: v2.host, authorized: () => authorize('first-write'),
          });
          const v2Wire = cancelResponse(v2Outcome);
          return this.json(res, v2Wire.status, v2Wire.body);
        }
        if (!chat) return this.json(res, 503, { error: 'chat-unavailable' });
        let outcome;
        try {
          outcome = await chat.cancel({ owner: chatOwner(fresh), id, ...parsed.value, authorized: () => authorize('first-write') });
        } catch (err) {
          // No `effect`: whether the ESC was written is unknown.
          this.deps.log('warn', `[web] chat cancel threw for ${id}: ${errMsg(err)}`);
          return this.json(res, 500, { error: 'cancel-failed', clientCancelId });
        }
        const wire = cancelResponse(outcome);
        this.json(res, wire.status, wire.body);
      })().catch((err: unknown) => this.failRequest(res, err));
    }, CHAT_CANCEL_MAX_BODY_BYTES);
  }

  /**
   * The caller gates every chat write route checks first, in their order:
   * send, launch, cancel and dequeue. The first refusal, or null.
   * `/api/config` advertises `chatSend`, `chatLaunch`, `chatQueue`,
   * `chatCancel` and `chatCancelOutcome` from this same answer
   * (`chatWritable`), so a key is never shown to a caller the route refuses.
   */
  private chatWriteRefusal(principal: WebPrincipal): 'transcript' | 'input' | null {
    if (this.opts?.allowTranscript !== true) return 'transcript';
    if (!this.mayInput(principal)) return 'input';
    return null;
  }

  /** `/api/config` `chatQueue`: chat writes pass, the queue loaded, and DELETE …/chat/queue/:id answers. */
  private chatQueueWorks(principal: WebPrincipal): boolean {
    const chat = this.deps.chat?.();
    return this.chatWritable(principal) && chat?.queueEnabled?.() === true && typeof chat?.dequeue === 'function';
  }

  /** Whether a chat write gets past every gate that does not depend on the pane (the caller's, and a bridge). */
  private chatWritable(principal: WebPrincipal): boolean {
    return this.chatWriteRefusal(principal) === null && (this.deps.chat?.() ?? null) !== null;
  }

  /** `GET /api/sessions/:id/chat/cancel/:clientCancelId`: transcript, not input; owner- and pane-bound (chatCancelOutcome.ts). */
  private handleChatCancelReceipt(res: http.ServerResponse, rawId: string, rawCancelId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
    const id = decodePathSegment(rawId);
    if (id === null || !this.conversableSession(id)) return this.json(res, 404, { error: 'pane-not-found' });
    const clientCancelId = decodePathSegment(rawCancelId) ?? '';
    const v2Progress = this.chatV2Cancels.progress(chatOwner(principal), id, clientCancelId);
    if (v2Progress) return this.json(res, 200, { clientCancelId, ...v2Progress });
    const wire = cancelReceiptResponse(this.deps.chat?.() ?? null, chatOwner(principal), id, clientCancelId);
    return this.json(res, wire.status, wire.body);
  }

  /**
   * `GET /api/sessions/:id/chat/messages/:clientMessageId` (§6.3). No
   * `mayInput` on purpose: a device whose grant was withdrawn after a send
   * must still learn whether that send landed. Owner binding keeps one device
   * from reading another's receipts.
   */
  private handleChatSendReceipt(res: http.ServerResponse, rawId: string, rawMessageId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
    const id = decodePathSegment(rawId);
    if (id === null || !this.conversableSession(id)) return this.json(res, 404, { error: 'session not found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat) return this.json(res, 503, { error: 'chat-unavailable' });
    const clientMessageId = decodePathSegment(rawMessageId) ?? '';
    const view = chat.receipt(chatOwner(principal), id, clientMessageId);
    return this.json(res, 200, {
      clientMessageId,
      state: view.state,
      ...(view.result ? { result: view.result } : {}),
      ...(view.error ? { error: view.error } : {}),
      ...(view.queued ? { queued: true } : {}),
      ...(view.queue ? { queue: { ...view.queue } } : {}),
      ...(view.agentSessionId ? { agentSessionId: view.agentSessionId } : {}),
      ...(view.historyEpoch ? { historyEpoch: view.historyEpoch } : {}),
      ...(typeof view.at === 'number' ? { at: view.at } : {}),
    });
  }

  /**
   * `POST /api/sessions/:id/chat/launch` (N8). Types a fixed launcher into
   * the pane's own empty shell; the daemon owns every readiness check. The
   * dangerous modes need the operator's server ceiling AND a per-request
   * `confirm` naming the exact combination (§3.4), and the ceiling is read
   * again inside the predicate that runs just before the launcher is typed.
   */
  private handleChatLaunch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    url: URL,
    principal: WebPrincipal,
  ): void {
    res.setHeader('Cache-Control', 'no-store');
    const refusal = this.chatWriteRefusal(principal);
    if (refusal === 'transcript') return this.refuseTranscript(res);
    if (refusal === 'input') return this.refuseInput(res, principal, 'Starting an agent runs a command on this machine');
    const id = decodePathSegment(rawId);
    const pane = id === null ? undefined : this.readableSession(id);
    if (!pane || id === null) return this.json(res, 404, { error: 'session not found' });
    const chat = this.deps.chat?.() ?? null;
    if (!chat && !this.chatV2For(id)) return this.json(res, 503, { error: 'chat-unavailable' });
    const incarnation = pane.meta.incarnationId;

    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const fresh = await this.reauthorizeChatWrite(req, res, url, principal, id, pane, incarnation);
        if (!fresh) return;
        const parsed = parseLaunchBody(body);
        if (!parsed.ok) {
          return this.json(res, 400, {
            error: 'invalid-chat-request',
            detail: parsed.detail,
            effect: 'none',
            ...(parsed.clientLaunchId !== undefined ? { clientLaunchId: parsed.clientLaunchId } : {}),
          });
        }
        const { agent, mode, prompt, resume, clientLaunchId } = parsed.value;
        const age = checkChatId(clientLaunchId, this.now(), CHAT_LAUNCH_RETENTION_MS);
        if (age === 'invalid') {
          return this.json(res, 400, {
            error: 'invalid-chat-request',
            detail: 'clientLaunchId must be <13-digit ms>-<lowercase uuid>',
            effect: 'none',
            clientLaunchId,
          });
        }
        // Past the receipt lifetime `unknown` no longer proves "never typed",
        // so the id is refused rather than risking a second launcher.
        if (age === 'expired') return this.json(res, 400, { error: 'launch-id-expired', effect: 'none', clientLaunchId });
        // A fenced pane's agent starts only through main (paneFence.ts).
        if (this.deps.paneFenceOn?.(id) === true) {
          return this.json(res, 409, { error: 'worker-fence', detail: PANE_FENCE_WEB_REFUSAL, effect: 'none', clientLaunchId });
        }
        // The anchor shell of a chat-v2 pane is idle, but the pane has a writer: the driver.
        if (this.chatV2For(id)) {
          const refused = chatV2LaunchResponse(clientLaunchId);
          return this.json(res, refused.status, refused.body);
        }
        if (!chat) return this.json(res, 503, { error: 'chat-unavailable' });

        const owner = chatOwner(fresh);
        const dangerous = mode !== 'default';
        const trace = (outcome: string): void => {
          if (!dangerous) return;
          try {
            chat.traceDangerousLaunch({ at: this.now(), owner, paneId: id, agent, mode, clientLaunchId, outcome });
          } catch (err) {
            this.deps.log('warn', `[web] dangerous launch trace failed: ${errMsg(err)}`);
          }
        };
        const modeRefusal = dangerousLaunchRefusal(agent, mode, parsed.value.confirm, this.opts?.allowDangerousLaunch === true);
        if (modeRefusal) {
          trace(modeRefusal.status === 403 ? 'dangerous-launch-disabled' : 'dangerous-mode-unconfirmed');
          return this.json(res, modeRefusal.status, { ...modeRefusal.body, clientLaunchId });
        }

        const fingerprint = JSON.stringify([id, incarnation ?? null, agent, mode, prompt ?? null, resume]);
        const begun = this.chatLaunchReceipts.begin(owner, clientLaunchId, id, fingerprint, this.now());
        if (begun.kind === 'conflict') return this.json(res, 409, { error: 'launch-id-conflict', effect: 'none', clientLaunchId });
        if (begun.kind === 'pending') return this.json(res, 202, { state: 'pending', replayed: true, clientLaunchId });
        if (begun.kind === 'replay') return this.json(res, 200, { ...begun.body, replayed: true });
        if (begun.kind === 'full') return this.json(res, 429, { error: 'launch-busy', effect: 'none', clientLaunchId });

        const authorize = this.chatWriteAuthorizer(req, res, url, principal, id, pane, incarnation,
          () => !dangerous || this.opts?.allowDangerousLaunch === true);
        // A chat-v2 record created while the launch ran (the desktop reserves the
        // pane before its first await) refuses it. Checked after the last await:
        // the bridge types right after this resolves, with no await between.
        let claimedByChatV2 = false;
        const authorized = async (stage?: 'first-write' | 'submit'): Promise<boolean> => {
          const ok = await authorize(stage);
          if (ok && this.chatV2For(id)) claimedByChatV2 = true;
          return ok && !claimedByChatV2;
        };
        let wire: WireResponse;
        let effect: 'none' | 'uncertain' | 'submitted';
        try {
          const outcome = await chat.launch({ id, agent, ...(prompt !== undefined ? { prompt } : {}), resume, mode, refuseConversation: true, authorized });
          wire = claimedByChatV2 && !outcome.ok ? chatV2LaunchResponse(clientLaunchId) : launchResponse(outcome, clientLaunchId);
          effect = outcome.ok ? 'submitted' : outcome.effect;
          if (outcome.ok) trace('submitted');
          else if (outcome.error === 'launch-unconfirmed') trace('launch-unconfirmed');
        } catch (err) {
          // The daemon passed its checks and then failed: whether the launcher
          // reached the shell is unknown, which is exactly `launch-unconfirmed`.
          this.deps.log('warn', `[web] chat launch threw for ${id}: ${errMsg(err)}`);
          wire = { status: 502, body: { error: 'launch-unconfirmed', effect: 'uncertain', clientLaunchId } };
          effect = 'uncertain';
          trace('launch-unconfirmed');
        }
        this.chatLaunchReceipts.finish(owner, clientLaunchId, effect, wire.status, wire.body);
        this.json(res, wire.status, wire.body);
      })().catch((err: unknown) => this.failRequest(res, err));
    }, CHAT_LAUNCH_MAX_BODY_BYTES);
  }

  /** `GET /api/sessions/:id/chat/launch/:clientLaunchId` — owner-bound, memory only. */
  private handleChatLaunchReceipt(res: http.ServerResponse, rawId: string, rawLaunchId: string, principal: WebPrincipal): void {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
    const id = decodePathSegment(rawId);
    if (id === null || !this.readableSession(id)) return this.json(res, 404, { error: 'session not found' });
    const clientLaunchId = decodePathSegment(rawLaunchId) ?? '';
    const state: LaunchReceiptState = this.chatLaunchReceipts.state(chatOwner(principal), id, clientLaunchId, this.now());
    return this.json(res, 200, { clientLaunchId, state });
  }

  /**
   * `GET /api/sessions/:id/commands?agent=` (N6): the native catalogue the
   * composer offers after `/` (Claude) or `$` (Codex). Names, descriptions
   * and the verbatim invocation only — the same no-new-grant reasoning as the
   * legacy list. Every refusal is a 200 `unavailable`, as the desktop RPC
   * answers, so a composer never has to tell "none" from "not now".
   */
  private async handleChatSkills(res: http.ServerResponse, id: string, agent: string): Promise<void> {
    if (agent !== 'claude' && agent !== 'codex') {
      return this.json(res, 400, { error: 'invalid-chat-request', detail: 'agent must be claude or codex' });
    }
    const unavailable = { state: 'unavailable', commands: [] };
    const chat = this.deps.chat?.() ?? null;
    if (!chat) return this.json(res, 200, unavailable);
    let catalog;
    try {
      catalog = await chat.skills(id, agent);
    } catch (err) {
      this.deps.log('warn', `[web] chat skills failed for ${id}: ${errMsg(err)}`);
      return this.json(res, 200, unavailable);
    }
    return this.json(res, 200, {
      state: catalog.state,
      ...(catalog.reason ? { reason: catalog.reason } : {}),
      commands: catalog.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        source: skill.source,
        kind: 'skill',
        invocation: skill.invocation,
      })),
    });
  }

  /**
   * The pane a phone is allowed to READ, or null.
   *
   * `getSession` alone is not that question. The orchestrator brain's own TUI is
   * a live daemon session, and `listSessions` already excludes it from the phone
   * — it is not a worker pane, and it must not be attachable or approvable from
   * a phone. The transcript routes checked existence only, so a device that
   * learned a brain id (the prefix is guessable, and an approval or notify event
   * can carry one) could read the orchestrator's whole conversation. Same 404 as
   * a missing pane on purpose: "not yours to read" and "gone" are one answer
   * here, and a distinct error would confirm the id.
   */
  private readableSession(sessionId: string): ReturnType<DaemonSessionManager['getSession']> {
    const managed = this.deps.sessionManager.getSession(sessionId);
    if (!managed) return undefined;
    return isBrainPty({ id: sessionId, env: managed.meta.env }) ? undefined : managed;
  }

  /**
   * The pane THIS caller may attach to (stream bytes from, type into), or null.
   *
   * #1388 — the byte routes resolved their pane with a bare `getSession`, so
   * a paired device that learned a brain id could open `/api/stream?session=`
   * on it and read the orchestrator's raw terminal, while `/api/sessions` and
   * the transcript routes had long refused the same id. The exclusion could
   * not simply be added to `handleStream`: the operator token legitimately
   * streams every pane, brain included (the desktop's own remote mirror rides
   * this route). So the gate follows the credential class — a device gets
   * `readableSession`'s answer, the operator keeps `getSession`'s. Every
   * per-pane route a device can reach (stream, input, resize, delete, diff,
   * commands) resolves through here, so the 404 is the same on all of them.
   */
  private attachableSession(
    principal: WebPrincipal,
    sessionId: string,
  ): ReturnType<DaemonSessionManager['getSession']> {
    return principal.kind === 'operator'
      ? this.deps.sessionManager.getSession(sessionId)
      : this.readableSession(sessionId);
  }

  /**
   * The Moa (HQ brain) pane, when `sessionId` names it and main still vouches
   * for it: Moa on, its HQ present, and this live session that HQ's brain
   * (see moaPane.ts). Undefined otherwise, including for every other brain.
   *
   * The ONE brain pane a paired device may reach, and only through the routes
   * that resolve with `conversableSession` / `inputSession`: turns, chat and
   * raw input. Every other per-pane route keeps `readableSession` /
   * `attachableSession`, so stream, resize, delete, files, git, diff and the
   * rest still 404 it. Re-read on every check, so the in-flight re-checks see
   * a withdrawal the moment main pushes it.
   */
  private moaSession(sessionId: string): ManagedSession | undefined {
    const fact = this.deps.moaPane?.() ?? null;
    if (fact?.sessionId !== sessionId) return undefined;
    return resolveMoaPane(fact, (id) => this.deps.sessionManager.getSession(id));
  }

  /** `{moaSessionId}` while the Moa pane resolves, else nothing. */
  private moaSessionIdField(): { moaSessionId?: string } {
    const sessionId = this.deps.moaPane?.()?.sessionId;
    return sessionId !== undefined && this.moaSession(sessionId) ? { moaSessionId: sessionId } : {};
  }

  /** The Moa pane's own permission dialog, or a startup screen, is on screen (main's flags, see moaPane.ts). */
  private moaDialogUp(sessionId: string): boolean {
    const fact = this.deps.moaPane?.();
    return (fact?.dialog !== undefined || fact?.blockedOnTui === true) && !!this.moaSession(sessionId);
  }

  /** `readableSession`, plus the Moa pane: the turn and chat routes only. */
  private conversableSession(sessionId: string): ManagedSession | undefined {
    return this.readableSession(sessionId) ?? this.moaSession(sessionId);
  }

  /** `attachableSession`, plus the Moa pane: `POST /api/input` only. */
  private inputSession(principal: WebPrincipal, sessionId: string): ManagedSession | undefined {
    return this.attachableSession(principal, sessionId) ?? this.moaSession(sessionId);
  }

  /** One device-audit line for a phone send that reached the Moa pane. */
  private auditMoaSend(principal: WebPrincipal, sessionId: string, route: 'chat' | 'input'): void {
    // The caller decided the write went to the Moa pane, before the write.
    if (principal.kind !== 'device') return;
    try {
      this.deps.auditMoaSend?.({ deviceId: principal.deviceId, sessionId, route });
    } catch {
      // Best-effort, like every other audit line.
    }
  }

  /**
   * `GET /api/sessions/:id/turns/block?srcOffset=&n=&eventId=` — the body behind
   * a code-block or tool-body chip, the phone's half of what the desktop does
   * over `daemon.transcript.codeBlock`.
   *
   * Bodies never ride the turn page itself (A3): the page carries a chip with
   * `{n, lines, lang, srcOffset}` and the body is fetched here, on expand, as a
   * single bounded line read. Without this route the phone could render the chip
   * and nothing else — there was no way to open one.
   *
   * Same gate, same tag, same 404/503 split as `/turns`: this serves transcript
   * content, so `--allow-transcript` governs it and nothing else may.
   */
  private handleSessionTurnBlock(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): void {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) {
      this.json(res, 403, {
        error: 'transcript-disabled: server started without --allow-transcript',
        detail: 'restart with: wmux web --allow-transcript <your other flags>',
      });
      return;
    }
    if (!this.conversableSession(sessionId)) {
      this.json(res, 404, { error: 'session not found' });
      return;
    }
    const projector = this.deps.projector?.() ?? null;
    if (!projector) {
      this.json(res, 503, { error: 'transcript projector unavailable' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    // Read the raw params first. `Number()` maps BOTH a missing param (null) and
    // an empty one ('') to 0, so `?n=1` and `?srcOffset=&n=1` would each read as
    // "offset 0" and quietly answer with a block from the first line of the
    // transcript instead of refusing (review: CodeRabbit).
    const num = (raw: string | null): number =>
      raw === null || raw.trim() === '' ? NaN : Number(raw);
    const srcOffset = num(url.searchParams.get('srcOffset'));
    const n = num(url.searchParams.get('n'));
    if (!Number.isFinite(srcOffset) || srcOffset < 0 || !Number.isFinite(n) || n < 1) {
      this.json(res, 400, {
        error: 'bad-block-ref',
        detail: 'srcOffset must be a non-negative integer and n a positive one',
      });
      return;
    }
    // The event id is what stops a rotated file from answering with a DIFFERENT
    // conversation's code at the same offset. Optional on the wire because a
    // producer may not have attributed one, and the projector then falls back to
    // matching `n` alone — exactly the desktop RPC's contract.
    const eventId = url.searchParams.get('eventId') ?? undefined;

    const found = projector.codeBlock(sessionId, {
      srcOffset: Math.floor(srcOffset),
      n: Math.floor(n),
      ...(eventId ? { eventId } : {}),
    });
    // A ref that no longer resolves is a 404 rather than an empty 200: the chip
    // is stale (file rotated, offset mid-line, block gone), and a phone that got
    // `{body: ''}` would render an empty expansion as if the block were empty.
    if (!found) {
      this.json(res, 404, { error: 'block not found' });
      return;
    }
    // The desktop reads this over a local pipe; the phone may be on a hotel
    // network, and one transcript line can legitimately hold megabytes of tool
    // output. Cut at the cap and SAY so, rather than shipping the whole thing or
    // pretending the block ends here — `truncated` is what stops a user copying
    // a shortened body out with nothing saying it was shortened.
    const bytes = Buffer.byteLength(found.body, 'utf8');
    if (bytes > MAX_BLOCK_BODY_BYTES) {
      // StringDecoder rather than `.toString()`: a byte cut lands mid-sequence
      // as often as not, and toString would hand the phone a U+FFFD at the seam.
      // The decoder holds the incomplete tail back instead, and never calling
      // `end()` is what discards it.
      const head = new StringDecoder('utf8').write(
        Buffer.from(found.body, 'utf8').subarray(0, MAX_BLOCK_BODY_BYTES),
      );
      this.json(res, 200, { body: head, bytes, truncated: true });
      return;
    }
    this.json(res, 200, { body: found.body, bytes });
  }

  /**
   * `GET /api/sessions/:id/turns/image?path=<absolute>` — the BYTES behind an
   * image path the transcript named (a Read/Write tool input, or a photo the
   * phone itself uploaded), so a turn view can render a thumbnail instead of a
   * filename.
   *
   * Same gate, same tag as `/turns` and `/turns/block`: `--allow-transcript`
   * already grants "file contents the agent read", and a separate flag would
   * make the operator arm the same reading twice.
   *
   * The boundary is `meta.spawnCwd` ∪ `deps.uploadsDir`, and IT IS
   * `meta.spawnCwd`, NOT `meta.cwd`, for the reason spelled out on
   * handleSessionDiff: `meta.cwd` follows OSC 7, so any process inside the pane
   * can move it with three bytes of terminal output and aim this route at the
   * whole home directory. A record with no `spawnCwd` leaves the uploads
   * directory as the only root; with neither there is nothing to serve.
   * Outside the roots, the paths served are a file the pane's agent sent with
   * `SendUserFile`, or an image it opened with `Read` — see `sentFileTarget`.
   *
   * Everything a caller could use to map the disk answers 404 `image not
   * found` — outside the boundary, missing, a directory, unreadable. A 403 for
   * "outside" would confirm the path exists.
   */
  private async handleSessionTurnImage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    principal: WebPrincipal,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) {
      this.json(res, 403, {
        error: 'transcript-disabled: server started without --allow-transcript',
        detail: 'restart with: wmux web --allow-transcript <your other flags>',
      });
      return;
    }
    const managed = this.readableSession(sessionId);
    if (!managed) {
      this.json(res, 404, { error: 'session not found' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const raw = url.searchParams.get('path');
    // Absolute only, and a NUL is refused rather than truncated: Node throws on
    // one anyway, and refusing here keeps "what this route accepts" readable.
    if (raw === null || raw.trim() === '' || raw.includes('\0') || !path.isAbsolute(raw)) {
      this.json(res, 400, {
        error: 'bad-image-ref',
        detail: 'path must be an absolute filesystem path',
      });
      return;
    }
    // Before ANY filesystem call: on Windows a lookup on a UNC or device path
    // reaches the host it names (#1976). Same 404 as a missing file.
    if (!isLocalClientPath(raw)) {
      this.json(res, 404, { error: 'image not found' });
      return;
    }

    const roots = [managed.meta.spawnCwd, this.deps.uploadsDir].filter(
      (dir): dir is string => typeof dir === 'string' && dir.length > 0,
    );

    // Set only when the path resolves inside a root.
    let real: string | null = null;
    if (roots.length > 0) {
      let resolved: string | null;
      try {
        resolved = await fs.promises.realpath(raw);
      } catch {
        // Missing, or a link that does not resolve — indistinguishable from
        // "outside the boundary" on purpose.
        resolved = null;
      }
      // BOTH sides resolved: `/tmp` is a symlink to `/private/tmp` on macOS, so a
      // raw root would reject every file under it. And the containment test is
      // `path.relative`, never a string prefix — `/a/b` is not a prefix test away
      // from swallowing `/a/bc`.
      for (const root of resolved === null ? [] : roots) {
        let realRoot: string;
        try {
          realRoot = await fs.promises.realpath(root);
        } catch {
          continue;
        }
        const rel = path.relative(realRoot, resolved as string);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
        real = resolved;
        break;
      }
    }
    // Outside the roots, a file the pane's agent sent with SendUserFile, or an
    // image it opened with Read, is the other path served. Unlisted, expired
    // and missing all get the same 404. Only a sent file is audited: an image
    // the agent read is what the transcript grant already covers.
    const sentByAgent = real === null ? await this.sentFileTarget(sessionId, raw, 'SendUserFile') : null;
    const sent = sentByAgent ?? (real === null ? await this.sentFileTarget(sessionId, raw, 'Read') : null);
    if (sent) real = sent.real;
    if (real === null) {
      this.json(res, 404, { error: 'image not found' });
      return;
    }

    // Past the boundary check, everything else reads through ONE handle. A
    // second path lookup here is a window in which the file under an allowed
    // path becomes a symlink to somewhere else, or a small file becomes a large
    // one after the size gate has passed.
    // `openResolvedFile` re-checks what it opened instead of trusting
    // O_NOFOLLOW/O_NONBLOCK, which Node does not have on win32 (#1434); its
    // doc says what that covers and what it does not. Every refusal is the
    // same 404.
    const handle = await openResolvedFile(real);
    if (!handle) {
      this.json(res, 404, { error: 'image not found' });
      return;
    }
    try {
      const stat = await handle.stat();
      // A sent file must not have been written after the call that sent it.
      if (!stat.isFile() || (sent && stat.mtimeMs > sent.sentAt + SENT_FILE_CLOCK_SKEW_MS)) {
        this.json(res, 404, { error: 'image not found' });
        return;
      }
      if (stat.size > MAX_TURN_IMAGE_BYTES) {
        // No exact size in the answer: the cap is the only number a caller
        // learns, never how big the thing behind the path really is.
        this.json(res, 413, {
          error: 'image-too-large',
          detail: `the cap is ${MAX_TURN_IMAGE_BYTES} bytes`,
        });
        return;
      }
      const head = Buffer.alloc(IMAGE_MAGIC_BYTES);
      const { bytesRead } = await handle.read(head, 0, IMAGE_MAGIC_BYTES, 0);
      // The BYTES decide, never the extension: a phone asked to render a text
      // file named `.png` shows a broken thumbnail, and `nosniff` plus a wrong
      // Content-Type is how a non-image gets a chance to be something else.
      const contentType = sniffImageContentType(head.subarray(0, bytesRead));
      if (!contentType) {
        this.json(res, 415, {
          error: 'not-an-image',
          detail: 'leading bytes are not PNG, JPEG, GIF or WebP',
        });
        return;
      }
      // Bounded by the size the gate saw, never "to EOF": holding the handle
      // does not freeze the file, and a pane process appending to it between
      // the stat and here would otherwise be buffered whole. One extra byte
      // probed past that size says whether it grew — then it is over the cap
      // by definition of what the gate approved.
      const body = Buffer.allocUnsafe(stat.size);
      let filled = 0;
      while (filled < body.length) {
        const { bytesRead } = await handle.read(body, filled, body.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const probe = await handle.read(Buffer.alloc(1), 0, 1, body.length);
      if (probe.bytesRead > 0) {
        this.json(res, 413, {
          error: 'image-too-large',
          detail: `the cap is ${MAX_TURN_IMAGE_BYTES} bytes`,
        });
        return;
      }
      if (filled < body.length) {
        // Shrank under us — what the gate approved is not what is there.
        this.json(res, 404, { error: 'image not found' });
        return;
      }
      if (sentByAgent) this.auditSentFile(principal, sessionId, sentByAgent.name, stat.size);
      res.writeHead(200, {
        'Content-Type': contentType,
        ...this.securityHeaders(),
        'Content-Length': String(body.length),
      });
      // Respect response backpressure instead of ending with an 8 MB chunk.
      const source = Readable.from((function* () {
        for (let offset = 0; offset < body.length; offset += 64 * 1024) yield body.subarray(offset, offset + 64 * 1024);
      })());
      res.once('close', () => source.destroy());
      source.pipe(res);
    } catch {
      // A read that fails after the handle opened (permissions, a device that
      // went away) is the same answer as a file that was never there. Unless
      // the 200 was already on the wire — then a JSON body would throw
      // ERR_HTTP_HEADERS_SENT on top, and the honest end is to cut the socket.
      if (res.headersSent) {
        res.destroy();
      } else {
        this.json(res, 404, { error: 'image not found' });
      }
    } finally {
      await handle.close().catch(() => { /* already gone — nothing to release */ });
    }
  }

  /**
   * `GET /api/sessions/:id/turns/file?path=<absolute>` — the bytes behind a
   * path the transcript named, for the files a phone can play as well as the
   * ones it can render: everything `/turns/image` serves, plus the ISO BMFF
   * video containers an agent produces.
   *
   * A deliberate COPY of `handleSessionTurnImage`'s gate, not a shared helper
   * it was rewired to call. Shipped phone builds depend on that route, and the
   * contract this one was written to (wmux-ios, 2026-09-20) asks in as many
   * words that it not be touched; refactoring it to reach a new abstraction is
   * a change to it, whatever the diff says about behaviour. The shared pieces
   * are the open itself, `openResolvedFile`: #1434 asked for both routes to
   * change together, and two copies of that check could drift apart; and the
   * `isLocalClientPath` gate that runs before any filesystem call, for the same
   * reason (#1976).
   *
   * Every piece of the boundary is load-bearing here for the reasons spelled
   * out on that handler: the roots are `meta.spawnCwd` ∪ `deps.uploadsDir` and
   * NOT `meta.cwd` (OSC 7 lets any process in the pane move that one), both
   * sides are realpath'd, containment is `path.relative` and never a string
   * prefix, and ONE handle carries the request from the gate to the last byte.
   * The `SendUserFile` addition (`sentFileTarget`) applies here as there.
   *
   * Two things differ from the image route, both forced by the size this one
   * accepts:
   *
   * - The bytes are STREAMED. A 128 MB cap with `Buffer.allocUnsafe(size)`
   *   behind it is a single request that can hold 128 MB.
   * - The type is sniffed BEFORE the cap is applied, because the cap depends on
   *   it. A consequence worth naming: a 200 MB text file is refused as
   *   `unsupported-type`, not `file-too-large`.
   */
  private async handleSessionTurnFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    principal: WebPrincipal,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (this.opts?.allowTranscript !== true) {
      this.json(res, 403, {
        error: 'transcript-disabled: server started without --allow-transcript',
        detail: 'restart with: wmux web --allow-transcript <your other flags>',
      });
      return;
    }
    const managed = this.readableSession(sessionId);
    if (!managed) {
      this.json(res, 404, { error: 'session not found' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const raw = url.searchParams.get('path');
    if (raw === null || raw.trim() === '' || raw.includes('\0') || !path.isAbsolute(raw)) {
      this.json(res, 400, {
        error: 'bad-file-ref',
        detail: 'path must be an absolute filesystem path',
      });
      return;
    }
    if (!isLocalClientPath(raw)) {
      this.json(res, 404, { error: 'file not found' });
      return;
    }

    const roots = [managed.meta.spawnCwd, this.deps.uploadsDir].filter(
      (dir): dir is string => typeof dir === 'string' && dir.length > 0,
    );

    let real: string | null = null;
    if (roots.length > 0) {
      let resolved: string | null;
      try {
        resolved = await fs.promises.realpath(raw);
      } catch {
        resolved = null;
      }
      for (const root of resolved === null ? [] : roots) {
        let realRoot: string;
        try {
          realRoot = await fs.promises.realpath(root);
        } catch {
          continue;
        }
        const rel = path.relative(realRoot, resolved as string);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
        real = resolved;
        break;
      }
    }
    // The SendUserFile addition, exactly as on the image route. (The Read
    // addition is image-route only.)
    const sent = real === null ? await this.sentFileTarget(sessionId, raw, 'SendUserFile') : null;
    if (sent) real = sent.real;
    if (real === null) {
      this.json(res, 404, { error: 'file not found' });
      return;
    }

    const handle = await openResolvedFile(real);
    if (!handle) {
      this.json(res, 404, { error: 'file not found' });
      return;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (sent && stat.mtimeMs > sent.sentAt + SENT_FILE_CLOCK_SKEW_MS)) {
        this.json(res, 404, { error: 'file not found' });
        return;
      }
      // A sent file may also be WebM, whose DocType sits past the first 16 bytes.
      const headBytes = sent ? SENT_FILE_MAGIC_BYTES : IMAGE_MAGIC_BYTES;
      const head = Buffer.alloc(headBytes);
      const { bytesRead } = await handle.read(head, 0, headBytes, 0);
      // The BYTES decide, never the extension — and before the cap, because
      // which cap applies is a fact about the type.
      const contentType = sent
        ? sniffSentFileContentType(head.subarray(0, bytesRead))
        : sniffTurnFileContentType(head.subarray(0, bytesRead));
      if (!contentType) {
        this.json(res, 415, {
          error: 'unsupported-type',
          detail: sent
            ? 'leading bytes are not PNG, JPEG, GIF, WebP, MP4, QuickTime or WebM'
            : 'leading bytes are not PNG, JPEG, GIF, WebP, MP4 or QuickTime',
        });
        return;
      }
      const cap = contentType.startsWith('video/') ? MAX_TURN_VIDEO_BYTES : MAX_TURN_IMAGE_BYTES;
      if (stat.size > cap) {
        // The cap is the only number a caller learns, never how big the thing
        // behind the path really is.
        this.json(res, 413, {
          error: 'file-too-large',
          detail: `the cap is ${cap} bytes`,
        });
        return;
      }

      // Content-Length before the first byte: the phone's progress bar reads
      // it, and it is the size the gate approved rather than whatever the file
      // turns out to be — the two checks after the stream are what reconcile
      // them.
      res.writeHead(200, {
        'Content-Type': contentType,
        ...this.securityHeaders(),
        'Content-Length': String(stat.size),
      });
      // `autoClose: false` or the stream closes the handle at 'end', and the
      // probe below — which is the whole point of holding one handle — would
      // read from a closed descriptor on every SUCCESSFUL transfer.
      const stream = handle.createReadStream({
        start: 0,
        end: stat.size - 1,
        autoClose: false,
      });
      // `pipe` unpipes when the response closes but never destroys its source,
      // so a phone that leaves mid-download would otherwise leave the wait
      // below pending for ever with the handle still held. Destroying turns the
      // walk-out into a rejection the catch already answers.
      const abort = (): void => {
        stream.destroy();
      };
      res.once('close', abort);
      // And 'close' may ALREADY have fired: every step of the gate above is an
      // await, and a phone on a slow link can be gone before the first byte.
      // A listener registered after the event never runs, and `res.write` on a
      // destroyed response does not throw — it returns false, so `pipe` parks
      // the source waiting for a 'drain' that is never coming and the wait
      // below never settles. The handle would be held for the life of the
      // daemon. Checking once, here, is what closes that window.
      if (res.destroyed) {
        stream.destroy();
        return;
      }
      try {
        // `{ end: false }`: whether this response gets a clean end or a cut
        // socket is decided by the probe, and pipe's default would have ended
        // it before the question was asked.
        stream.pipe(res, { end: false });
        await finished(stream);
      } finally {
        res.off('close', abort);
      }
      if (res.destroyed) return;
      // A file that SHRANK sends fewer bytes than the Content-Length already
      // promised, and a client holding that promise waits for a remainder that
      // is never coming. The header is long gone, so there is no JSON left to
      // answer with: cutting the socket is the honest end, and the buffered
      // route says the same thing with its 404 on `filled < body.length`.
      if (stream.bytesRead !== stat.size) {
        res.destroy();
        return;
      }
      // GROWTH needs nothing, and this is the one place the shape of this route
      // differs from what the contract sketched. The stream is bounded by
      // `end: stat.size - 1`, so bytes the gate never approved cannot ride out
      // behind the ones it did — the prefix that went out IS the whole response
      // its Content-Length promised. Cutting the socket on a grown file, as the
      // sketch had it, cannot reach the client as a failure (it already has
      // every byte the header announced) and lands instead on whatever is still
      // in the userland buffer: the same good response, truncated or not,
      // depending on timing. A probe whose only possible action is to corrupt a
      // correct answer is not a guard, so there is no probe.
      // A sent file is audited once every byte promised has gone out.
      if (sent) this.auditSentFile(principal, sessionId, sent.name, stat.size);
      res.end();
    } catch {
      if (res.headersSent) {
        res.destroy();
      } else {
        this.json(res, 404, { error: 'file not found' });
      }
    } finally {
      await handle.close().catch(() => { /* already gone — nothing to release */ });
    }
  }

  /**
   * Where to open `raw` when the transcript bound to this pane says its agent
   * sent that exact path to the user with `SendUserFile` — or, for `tool:
   * 'Read'`, opened that image with `Read` — successfully, under 24 hours ago,
   * with the call's time; or null.
   *
   * The match is on `raw` as the request spelled it, byte for byte against the
   * path the grant was recorded under (`SendUserFile`: the result's validated
   * `attachments[].path`, see sentFiles.ts; `Read`: `input.file_path`); `sentFileParts`
   * separately refuses `.`/`..` segments and doubled separators. A `Read`
   * grant (and a SendUserFile grant from a result without attachments) also
   * matches macOS's `/tmp/` ↔ `/private/tmp/` respelling, as a string. A
   * projected SendUserFile path that is the same file as one of the call's
   * validated attachments opens that attachment's path. Only the PARENT is
   * resolved: the last
   * component is opened as named, so `openResolvedFile` refuses it when it is a
   * symlink and checks the handle is the regular file it looked up.
   *
   * The binding is read again after the scan: a `session_start` (or a rebind)
   * that landed while it ran means the list read belongs to a session the
   * pane no longer shows, and nothing is served.
   */
  private async sentFileTarget(
    sessionId: string,
    raw: string,
    tool: GrantTool,
  ): Promise<{ real: string; name: string; sentAt: number } | null> {
    if (!isLocalClientPath(raw)) return null;
    if (!sentFileParts(raw)) return null;
    const projector = this.deps.projector?.() ?? null;
    const before = projector?.sentFileBinding(sessionId) ?? null;
    if (!projector || !before) return null;
    const grant = await this.sentFiles.grantFor(before.transcriptPath, raw, this.now(), tool);
    if (grant === null) return null;
    // What is opened is the granted path: `raw` itself, or the attachment a
    // projected SendUserFile path was found to be the same file as.
    if (!isLocalClientPath(grant.path)) return null;
    const parts = sentFileParts(grant.path);
    if (!parts) return null;
    const sentAt = grant.at;
    const after = projector.sentFileBinding(sessionId);
    if (
      !after ||
      after.transcriptPath !== before.transcriptPath ||
      after.agentSessionId !== before.agentSessionId ||
      after.generation !== before.generation
    ) {
      return null;
    }
    try {
      return { real: path.join(await fs.promises.realpath(parts.dir), parts.name), name: parts.name, sentAt };
    } catch {
      return null;
    }
  }

  /** One device-audit line for a served sent file: never the full path. */
  private auditSentFile(principal: WebPrincipal, sessionId: string, name: string, bytes: number): void {
    try {
      this.deps.auditSentFile?.({
        deviceId: principal.kind === 'device' ? principal.deviceId : '',
        sessionId,
        file: name,
        bytes,
      });
    } catch {
      // Best-effort, like every other audit line.
    }
  }

  private handleSessionResize(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
  ): void {
    const id = decodePathSegment(rawId);
    if (id === null) return this.json(res, 404, { error: 'session not found' });
    const managed = this.attachableSession(principal, id);
    if (!managed) return this.json(res, 404, { error: 'session not found' });

    this.readJsonBody(req, res, (body) => {
      const b = (body ?? {}) as { cols?: unknown; rows?: unknown };
      if (
        !isGeometryValue(b.cols, MIN_REQUESTED_COLS) ||
        !isGeometryValue(b.rows, MIN_REQUESTED_ROWS)
      ) {
        return this.json(res, 400, {
          error: 'bad-geometry',
          detail:
            `cols must be an integer in ${MIN_REQUESTED_COLS}..${MAX_REQUESTED_GEOMETRY}, ` +
            `rows in ${MIN_REQUESTED_ROWS}..${MAX_REQUESTED_GEOMETRY}`,
        });
      }

      // Re-read rather than trusting the lookup above: the body arrives over
      // however many TCP segments it takes, and a pane can die or be attached
      // by the desk in between.
      const current = this.attachableSession(principal, id);
      if (!current) return this.json(res, 404, { error: 'session not found' });
      if (current.meta.state === 'attached' && current.viewerVisible) {
        return this.json(res, 409, {
          error: 'desk-owns-size',
          cols: current.meta.cols,
          rows: current.meta.rows,
          owner: 'desk',
        });
      }
      // A session recovered from a reboot and not yet resized is MUTED, and
      // `resizeSession` treats its first resize as the signal to unmute and
      // start capturing. That is the desk's handshake, not ours: capture
      // started here would begin at the phone's geometry, and the pre-resize
      // output the mute exists to hold back would land in the ring buffer
      // interleaved with output painted for a different width — permanently,
      // because scrollback is not re-flowable. The route's claim that it only
      // changes two numbers is only true once that handshake has happened.
      // Opening the pane's stream (or typing into it) activates it at the saved
      // geometry, so this only answers a resize sent before either.
      if (current.deferred) {
        return this.json(res, 409, {
          error: 'resize-failed',
          detail: 'the pane is still recovering and has not been attached yet',
        });
      }

      // Frequency bound, per session. Without it a paired device can alternate
      // two geometries as fast as it can post: every accepted resize delivers a
      // SIGWINCH, makes a full-screen TUI reallocate and repaint, AND stamps
      // `bridge.noteResize()`. That last one is the one that bites — the
      // redraw guard it arms suppresses AgentDetector's emission dedup reset,
      // so a device that keeps the guard permanently armed can stop new
      // `awaiting_input` prompts from ever being detected. A rate limit here is
      // not only about CPU; it is what keeps approvals from going silent.
      const now = this.now();
      const last = this.lastResizeAt.get(id);
      if (last !== undefined && now - last < MIN_RESIZE_INTERVAL_MS) {
        return this.json(res, 429, {
          error: 'resize-too-often',
          cols: current.meta.cols,
          rows: current.meta.rows,
          retryAfterMs: MIN_RESIZE_INTERVAL_MS - (now - last),
        });
      }
      this.lastResizeAt.set(id, now);
      // The map is keyed by a session id that outlives nothing else here, so it
      // is swept against the live roster rather than left to grow with every
      // pane the daemon has ever had.
      if (this.lastResizeAt.size > RESIZE_TRACKING_CAP) this.sweepResizeTracking();

      try {
        this.deps.sessionManager.resizeSession(id, b.cols, b.rows);
      } catch (err) {
        // `dead` and `suspended` both throw here. Neither is a bug on the
        // caller's side — the pane list it decided from is a poll old. The
        // daemon's own wording goes to the LOG, never onto the wire: it names
        // session ids and can carry an errno or a path, and the caller's only
        // useful action ("not this pane, not now") does not depend on which.
        this.deps.log('warn', `[web] resize failed for ${id}: ${errMsg(err)}`);
        return this.json(res, 409, {
          error: 'resize-failed',
          detail: 'the pane is not in a state that can be resized',
        });
      }

      // The APPLIED geometry, read back from the daemon's own record: the
      // manager floors cols and rows, so what was asked for and what the PTY
      // now is are not always the same number, and a client that rendered to
      // its request would wrap at the wrong width.
      const after = this.deps.sessionManager.getSession(id);
      if (!after) {
        // The pane died between the resize and this read. Answering 200 with
        // the REQUESTED geometry would be the one thing the paragraph above
        // forbids — reporting a width no PTY ever had.
        return this.json(res, 409, {
          error: 'resize-failed',
          detail: 'the pane is not in a state that can be resized',
        });
      }
      return this.json(res, 200, {
        cols: after.meta.cols,
        rows: after.meta.rows,
        owner: 'caller',
      });
    });
  }

  // --- pane lifecycle (opt-in) ---------------------------------------------

  /**
   * `POST /api/sessions` — spawn a pane from the phone. Body: `{workspaceId?,
   * cwd?}`.
   *
   * ┌───────────────────────────────────────────────────────────────────────┐
   * │ GATED ON `--allow-input`. THIS IS NOT AN APPROVAL-STYLE CARVE-OUT.    │
   * └───────────────────────────────────────────────────────────────────────┘
   * `POST /api/approvals/:id` is allowed on a read-only server because the
   * caller supplies a `approve`/`deny` verb and the registry picks the bytes
   * for a request the DAEMON already raised — the caller cannot invent the
   * action. Creating a shell is the opposite: an interactive shell is the
   * definition of arbitrary execution, and a caller who can spawn one and then
   * type into it has everything `--allow-input` grants, obtained by a route
   * that claimed not to need it. Anything else here would make
   * `--allow-input` a label rather than a boundary.
   *
   * `DELETE` is gated for the adjacent reason: killing somebody's pane
   * destroys unsaved work, and "read-only" must not include "can end your
   * running build".
   *
   * Both credential forms may call it. A paired phone authenticates as itself
   * and is individually revocable; the operator token is not more trusted here,
   * only differently revocable, so gating on the credential FORM rather than on
   * the server's input policy would be a boundary that is not one.
   */
  private async agentOptionsForWorkspace(workspaceId: string, account?: ResolvedPaneAccount): Promise<AgentLaunchOptions[]> {
    if (!this.deps.agentLaunchOptions) throw new Error('Agent launch unavailable');
    if (!workspaceId) return this.deps.agentLaunchOptions();
    // Bridge failures surface as DesktopPhoneError / PaneAccountRefusalError
    // (see paneAccountFailure). A chosen account's vendor binding is skipped.
    const resolved = await resolveWorkspaceAccountKeys(workspaceId, this.availableDesktop(), account?.vendor);
    const env = {...process.env};
    delete env.CODEX_HOME;
    if (resolved.CODEX_HOME !== undefined) env.CODEX_HOME = resolved.CODEX_HOME;
    // A per-pane account replaces its own vendor's key only; the catalog is that account's.
    return this.deps.agentLaunchOptions(account ? applyPaneAccount(env, account) : env);
  }

  private handleSessionCreate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    principal: WebPrincipal,
    url: URL,
  ): void {
    if (!this.mayInput(principal)) {
      return this.refuseInput(
        res,
        principal,
        'creating a shell is arbitrary execution — it requires the same grant as typing',
      );
    }
    const lifecycle = this.deps.lifecycle;
    if (!lifecycle) return this.json(res, 503, { error: 'lifecycle unavailable' });

    this.readJsonBody(req, res, (body) => {
      void (async () => {
      // The entry check saw the credential as it was when the HEADERS arrived.
      // Re-check it now that the body is in, BEFORE anything is looked up for
      // this caller: a device revoked while its body trickled in must not learn
      // whether an account id exists.
      const stillAuthorized = async () => {
        const now = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
        return now.ok && this.mayInput(now.principal);
      };
      const fresh = await this.authenticate(req,url,false).catch(() => ({ok:false as const}));
      if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
      if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
      const caller = fresh.principal;
      const b = (body ?? {}) as { workspaceId?: unknown; cwd?: unknown; agentLaunch?: unknown; accountId?: unknown; handoffFrom?: unknown; workspaceName?: unknown };
      const workspaceId = typeof b.workspaceId === 'string' ? b.workspaceId.trim() : '';
      // Additive: a name for a workspace this pane STARTS. A workspace any pane
      // the daemon knows (live, suspended, dead or awaiting recovery) runs under
      // keeps its name; the field never renames one.
      const workspaceName = workspaceId && b.workspaceName !== undefined && !this.deps.sessionManager.listSessions()
        .some((s) => s.env?.[ENV_KEYS.WORKSPACE_ID] === workspaceId)
        ? newWorkspaceName(b.workspaceName)
        : undefined;
      const cwd = typeof b.cwd === 'string' ? b.cwd.trim() : '';
      // Contract v-next item 4. The account list needs transcript access, so
      // naming one does too; checked before the shape so a caller without the
      // grant learns nothing about accounts.
      if (b.accountId !== undefined && this.opts?.allowTranscript !== true) return this.refuseTranscript(res);
      const lineage = parsePaneAccountFields({ ...(b as Record<string, unknown>), workspaceId });
      if (!lineage.ok) return this.json(res, 400, { error: lineage.error, effect: 'none' });
      if (workspaceId) {
        const bad = this.rejectWorkspaceId(workspaceId, caller);
        if (bad) return this.json(res, 400, bad);
      }
      // `agentLaunch.mode` and `confirm` follow chat/launch's rules, checked
      // before any lookup (the account one included): a known mode valid for
      // the agent; a mode other than default needs the grants chat/launch needs
      // (input and transcript), the --allow-dangerous-launch ceiling, and the
      // exact `<agent>:<mode>` confirm. The rest of `agentLaunch` is checked below.
      let launchMode: TerminalLaunchMode = 'default';
      if (b.agentLaunch && typeof b.agentLaunch === 'object' && !Array.isArray(b.agentLaunch)) {
        const requestedMode = b.agentLaunch as { agent?: unknown; mode?: unknown; confirm?: unknown };
        const parsedMode = parseLaunchMode(requestedMode.agent, requestedMode.mode, requestedMode.confirm);
        if (!parsedMode.ok) return this.json(res,400,{error:'invalid-agent-launch',detail:parsedMode.detail,effect:'none'});
        launchMode = parsedMode.mode;
        if (launchMode !== 'default') {
          // A mode other than default is valid only for claude or codex (parseLaunchMode).
          const modeAgent = requestedMode.agent as TerminalLaunchAgent;
          if (this.opts?.allowTranscript !== true) {
            this.traceSessionLaunch(caller, modeAgent, launchMode, 'transcript-disabled');
            return this.refuseTranscript(res);
          }
          const refused = dangerousLaunchRefusal(modeAgent, launchMode, parsedMode.confirm, this.opts?.allowDangerousLaunch === true);
          if (refused) {
            this.traceSessionLaunch(caller, modeAgent, launchMode, refused.status === 403 ? 'dangerous-launch-disabled' : 'dangerous-mode-unconfirmed');
            return this.json(res, refused.status, refused.body);
          }
        }
      }
      let account: ResolvedPaneAccount | undefined;
      if (lineage.value.accountId) {
        const chosen = await resolvePaneAccount(this.availableDesktop(), workspaceId, lineage.value.accountId);
        // The lookup was a round trip: answer only a caller that still holds the grant.
        if (!await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
        if (!chosen.ok) return this.json(res, chosen.refusal.status, chosen.refusal.body);
        account = chosen.account;
      }
      let agentLaunch: AgentLaunchChoice | undefined;
      if (b.agentLaunch !== undefined) {
        if (!this.deps.agentLaunchOptions) return this.json(res,400,{error:'agent-launch-unavailable'});
        if (!b.agentLaunch || typeof b.agentLaunch !== 'object' || Array.isArray(b.agentLaunch)) return this.json(res,400,{error:'invalid-agent-launch'});
        // Any agent other than the account's vendor, not only the other known
        // one. The vendor is not echoed: the phone already knows which account it picked.
        if (account && (b.agentLaunch as { agent?: unknown }).agent !== account.vendor) {
          return this.json(res, 400, { error: 'account-vendor-mismatch', effect: 'none' });
        }
        let options: AgentLaunchOptions[];
        try { options = await this.agentOptionsForWorkspace(workspaceId, account); }
        catch (error) {
          const failure = paneAccountFailure(error);
          if (!await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
          return failure ? this.json(res, failure.status, failure.body) : this.json(res,503,{error:'agent-launch-unavailable'});
        }
        try {
          buildAgentLaunch(b.agentLaunch, options);
          const requested = b.agentLaunch as AgentLaunchChoice;
          agentLaunch = {agent:requested.agent,...(requested.model !== undefined ? {model:requested.model} : {}),...(requested.effort !== undefined ? {effort:requested.effort} : {})};
        } catch { return this.json(res,400,{error:'invalid-agent-launch'}); }
      }
      // The desktop agent-options round trip came after the check above.
      if (!await stillAuthorized()) return this.json(res,401,{error:'authorization-expired'});
      // A cwd the shell cannot enter does not fail the spawn: the child exits
      // at once and the caller got a 201 for a dead pane. Refuse it up front
      // (the phone offers "open in home" instead). After the re-check above,
      // so a caller that just lost its grant learns nothing about the disk.
      if (cwd && await cwdUnusable(cwd)) return this.json(res, 400, { error: 'cwd-not-found', effect: 'none' });
      const handoffFrom = lineage.value.handoffFrom ? await verifyHandoff(lineage.value.handoffFrom, {
        readable: (id) => {
          const source = this.attachableSession(caller, id);
          return !!source && source.meta.state !== 'dead' && source.meta.state !== 'suspended';
        },
        allowTranscript: this.opts?.allowTranscript === true,
        currentConversation: async (id) => {
          const chat = this.deps.chat?.() ?? null;
          return chat ? resolutionAgentSessionId(await chat.resolve(id)) : undefined;
        },
        now: () => this.now(),
      }) : undefined;
      const dangerousLaunch = agentLaunch && launchMode !== 'default'
        ? { mode: launchMode, owner: chatOwner(caller) } : undefined;
      // Set when the ceiling went off while the create prepared, so the refusal names it.
      let ceilingClosed = false;
      lifecycle
        // The same question again at the spawn itself: `create` has its own
        // awaits after this point, and this check is the last one before a PTY.
        .create({
          ...(workspaceId ? { workspaceId } : {}), ...(cwd ? { cwd } : {}), ...(agentLaunch ? {agentLaunch} : {}),
          ...(account ? { account } : {}), ...(handoffFrom ? { handoffFrom } : {}),
          ...(workspaceName ? { workspaceName } : {}),
          ...(dangerousLaunch ? { dangerousLaunch } : {}),
          // A dangerous mode also needs the ceiling still on at the spawn.
          authorized: !dangerousLaunch ? stillAuthorized : async () => {
            if (this.opts?.allowDangerousLaunch !== true || this.opts?.allowTranscript !== true) { ceilingClosed = true; return false; }
            return stillAuthorized();
          },
        })
        .then(({ id }) => {
          if (agentLaunch && dangerousLaunch) this.traceSessionLaunch(caller, agentLaunch.agent, dangerousLaunch.mode, 'submitted', id);
          // One serializer: the new pane is described by the SAME projection
          // `GET /api/sessions` uses, so a client can append the response to
          // its list without a second shape to keep in step. A create that
          // somehow left nothing live is reported rather than faked.
          const row = this.listSessions(caller).find((s) => s.id === id);
          if (!row) return this.json(res, 500, { error: 'created session is not live' });
          return this.json(res, 201, {
            ...row,
            ...(handoffFrom ? this.handoffRow(handoffFrom, caller) : {}),
            // Echoed so the phone can confirm the account was honoured.
            ...(lineage.value.accountId ? { accountId: lineage.value.accountId } : {}),
            // Echoed when the body named a mode, so the phone can confirm the mode it got.
            ...(agentLaunch && (b.agentLaunch as { mode?: unknown }).mode !== undefined ? { launchMode } : {}),
          });
        })
        .catch((err: unknown) => {
          // The grant went away while the create was preparing. Not the
          // operator's situation — the caller's — so it answers like the
          // pre-spawn re-check above, not like a refused create.
          if (err instanceof SessionAuthorizationExpiredError) {
            if (ceilingClosed && agentLaunch && dangerousLaunch) {
              this.traceSessionLaunch(caller, agentLaunch.agent, dangerousLaunch.mode, 'dangerous-launch-disabled');
              const refused = dangerousLaunchRefusal(agentLaunch.agent, dangerousLaunch.mode, undefined, false);
              if (refused) return this.json(res, refused.status, refused.body);
            }
            return this.json(res,401,{error:'authorization-expired'});
          }
          // N4 — the agent's own status says this account is signed out; nothing was created.
          if (err instanceof AgentSignedOutError) {
            return this.json(res, 409, { error: 'agent-signed-out', agent: err.agent, effect: 'none' });
          }
          // The desktop went away or failed mid-create, or an account check
          // refused at the spawn: typed, and nothing was created.
          const failure = paneAccountFailure(err);
          if (failure) return this.json(res, failure.status, failure.body);
          // The daemon refuses a create for reasons that are the operator's
          // situation, not a bug: the session cap, memory pressure, a shutdown
          // in flight. 409 says "not now" and carries the daemon's own wording,
          // which already tells the human what to do about it.
          this.deps.log('warn', `[web] session create failed: ${errMsg(err)}`);
          return this.json(res, 409, { error: 'create-failed', detail: errMsg(err) });
        });
      })().catch(() => this.json(res,503,{error:'agent-launch-unavailable'}));
    });
  }

  /** A lineage as this caller may see it on a row (see `handoffRowOf`). */
  private handoffRow(value: unknown, principal: WebPrincipal | undefined) {
    return handoffRowOf(value, this.opts?.allowTranscript === true,
      (id) => principal !== undefined && this.attachableSession(principal, id) !== undefined);
  }

  /**
   * Is this `workspaceId` one we are willing to stamp into a child's
   * environment? Returns the 400 body when it is not, `null` when it is.
   *
   * The id does not stay in the request. It is written into the new pane's
   * `WMUX_WORKSPACE_ID`, persisted into `sessions.json`, and read back by the
   * app as this pane's identity — so an unchecked string is workspace
   * impersonation (claim a workspace you were never granted and the pane is
   * filed under it) plus a persistence bug (a newline or a NUL in an env value
   * and a state file that renders as something else entirely).
   *
   * TWO CHECKS, and the second is the interesting one:
   *
   *   1. SHAPE. The same `^[A-Za-z0-9_-]{1,64}$` the daemon already enforces on
   *      a session id. Control characters, spaces and 4 KB of text are out.
   *
   *   2. EXISTENCE, evidenced by a live pane. The daemon has no workspace
   *      registry — the renderer owns that list and the daemon deliberately
   *      cannot ask it (see `sessionLifecycle` in daemon/index.ts). The only
   *      evidence available here is that some live session is ALREADY running
   *      under that id, which means the desktop minted it. So that is the rule.
   *
   * THE TRADE-OFF, stated plainly, because this replaced a deliberate decision
   * that went the other way: a genuine workspace whose every pane happens to be
   * closed cannot be named until one is open again, and the phone gets a 400
   * for an id that really exists. The previous behaviour — spawn anyway, on the
   * grounds that the daemon should not adjudicate a list it does not own — is
   * the friendlier of the two and the wrong one: "I cannot verify this" must
   * not resolve to "so I will accept it" for a value that becomes an identity.
   * The workspace-less spawn (omit the field) is always available and is what a
   * client should fall back to.
   *
   * THE ONE EXCEPTION (#1001): `principal.kind === 'operator'` skips EXISTENCE
   * only — shape is still enforced for everyone. This is an identity operation,
   * not an execution one: minting a workspace id decides how a pane is filed
   * and scoped, not what it can run, so it sits outside the "credential form
   * must not gate capability" argument `handleSessionCreate` makes just above —
   * that argument is about `mayInput`, which a device already has. The operator
   * is the thing that owns the workspace registry (the renderer mints and files
   * these ids today), so it is the thing allowed to extend it; a paired device
   * still cannot claim an id nothing is running under — unless it holds
   * DEVICE_GRANT_CREATE_WORKSPACE, which the operator gives a computer it
   * pairs with `wmux web pair --kind desktop` so that computer can open new
   * workspaces on a headless host. `caller` is the post-body re-authentication,
   * so a revoked device has lost the grant by the time this runs. Stated limitation so
   * this is not mistaken for a hard boundary: it is an audit-and-revocability
   * one — a shell on the daemon's own host can already read the operator
   * token, and a phone-only headless bootstrap still needs that operator
   * credential once, elsewhere, to get here at all.
   */
  private rejectWorkspaceId(
    workspaceId: string,
    principal: WebPrincipal,
  ): { error: string; detail: string } | null {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspaceId)) {
      return {
        error: 'invalid-workspace-id',
        detail: 'workspaceId must match ^[A-Za-z0-9_-]{1,64}$',
      };
    }
    if (principal.kind === 'operator') return null;
    if (principal.canCreateWorkspace === true) return null;
    const known = this.deps.sessionManager
      .listLiveSessions()
      .some((s) => s.env?.[ENV_KEYS.WORKSPACE_ID] === workspaceId);
    if (!known) {
      return {
        error: 'unknown-workspace-id',
        detail:
          'no live pane is running in that workspace — the daemon can only verify a ' +
          'workspace id it can see on a running session. Omit workspaceId to spawn ' +
          'outside a workspace.',
      };
    }
    return null;
  }

  /** `DELETE /api/sessions/:id` — close a pane. See handleSessionCreate for the gate. */
  private handleSessionDelete(res: http.ServerResponse, rawId: string, principal: WebPrincipal): void {
    if (!this.mayInput(principal)) {
      return this.refuseInput(
        res,
        principal,
        'closing a pane destroys running work — it requires the same grant as typing',
      );
    }
    const lifecycle = this.deps.lifecycle;
    if (!lifecycle) return this.json(res, 503, { error: 'lifecycle unavailable' });

    const id = decodePathSegment(rawId);
    if (id === null) return this.json(res, 404, { error: 'session not found' });
    if (!this.attachableSession(principal, id)) {
      return this.json(res, 404, { error: 'session not found' });
    }
    lifecycle
      .destroy(id)
      .then(() => {
        // Drop any phone turn-view watcher + pending nudge for this pane so a
        // closed session does not linger for the daemon's life (3-MODEL review).
        this.transcriptWatchers.delete(id);
        const timer = this.transcriptNudgeTimers.get(id);
        if (timer) {
          clearTimeout(timer);
          this.transcriptNudgeTimers.delete(id);
        }
        const liveness = this.livenessTimers.get(id);
        if (liveness) {
          clearTimeout(liveness);
          this.livenessTimers.delete(id);
        }
        this.pendingLiveness.delete(id);
        // ...and the `/api/sessions` snapshot state for the same pane, so a
        // closed pane's liveness and preview are gone by the time the next
        // list is served rather than on the poll after it. A pane that dies on
        // its own (no DELETE) is swept by `evictClosedSessionState`.
        this.latestLiveness.delete(id);
        this.lastAssistantCache.delete(id);
        this.lastAssistantReads.delete(id);
        res.writeHead(204, this.securityHeaders());
        res.end();
      })
      .catch((err: unknown) => {
        this.deps.log('warn', `[web] session delete failed: ${errMsg(err)}`);
        return this.json(res, 500, { error: 'destroy-failed', detail: errMsg(err) });
      });
  }

  // --- SSE output stream --------------------------------------------------

  private handleStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
  ): void {
    const sessionId = url.searchParams.get('session') ?? '';
    const managed = this.attachableSession(principal, sessionId);
    if (!managed) {
      return this.json(res, 404, { error: 'session not found' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...this.securityHeaders(),
    });
    // Headers out at once, like /api/events: a 200 is the client's "stream is
    // live" signal, and it must not wait on the snapshot work below.
    res.flushHeaders();

    // A ring that fits the snapshot window is the whole history, and replaying
    // it paints the true screen. A longer one opens with the screen rendered
    // from the whole ring instead (#2125), which takes a parse: the stream
    // attaches once it lands, from the ring offset it was rendered at.
    // A viewer that inflates raw deflate asks for it (paneStreamSender.ts).
    const compress = url.searchParams.get('z') === '1';
    if (managed.ringBuffer.totalBytesWritten <= DEFAULT_SNAPSHOT_WINDOW_BYTES) {
      this.openStream(res, sessionId, managed, principal, null, compress);
      return;
    }
    const bridge = managed.bridge;
    // The exit listener attaches with the rest only after the parse; an exit
    // during it is remembered and sent after the first frame.
    let exited = false;
    const noteExit = (): void => {
      exited = true;
    };
    bridge.setMaxListeners(0);
    bridge.once('exit', noteExit);
    const pending: SseClient = { res, sessionId, detach: () => bridge.removeListener('exit', noteExit), principal };
    this.pendingStreams.add(pending);
    const gone = (): boolean => res.destroyed || res.writableEnded;
    void this.renderPaneScreen(managed, gone).then((screen) => {
      pending.detach();
      // Revoked or closed while the parse ran.
      if (!this.pendingStreams.delete(pending) || gone()) return;
      if (!screen.ok && screen.reason !== 'gone') {
        this.deps.log('info', `[web] stream ${sessionId} opens from the raw window: screen render failed (${screen.reason})`);
      }
      if (this.openStream(res, sessionId, managed, principal, screen.ok ? screen : null, compress) && exited) {
        try {
          writeSse(res, 'exit', '1');
        } catch {
          /* client stream broken — the 'close' handler cleans up */
        }
      }
    });
  }

  /**
   * Paint the stream's first frame — `screen` when it still holds, else the
   * raw window — and attach the live tee. Synchronous from the ring read to the
   * listener attach, so no PTY chunk falls between the frame and the tee.
   * False when the frame could not be built and the stream was ended.
   */
  private openStream(
    res: http.ServerResponse,
    sessionId: string,
    managed: ManagedSession,
    principal: WebPrincipal,
    screen: Extract<StreamScreen, { ok: true }> | null,
    compress: boolean,
  ): boolean {
    // The headers are already out, so there is no status code left to send on
    // failure — but `readAll()` + `Buffer.concat` on a ring of up to 64 MB can
    // throw (allocation), and an exception escaping a request handler reaches
    // `uncaughtException` and takes the whole daemon with it. One client's
    // initial paint is not worth the fleet.
    try {
      this.writeSnapshotFrame(res, managed, screen, compress);
    } catch (err) {
      this.deps.log('warn', `[web] initial snapshot failed for ${sessionId}: ${errMsg(err)}`);
      try {
        res.end();
      } catch {
        /* socket already gone — the end state we wanted either way */
      }
      return false;
    }

    // Live tee off the bridge. This is a SECOND, independent listener — it does
    // not disturb the GUI's SessionPipe. maxListeners is relaxed because each
    // web viewer adds one and we always remove on disconnect.
    const bridge = managed.bridge;
    bridge.setMaxListeners(0);
    // A viewer that cannot keep up is not fed a backlog it may never drain.
    // Past PANE_STREAM_RESYNC_BYTES queued, live frames stop (the bytes stay in
    // the ring), and the next drain repaints the viewer with a fresh meta +
    // snapshot pair, which every stream client takes as a start-over. An exit
    // seen meanwhile goes out after that frame.
    const sender = new PaneStreamSender(res, (event, data) => writeSse(res, event, data), compress, (err) => {
      this.deps.log('warn', `[web] stream ${sessionId} ended: a frame could not be made: ${errMsg(err)}`);
      res.destroy(); // the viewer opens it again
    });
    let behind = false;
    let exitPending = false;
    let detached = false;
    // The repaint frame itself counts against the bound only until it drains:
    // a frame larger than the bound must not put the stream straight back behind.
    let repaintQueued = 0;
    let lastRender = -Infinity;
    const gone = (): boolean => detached || res.destroyed || res.writableEnded;
    const repaintScreen = async (): Promise<Extract<StreamScreen, { ok: true }> | null> => {
      if (managed.ringBuffer.totalBytesWritten <= DEFAULT_SNAPSHOT_WINDOW_BYTES) return null;
      // A render holds the daemon's one snapshot slot, which the desktop's
      // attaches wait on too. A stream that keeps falling behind repaints from
      // the raw window in between.
      if (this.now() - lastRender < PANE_STREAM_RENDER_INTERVAL_MS) return null;
      lastRender = this.now();
      const screen = await this.renderPaneScreen(managed, gone);
      if (!screen.ok && screen.reason !== 'gone') {
        this.deps.log('info', `[web] stream ${sessionId} repaints from the raw window: screen render failed (${screen.reason})`);
      }
      return screen.ok ? screen : null;
    };
    const resync = (): void => {
      void repaintScreen().then((screen) => {
        if (gone()) return;
        try {
          this.writeSnapshotFrame(res, managed, screen, compress);
          if (exitPending) writeSse(res, 'exit', '1');
        } catch (err) {
          this.deps.log('warn', `[web] stream ${sessionId} resync failed: ${errMsg(err)}`);
          res.destroy();
          return;
        }
        behind = false;
        repaintQueued = res.writableLength;
        if (repaintQueued > 0) {
          res.once('drain', () => {
            repaintQueued = 0;
          });
        }
        this.deps.log('info', `[web] stream ${sessionId} caught up: repainted from the ring`);
      });
    };
    const onData = (data: Buffer): void => {
      if (behind) return;
      sender.push(data);
      if (sender.queuedBytes > PANE_STREAM_RESYNC_BYTES + repaintQueued && !gone()) {
        behind = true;
        this.deps.log('info', `[web] stream ${sessionId} fell behind (${sender.queuedBytes} bytes queued): live output paused until it drains`);
        // The repaint is cut from the ring, which holds what was gathered.
        sender.drop();
        res.once('drain', resync);
      }
    };
    const onExit = (): void => {
      if (behind) {
        exitPending = true;
        return;
      }
      sender.flush();
      try {
        writeSse(res, 'exit', '1');
      } catch {
        /* ignore */
      }
    };
    // An applied resize invalidates the client's grid: every absolute-positioned
    // frame that follows was computed for the new size. The answer is the new
    // GEOMETRY and nothing else.
    //
    // Not a fresh snapshot: re-sending the window would be ~341 KB of base64
    // per viewer per resize plus a full ring copy each, and every client does
    // `reset()` before replaying it — so a viewer scrolled up reading would be
    // wiped and yanked to the bottom every time someone dragged a divider on
    // the machine that owns the pane. A TUI repaints itself on SIGWINCH and a
    // shell at a prompt behaves exactly as a local terminal does, so the bytes
    // that follow are enough on their own.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = (): void => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        const current = this.deps.sessionManager.getSession(sessionId);
        if (!current) return;
        sender.flush();
        try {
          writeSse(res, 'meta', JSON.stringify(this.streamMeta(current, { resize: true })));
        } catch {
          /* client stream broken — the 'close' handler cleans up */
        }
      }, RESIZE_META_DEBOUNCE_MS);
    };

    bridge.on('data', onData);
    bridge.on('exit', onExit);
    bridge.on('resize', onResize);

    // A pane recovered after a daemon restart holds its output until a viewer
    // attaches. The desk's first resize used to be the only trigger, so a pane
    // no desktop mounts stayed silent forever. Activating here keeps the saved
    // geometry; the held output (after the snapshot above) arrives through
    // `onData`.
    if (managed.deferred) this.deps.sessionManager.activateDeferred(sessionId);

    const stopHeartbeat = startSseHeartbeat(res);

    const detach = (): void => {
      detached = true;
      sender.drop();
      res.removeListener('drain', resync);
      stopHeartbeat();
      if (resizeTimer) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
      bridge.removeListener('data', onData);
      bridge.removeListener('exit', onExit);
      bridge.removeListener('resize', onResize);
    };
    const client: SseClient = { res, sessionId, detach, principal };
    this.clients.add(client);
    if (principal.kind === 'device') this.presence.update();

    onSseClose(res, () => {
      detach();
      this.clients.delete(client);
      if (principal.kind === 'device') this.presence.update();
    });
    return true;
  }

  /** The pane's screen rendered from its whole ring (#2125): a stream's first frame, and its repaints. */
  private renderPaneScreen(managed: ManagedSession, gone: () => boolean): Promise<StreamScreen> {
    return renderStreamScreen(
      {
        ringBuffer: managed.ringBuffer,
        outputModes: managed.bridge.outputModes ?? null,
        cols: managed.meta.cols,
        rows: managed.meta.rows,
        windowsPty: managed.windowsPty,
      },
      gone,
    );
  }

  /**
   * The `meta` event body. `resize: true` marks the geometry-only form a client
   * gets mid-stream: there is no snapshot behind it, so a client that pairs the
   * two must dispatch this one on its own rather than hold it for a partner
   * that will never arrive.
   */
  private streamMeta(
    managed: ManagedSession,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    // The session's ConPTY mode rides every meta, so the viewer resizes under
    // the same rule as the daemon's snapshot of this pane.
    return {
      cols: managed.meta.cols,
      rows: managed.meta.rows,
      ...(managed.windowsPty ? { windowsPty: managed.windowsPty } : {}),
      ...extra,
    };
  }

  /**
   * The `meta` + `snapshot` pair that paints a stream on attach. Always both
   * events, in that order — every client resets its terminal on the pair.
   *
   * The snapshot payload is the capped window PREFIXED by a synthetic
   * mode preamble (see util/outputModeTracker.ts). The prefix rides the
   * existing `snapshot` event rather than a new event name, so a cached
   * frontend that predates it replays it as ordinary bytes — which is exactly
   * what it is. `omittedBytes` still counts only the ring bytes dropped from
   * the front; the preamble was never in the ring.
   *
   * With `screen` (#2125) the payload is instead the screen rendered from the
   * whole ring, followed by the ring bytes written since that render read it,
   * so the live tee attached right after continues it without a gap or a
   * repeat. Nothing of the screen is then missing: `truncated` is false.
   */
  private writeSnapshotFrame(
    res: http.ServerResponse,
    managed: ManagedSession,
    screen: Extract<StreamScreen, { ok: true }> | null,
    compress: boolean,
  ): void {
    const raw = managed.ringBuffer.readAll();
    // The bytes since the render are the ring's newest, located by its
    // lifetime counter. The screen is dropped for the raw window when more
    // arrived than the ring still holds, or when the pane was resized since
    // (the screen describes a grid the pane no longer has), or when it is more
    // than a client has to take in one frame.
    const since = screen ? managed.ringBuffer.totalBytesWritten - screen.writtenAt : 0;
    const rendered =
      screen && since >= 0 && since <= raw.length
        && screen.cols === managed.meta.cols && screen.rows === managed.meta.rows
        && screen.payload.length + since <= STREAM_SNAPSHOT_MAX_BYTES
        ? Buffer.concat([screen.payload, raw.subarray(raw.length - since)])
        : null;
    // Capped to a window — the ring is 8 MB by default and up to 64 MB, and
    // base64 inflates it by a third, which a phone reconnecting at every tunnel
    // would pull each time. The truncation rides `meta` rather than a new event
    // name, so a cached frontend that predates it is unaffected.
    const snapshot = capSnapshot(raw);
    // The shared staleReplayResetLevel gate's inputs (src/shared/terminal),
    // read at the same instant as the ring so they describe THIS snapshot, and
    // from the same sources `pty.list` gives the desktop:
    //  - commandRunning: OSC 133. `false` = the shell sits at its prompt, so
    //    mouse/focus reporting the snapshot re-arms is a dead TUI's leftover.
    //    Absent when the shell emits no prompt markers.
    //  - resumeAgent: recovered this daemon boot, agent not re-detected — the
    //    arming process is known dead (its prompt log is empty after the
    //    restart, so commandRunning alone would say nothing). Grounds for the
    //    mouse/focus reset only: the recovered shell is alive and owns ?2004.
    const resume = this.deps.resumeState?.(managed.meta.id);
    const meta = this.streamMeta(managed, {
      truncated: rendered ? false : snapshot.truncated,
      omittedBytes: rendered ? 0 : snapshot.omittedBytes,
      // The server's image switch, on the frame the client paints from: a
      // reconnect after `wmux web --[no-]inline-images` must load or drop the
      // image addon BEFORE it replays this snapshot, which an /api/config
      // round trip started on open cannot guarantee (#1641).
      inlineImages: this.opts?.inlineImages !== false,
      ...(typeof resume?.commandRunning === 'boolean' ? { commandRunning: resume.commandRunning } : {}),
      ...(resume?.resumeAgent ? { resumeAgent: resume.resumeAgent } : {}),
    });
    // Absolute stream offset of the window's FIRST byte. The tracker needs it
    // to decide whether the alt-screen entry is something the window already
    // carries — re-asserting one that is still in there paints the scrollback
    // ahead of it into the alternate buffer and loses it (see
    // util/outputModeTracker.ts). Derived from the ring's own monotonic
    // counter, which is stable across wraps and counts a recovered session's
    // pre-filled scrollback, so both sides speak the same coordinates.
    let payload: Buffer;
    if (rendered) {
      payload = rendered;
    } else {
      const windowStart = managed.ringBuffer.totalBytesWritten - snapshot.bytes.length;
      const preamble = managed.bridge.outputModes?.preamble(windowStart) ?? '';
      payload = preamble
        ? Buffer.concat([Buffer.from(preamble, 'utf8'), snapshot.bytes])
        : snapshot.bytes;
    }
    writeSse(res, 'meta', JSON.stringify(meta));
    const frame = encodeStreamFrame('snapshot', payload, compress);
    writeSse(res, frame.event, frame.data);
  }

  // --- input (opt-in) -----------------------------------------------------

  /**
   * Whether raw input must be refused because the pane shows the agent's own
   * permission dialog (a pending `terminal_prompt` record the approvals route
   * can answer, answered or not).
   *
   * A digit and Enter typed here would answer that dialog while skipping every
   * fence `POST /api/approvals/:id` applies (capability, fingerprint, the
   * reflex delay, one write per record, the re-read before the write), and
   * would let a phone that cannot show the dialog approve it. So the dialog is
   * answered through the approvals route or at the desk, never through raw
   * input. The one carve-out is the cancel direction: a lone Esc or a lone
   * Ctrl-C only abandons what the pane is doing, the same two keys the MCP
   * approval block exempts.
   *
   * Scoped to web principals by construction: the desktop types through the
   * pipe, never through this server.
   */
  private terminalPromptBlocksInput(sessionId: string, body: string): boolean {
    if (body === '\x1b' || body === '\x03') return false;
    // The Moa pane's own permission dialog has no approval record, so typed
    // keys could answer it; only cancelling it (ESC / ^C above) gets through.
    if (this.moaDialogUp(sessionId)) return true;
    const approvals = this.deps.approvals;
    if (!approvals) return false;
    // A native decision is not a dialog typed keys can answer behind the
    // fences: the agent's server judges its own input, as it does today.
    // Only a record the fences can answer (bound: it carries a
    // `promptFingerprint`, also while a pressed answer is waiting) takes the
    // keys away. An informational record cannot be answered from any phone,
    // so refusing keys there left the dialog answerable at the computer only.
    // An ExitPlanMode dialog always does: its first row, where the cursor
    // starts, switches the session's permission mode (auto mode, bypass), and
    // a plan record is left unanswerable on purpose (a bypass row, stepwise
    // off), so a lone Enter must not answer it either.
    return approvals.list().pending.some(
      (r) => r.kind === 'terminal_prompt' && r.sessionId === sessionId && !isNativeDecision(r)
        && (!!r.promptFingerprint || r.toolName === 'ExitPlanMode'),
    );
  }

  private handleInput(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
  ): void {
    if (!this.mayInput(principal)) {
      return this.refuseInput(res, principal, 'typing runs commands on this machine');
    }
    const sessionId = url.searchParams.get('session') ?? '';
    // Same class gate as the stream (#1388): a device must not be able to
    // type into the orchestrator's pane either — except the Moa pane, while
    // main vouches for it (see moaSession).
    const managed = this.inputSession(principal, sessionId);
    if (!managed) {
      return this.json(res, 404, { error: 'session not found' });
    }
    const incarnation = managed.meta.incarnationId;
    // A launch line the browser client types (its auto-resume, a Resume pill):
    // `launch=human` for one a person clicked for, any other value automated.
    const launch = url.searchParams.get('launch');
    const requestID = req.headers['x-wmux-input-request-id'];
    const afterInput = req.headers['x-wmux-input-after'];
    if (afterInput !== undefined && (typeof afterInput !== 'string' || afterInput.length > 160 || requestID === undefined)) {
      return this.json(res,400,{error:'invalid-input-precondition'});
    }
    if (requestID !== undefined && (typeof requestID !== 'string' || requestID.length > 64)) {
      return this.json(res,400,{error:'invalid-input-request-id'});
    }
    if (requestID !== undefined && (!incarnation || req.headers['x-wmux-pane-incarnation'] !== incarnation)) {
      return this.json(res,409,{error:'pane-incarnation-changed'});
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_INPUT_BYTES) {
        aborted = true;
        this.json(res, 413, { error: 'payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (aborted) return;
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        const fresh = await this.authenticate(req, url, false);
        if (!fresh.ok) return this.json(res,401,{error:'authorization-expired'});
        if (!this.mayInput(fresh.principal)) return this.refuseInput(res,fresh.principal,'Input permission changed');
        if (this.inputSession(fresh.principal,sessionId) !== managed || managed.meta.incarnationId !== incarnation) {
          return this.json(res,409,{error:'pane-incarnation-changed'});
        }
        // As main's launch lines: a folder-trust prompt stops every one, a
        // screen that cannot rule one out all but a person's.
        if (launch !== null) {
          // A fenced pane's agent starts only through main (paneFence.ts).
          if (paneLineAgents(body).length > 0 && this.deps.paneFenceOn?.(sessionId) === true) {
            return this.json(res,409,{error:'worker-fence',detail:PANE_FENCE_WEB_REFUSAL,effect:'none'});
          }
          const human = launch === 'human';
          const refused = await folderTrustRefusal(this.deps.sessionManager, sessionId, human ? 'web launch line' : 'web automated launch line', {
            refuseUnknown: !human, log: (message) => this.deps.log('warn', message),
            ...(human ? {} : { budgetMs: FOLDER_TRUST_DELIVERY_BUDGET_MS }),
          });
          if (refused) return this.json(res,409,{error:'folder-trust',verdict:refused,effect:'none'});
          if (this.inputSession(fresh.principal,sessionId) !== managed || managed.meta.incarnationId !== incarnation) {
            return this.json(res,409,{error:'pane-incarnation-changed'});
          }
        }
        // Decided with the check above, before the write, so the audit line
        // cannot be lost to a withdrawal between the write and the log.
        const viaMoa = this.attachableSession(fresh.principal,sessionId) !== managed;
        // Decided in the same synchronous run as the write, never earlier: the
        // dialog can appear while the body is on the wire.
        const promptActive = () => this.terminalPromptBlocksInput(sessionId, body);
        const refusePrompt = () => this.json(res,409,{error:'terminal-prompt-active',effect:'none'});
        const write = () => {
          // Same activation as opening the stream: the reply to this input
          // must not be held behind a recovery mute nobody will lift.
          if (managed.deferred) this.deps.sessionManager.activateDeferred(sessionId);
          managed.ptyProcess.write(body);
          if (viaMoa) this.auditMoaSend(fresh.principal, sessionId, 'input');
        // A phone can paste drafts containing newlines; bridge.noteInput keeps
        // bracketed-paste bodies inert and only re-arms on a submitted CR/LF.
          managed.bridge.noteInput?.(body);
          const revision = managed.bridge.getInputRevision?.();
          return typeof revision === 'number' ? `${this.inputEpoch}:${revision}` : undefined;
        };
        if (typeof requestID === 'string') {
          if (!this.deps.inputReceipts) return this.json(res,503,{error:'input-receipts-unavailable'});
          const owner = fresh.principal.kind === 'device' ? `device:${fresh.principal.deviceId}` : 'operator';
          let receipt;
          // In the precondition, not in `write`: a refusal there journals
          // nothing, so a retry with the same id is checked again rather than
          // replayed as uncertain or written later without the check.
          let promptRefused = false;
          try {
            receipt = this.deps.inputReceipts().execute(owner,requestID,JSON.stringify([sessionId,incarnation,afterInput ?? null]),body,write,
              () => {
                if (promptActive()) { promptRefused = true; return false; }
                return afterInput === undefined || afterInput === `${this.inputEpoch}:${managed.bridge.getInputRevision?.()}`;
              });
          } catch { return promptRefused ? refusePrompt() : this.json(res,409,{error:'input-request-rejected'}); }
          return this.json(res,receipt.status === 'written' ? 200 : 409,receipt);
        }
        if (promptActive()) return refusePrompt();
        write();
      } catch (err) {
        return this.json(res, 500, { error: `write failed: ${errMsg(err)}` });
      }
      res.writeHead(204);
      res.end();
    });
    req.on('error', () => {
      aborted = true;
    });
  }

  // --- photo upload (opt-in) ----------------------------------------------

  /**
   * `POST /api/upload` — raw JPEG/PNG bytes in, an absolute path out.
   *
   * A phone can take a photo and a desktop cannot, but `POST /api/input` writes
   * to a PTY and an image cannot ride that. So the bytes land on disk here and
   * the CLIENT puts the returned path in a composer draft — this route never
   * types anything at anyone. Sending it stays the operator's deliberate act
   * through the existing input route.
   *
   * Modelled on handleInput down to the accumulate-and-cap shape. The three
   * things it does differently are all refusals: an upload takes two grants
   * (`--allow-upload` and the caller's input grant), the format is decided by the BYTES rather than by a Content-Type the client
   * chose, and the filename is ours — a client-supplied name is a traversal
   * primitive and buys nothing, since nobody reads these by name.
   *
   * No multipart. The daemon has no parser and is not getting one for a body
   * that is a single blob.
   */
  private handleUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    fileExtension?: string,
  ): void {
    if (this.opts?.allowUpload !== true) {
      return this.json(res, 403, {
        error: 'uploads-disabled: server started without --allow-upload',
      });
    }
    // An upload also takes the caller's input grant, like every other write
    // route. Refused before a slot is taken or a byte is read.
    if (!this.mayInput(principal)) {
      return this.refuseInput(res, principal, 'Uploading requires input permission');
    }
    const dir = this.deps.uploadsDir;
    if (!dir) {
      return this.json(res, 503, { error: 'uploads-unavailable' });
    }
    const limits = this.deps.uploadLimits ?? {};
    const maxConcurrent = limits.maxConcurrent ?? MAX_CONCURRENT_UPLOADS;
    // Checked BEFORE a byte is read: the whole point is not to hold this body
    // in memory, so refusing after buffering it would cost exactly what the
    // bound exists to avoid.
    if (this.inFlightUploads >= maxConcurrent) {
      return this.json(res, 429, { error: 'too-many-uploads: try again in a moment' });
    }
    this.inFlightUploads += 1;
    // Every exit from here on has to give the slot back exactly once —
    // success, refusal, socket dropped mid-body. `close` always fires, so it is
    // the backstop; the explicit calls just return the slot sooner.
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.inFlightUploads -= 1;
    };
    req.on('close', release);

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) {
        aborted = true;
        this.json(res, 413, { error: 'payload too large' });
        req.destroy();
        release();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      void (async () => {
        // The grant is read again once the body is in, as the other write
        // routes do: it may have been withdrawn while the bytes were arriving.
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || !sameCaller(principal, fresh.principal)) {
          release();
          return this.json(res, 401, { error: 'authorization-expired' });
        }
        if (!this.mayInput(fresh.principal)) {
          release();
          return this.refuseInput(res, fresh.principal, 'Input permission changed');
        }
        const body = Buffer.concat(chunks);
        const ext = fileExtension ?? sniffImageExt(body);
        if (!ext) {
          release();
          return this.json(res, 415, {
            error: 'unsupported-format: only JPEG and PNG are accepted',
          });
        }
        const now = this.now();
        // Before the write, not on a timer: a sweeper firing while the operator
        // is reading a path would be a race we invented for ourselves, and an
        // upload is the only moment this directory is known to be in use.
        pruneUploads(dir, now);
        // Measured AFTER the sweep, so a directory full of expired photos does
        // not refuse an upload the sweep was about to make room for.
        const held = measureUploads(dir);
        if (
          held.files + 1 > (limits.maxFiles ?? MAX_UPLOAD_FILES) ||
          held.bytes + body.length > (limits.maxDirBytes ?? MAX_UPLOAD_DIR_BYTES)
        ) {
          release();
          // 507, not 403: the permission is there and the request is well formed,
          // the server simply has no room. "try again later" is honest — the TTL
          // will free space on its own.
          return this.json(res, 507, { error: 'uploads-full: quota exceeded, try again later' });
        }
        const name = `${fileExtension ? 'file' : 'photo'}-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${crypto
          .randomBytes(4)
          .toString('hex')}.${ext}`;
        const full = path.join(dir, name);
        try {
          fs.mkdirSync(dir, { recursive: true });
          // `wx` refuses to overwrite. With 32 bits of randomness in the name a
          // collision means something is wrong, and answering 500 is better than
          // silently replacing a photo somebody is about to send.
          fs.writeFileSync(full, body, { mode: 0o600, flag: 'wx' });
        } catch (err) {
          release();
          return this.json(res, 500, { error: `write failed: ${errMsg(err)}` });
        }
        release();
        return this.json(res, 201, { path: full, expiresAt: now + UPLOAD_TTL_MS });
      })();
    });
    req.on('error', () => {
      aborted = true;
      release();
    });
  }

  // --- approvals (M2) -----------------------------------------------------

  /**
   * `POST /api/push-registration` — where to reach this device, and the key to
   * seal for it.
   *
   * DEVICE ONLY. The operator token names no device, so there is nothing to
   * register it against; answering 403 is more useful than inventing one.
   *
   * Neither field is a secret — an APNs routing handle and the public half of a
   * pair whose private half never leaves the phone's Keychain — which is what
   * lets this be stored in the roster without turning it into a file worth
   * stealing. See DevicePushRegistration.
   */
  private handlePushRegistration(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    principal: WebPrincipal,
  ): void {
    if (principal.kind !== 'device') {
      return this.json(res, 403, {
        error: 'push-is-for-devices',
        detail: 'register with the credential of the device that will receive the notifications',
      });
    }
    const devices = this.deps.devices;
    if (!devices?.registerPush) {
      return this.json(res, 503, { error: 'push-unavailable' });
    }
    this.readJsonBody(req, res, (body) => {
      const b = (body ?? {}) as {
        apnsToken?: unknown;
        publicKey?: unknown;
        apnsEnvironment?: unknown;
        capabilities?: unknown;
      };
      const apnsToken = typeof b.apnsToken === 'string' ? b.apnsToken : '';
      const publicKey = typeof b.publicKey === 'string' ? b.publicKey : '';
      // PRESENCE, not type. The store owns the allowlist so there is one place
      // that decides what a stage may be — but only a field that is genuinely
      // ABSENT may reach it as absent. Coercing a present-but-wrong value
      // (`null`, a number, an object) to `undefined` here would answer 200 and,
      // because a registration replaces the record wholesale, delete a stage
      // the daemon already knew — routing that device's push to the host that
      // rejects it, in response to a request the contract promises to refuse.
      // Handed over RAW, never coerced. `String(['production'])` is
      // `'production'` — a one-element array would sail through a stringifying
      // guard and be stored as a stage the client never sent. The store
      // strict-compares against the two literals, so anything else (an array, a
      // number, `null`, an object) fails there and comes back 400.
      const hasStage = statesField(body, 'apnsEnvironment');
      let result: { ok: boolean; reason?: string };
      try {
        result = devices.registerPush!(principal.deviceId, {
          apnsToken,
          publicKey,
          ...(hasStage ? { apnsEnvironment: b.apnsEnvironment } : {}),
          capabilities: b.capabilities,
        });
      } catch (err) {
        this.deps.log('warn', `[web] push registration threw: ${errMsg(err)}`);
        return this.json(res, 500, { error: 'push-registration-failed' });
      }
      if (result.ok) return this.json(res, 200, { ok: true });
      // `bad-token` / `bad-key` are the caller's fault; the rest are ours or the
      // operator's, and a device that was revoked mid-flight should hear that
      // rather than a generic 400.
      const status =
        result.reason === 'bad-token' ||
        result.reason === 'bad-key' ||
        result.reason === 'bad-apns-environment'
          ? 400
          : 409;
      return this.json(res, status, { error: result.reason ?? 'push-registration-failed' });
    });
  }

  /**
   * `POST /api/live-activity-registration` — where to reach this device's Live
   * Activity, so the lock screen keeps following the daemon after iOS has
   * stopped running the app.
   *
   * DEVICE ONLY, same as push registration: the operator token names no device.
   *
   * MERGES rather than replaces, which is the one thing a client has to know.
   * iOS issues a push-to-start token at launch and an activity token only once
   * an activity exists, so the two arrive in separate calls; a replace would
   * mean each one erased the other. An omitted field is left alone. An explicit
   * `null` removes that token — which is how the app says "the activity is
   * over" rather than leaving the daemon pushing at a handle Apple will
   * eventually 410.
   *
   * `apnsEnvironment` is registered HERE and not borrowed from the push
   * registration: Live Activities are a separate permission, so a phone that
   * refused notifications has no push registration to borrow from.
   */
  private handleLiveActivityRegistration(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    principal: WebPrincipal,
  ): void {
    if (principal.kind !== 'device') {
      return this.json(res, 403, {
        error: 'push-is-for-devices',
        detail: 'register with the credential of the device whose activity this is',
      });
    }
    const devices = this.deps.devices;
    if (!devices?.registerLiveActivity) {
      return this.json(res, 503, { error: 'push-unavailable' });
    }
    this.readJsonBody(req, res, (body) => {
      const b = (body ?? {}) as {
        hostID?: unknown;
        pushToStartToken?: unknown;
        activityToken?: unknown;
        apnsEnvironment?: unknown;
      };
      // PRESENCE, not type — the same rule the push route follows and for a
      // sharper reason here: `undefined` and `null` mean OPPOSITE things on this
      // route ("leave it" vs "remove it"), so a field that is merely absent must
      // never reach the store looking like an explicit null. Values are handed
      // over raw; the store owns every allowlist.
      let result: { ok: boolean; reason?: string };
      try {
        result = devices.registerLiveActivity!(principal.deviceId, {
          ...(statesField(body, "hostID") ? { hostID: b.hostID } : {}),
          ...(statesField(body, 'pushToStartToken')
            ? { pushToStartToken: b.pushToStartToken }
            : {}),
          ...(statesField(body, 'activityToken') ? { activityToken: b.activityToken } : {}),
          ...(statesField(body, 'apnsEnvironment')
            ? { apnsEnvironment: b.apnsEnvironment }
            : {}),
        });
      } catch (err) {
        this.deps.log('warn', `[web] live activity registration threw: ${errMsg(err)}`);
        return this.json(res, 500, { error: 'live-activity-registration-failed' });
      }
      if (result.ok) {
        // Only a token that ADDS a way to reach the activity. A removal
        // (`activityToken: null`) is the app saying the activity is over; re-running
        // the decision then would start a fresh one the moment it was dismissed.
        if (typeof b.activityToken === 'string') this.deps.liveActivityRegistered?.();
        return this.json(res, 200, { ok: true });
      }
      // `bad-token` / `bad-apns-environment` are the caller's fault; the rest
      // are ours or the operator's, and a device revoked mid-flight should hear
      // that rather than a generic 400.
      const status =
        result.reason === 'bad-token' || result.reason === 'bad-apns-environment' ? 400 : 409;
      return this.json(res, status, {
        error: result.reason ?? 'live-activity-registration-failed',
      });
    });
  }

  /**
   * The device store's management verbs, or null when any is missing. One
   * capability, not three: see `WebDeviceResolver.list`.
   */
  private deviceManagement(): (WebDeviceResolver & Required<Pick<WebDeviceResolver, 'list' | 'revoke' | 'setInput'>>) | null {
    const devices = this.deps.devices;
    if (!devices?.list || !devices.revoke || !devices.setInput) return null;
    return devices as WebDeviceResolver & Required<Pick<WebDeviceResolver, 'list' | 'revoke' | 'setInput'>>;
  }

  /**
   * How much of the roster this caller sees: `all` for the operator and for a
   * device that may type, `self` for a read-only device.
   *
   * A device that may type already has a shell on this machine and can read
   * `devices.json` from it, so showing it the roster exposes nothing new. The
   * roster is for SEEING which devices exist and when each was last seen, so
   * the owner can revoke a lost one from the desktop (or with the operator
   * token); a device can revoke only itself. A read-only device has no such
   * reach, so it sees its own row and nothing about the others, not even their
   * names.
   */
  private deviceScope(principal: WebPrincipal): 'all' | 'self' {
    return principal.kind === 'operator' || this.mayInput(principal) ? 'all' : 'self';
  }

  /**
   * `GET /api/devices` — the paired-device roster, filtered by `deviceScope`.
   *
   * The operator also sees revoked tombstones (the desk's history); a device
   * with `all` scope sees only active devices, because a tombstone is nothing
   * it can act on. Rows are built from an explicit field list, never a spread
   * of the store's row, so nothing the store grows later (hashes, salts, push
   * tokens) can ride along by accident.
   */
  private handleDeviceList(res: http.ServerResponse, principal: WebPrincipal): void {
    const devices = this.deviceManagement();
    if (!devices) return this.json(res, 503, { error: 'device-management-unavailable' });
    const scope = this.deviceScope(principal);
    let rows: WebDeviceSummary[];
    try {
      rows = devices.list();
    } catch (err) {
      this.deps.log('warn', `[web] device list failed: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'device-list-failed' });
    }
    const self = principal.kind === 'device' ? principal.deviceId : null;
    const visible = rows.filter((d) => {
      if (principal.kind === 'operator') return true;
      if (scope === 'all') return d.revokedAt === undefined;
      return d.deviceId === self;
    });
    return this.json(
      res,
      200,
      {
        devices: visible.map((d) => ({
          deviceId: d.deviceId,
          name: d.name,
          pairedAt: d.createdAt,
          lastSeenAt: d.lastSeenAt,
          // The device's OWN stored grant. The server ceiling is reported once,
          // in `serverGrants`, so the phone can say which of the two said no.
          grants: { input: d.allowInput === true },
          revoked: d.revokedAt !== undefined,
          ...(d.revokedAt !== undefined ? { revokedAt: d.revokedAt } : {}),
          current: d.deviceId === self,
        })),
        serverGrants: {
          input: this.opts?.allowInput === true,
          upload: this.opts?.allowUpload === true,
          transcript: this.opts?.allowTranscript === true,
        },
        scope,
      },
      { 'Cache-Control': 'no-store' },
    );
  }

  /**
   * `POST /api/devices/:id/revoke` — remove a device.
   *
   * A device may revoke only ITSELF, and needs no input grant for it: giving
   * up your own access is never an escalation. Any other id is refused before
   * the roster is consulted, with one fixed body, so a device cannot learn
   * which ids exist by probing. The operator may revoke anyone.
   *
   * Same ordering as the desktop RPC (persist, then cut the device's streams
   * and tickets, then answer). On a self-revoke the response still arrives:
   * this request is a plain HTTP exchange, not one of the SSE streams
   * `disconnectDevice` ends.
   */
  private handleDeviceRevoke(res: http.ServerResponse, rawId: string, principal: WebPrincipal): void {
    const devices = this.deviceManagement();
    if (!devices) return this.json(res, 503, { error: 'device-management-unavailable' });
    const deviceId = decodePathSegment(rawId) ?? '';
    if (principal.kind === 'device' && deviceId !== principal.deviceId) {
      return this.json(res, 403, { error: 'not-permitted' });
    }
    const actor: DeviceActor = principal.kind === 'operator' ? 'operator-web' : 'device-self';
    let result: ReturnType<typeof revokeDeviceAndDisconnect>;
    try {
      result = revokeDeviceAndDisconnect(deviceId, devices, this, actor);
    } catch (err) {
      this.deps.log('warn', `[web] device revoke failed: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'device-revoke-failed' });
    }
    if (result.reason === 'not-found') return this.json(res, 404, { error: 'device-not-found' });
    const closed = result.closed ?? 0;
    return this.json(res, 200, result.ok ? { ok: true, closed } : { ok: false, reason: 'persist-failed', closed });
  }

  /**
   * `PATCH /api/devices/:id/grants` — LOWER a device's input grant.
   *
   * Same caller rule as revoke (a device only on itself, refused before any
   * lookup), and likewise no input grant needed to give one up.
   *
   * The answer comes from what `setInput` returns, never from the principal
   * authenticated at the top: the body arrives over later macrotasks, and the
   * desktop can revoke the device in between.
   */
  private handleDeviceGrants(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
  ): void {
    const devices = this.deviceManagement();
    if (!devices) return this.json(res, 503, { error: 'device-management-unavailable' });
    const deviceId = decodePathSegment(rawId) ?? '';
    if (principal.kind === 'device' && deviceId !== principal.deviceId) {
      return this.json(res, 403, { error: 'not-permitted' });
    }
    const actor: DeviceActor = principal.kind === 'operator' ? 'operator-web' : 'device-self';
    this.readJsonBody(req, res, (body) => {
      const b = body as Record<string, unknown> | null;
      if (
        typeof body !== 'object' ||
        body === null ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        typeof b?.['input'] !== 'boolean'
      ) {
        return this.json(res, 400, { error: 'invalid-grants' });
      }
      // RAISING a grant is desktop-only, for the operator token too. Pairing
      // codes are desktop-only for the same reason: the operator token travels
      // in URLs and QR codes, a far wider leak surface than the daemon pipe the
      // desktop uses. On a server started without --allow-input this is a real
      // boundary; with it, it is policy — either way nothing is written.
      if (b['input'] === true) return this.json(res, 403, { error: 'grant-escalation-desktop-only' });
      let result: WebDeviceSetInputResult;
      try {
        result = devices.setInput(deviceId, false, actor);
      } catch (err) {
        this.deps.log('warn', `[web] device grant change failed: ${errMsg(err)}`);
        return this.json(res, 500, { error: 'device-grant-failed' });
      }
      if (result.reason === 'not-found') return this.json(res, 404, { error: 'device-not-found' });
      if (result.reason === 'revoked') return this.json(res, 409, { error: 'device-revoked' });
      // Cut the device's streams only when its grant actually changed (whether
      // or not the write landed — it is read-only in memory either way), or
      // when this call retried a change that had not reached disk. A no-op
      // PATCH must not be a way to cut a device's streams over and over
      // without leaving an audit line.
      if (result.changed || result.retried) this.disconnectDevice(deviceId);
      return this.json(
        res,
        200,
        result.ok ? { ok: true, grants: { input: false } } : { ok: false, reason: 'persist-failed', grants: { input: false } },
      );
    });
  }

  /**
   * `GET /api/approvals` — what a client needs the moment it connects: the
   * requests still waiting on a human, plus the recently settled tail.
   *
   * The settled tail is not decoration. Two people can be looking at the same
   * pending approval on two devices; the loser of that race gets a 409, and
   * without the settled record there is nothing to render but an error code.
   */
  private handleApprovalsList(res: http.ServerResponse, principal: WebPrincipal, caps: ClientCaps): void {
    const approvals = this.deps.approvals;
    if (!approvals) return this.json(res, 503, { error: 'approvals unavailable' });
    // What an agent's own server raised or settled with no signal shows up on
    // a later list (its records arrive over SSE); this list is not held for it.
    try {
      this.deps.reconcileDecisions?.();
    } catch (err) {
      this.deps.log('warn', `[web] decision reconcile failed: ${errMsg(err)}`);
    }
    let listed: { pending: ApprovalRequest[]; recentlyResolved: ApprovalRequest[] };
    try {
      listed = approvals.list();
    } catch (err) {
      this.deps.log('warn', `[web] approvals list failed: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'approvals unavailable' });
    }
    // Both halves keep the registry's own names and order (recentlyResolved is
    // newest-first and already bounded there), so the two shapes agree today.
    // They are NOT one serializer: this goes through `approvalWire`, a
    // field-by-field allowlist, while `daemon.approvals.list` returns the
    // registry's records unfiltered. That is fine while the pipe stays
    // daemon-internal, but it means adding a field to ApprovalRequest puts it
    // on the pipe and not here — deliberately, since the allowlist exists so
    // registry internals cannot reach the network by default.
    // #1397 — the brain pane is excluded for a device, exactly as it is from
    // `/api/sessions` and the per-pane routes. A record is refused at the
    // producer today (`HookIngest`), so this filter should never have anything
    // to drop; it is here because the producer is one path and this route is
    // what a device actually reads. Same credential split as
    // `attachableSession`: the operator's own surfaces keep the full list.
    // #1772 — the Moa pane's own prompt is the one brain record a device sees,
    // while main vouches for the Moa pane (see deviceBarredApproval).
    const visible = (r: ApprovalRequest): boolean =>
      principal.kind === 'operator' || !this.deviceBarredApproval(r.sessionId);
    // A settled `terminal_prompt` is history only when a phone ANSWERED it
    // (`pressedAt`: approved or declined remotely), decided from the record
    // alone — whatever this caller is shown of it (an older client sees no
    // question; it renders `toolName — summary`). A record the daemon
    // replaced before anyone pressed (every key in the pane and every late
    // parse mints one) and a card that expired when its dialog closed are not
    // answers anyone gave from here, and filled the list with empty rows.
    // A native decision is answered through the agent's server, with no
    // `pressedAt`: resolved is the answer.
    const answeredHere = (r: ApprovalRequest): boolean => r.kind !== 'terminal_prompt' || r.pressedAt !== undefined
      || ((r.channel === 'native-rpc' || r.viewOnly) && r.state === 'resolved')
      // A plan answered with feedback (stepwise keys, no `pressedAt`).
      || (r.step?.status === 'done' && r.state === 'resolved')
      // Answered by a key typed into the pane: only for a client that reads it.
      || (caps.deskAnswers === true && r.settledBy === 'desk');
    // A Claude question form's "Other" width, from the pane's width now (the
    // answer re-checks it against the width then).
    const otherMaxCells = (r: ApprovalRequest): number | undefined => {
      if (r.kind !== 'awaiting_input' || r.form?.kind !== 'questions' || r.channel !== 'fenced-keys') return undefined;
      const managed = this.deps.sessionManager.getSession(r.sessionId);
      return askOtherMaxWidth(managed?.ptyProcess.cols ?? managed?.meta.cols);
    };
    // #1772 — a Moa card first seen here (raised before this server subscribed
    // to the registry) must still hear its close once Moa is off.
    for (const r of listed.pending) {
      if (this.isBrainApproval(r.sessionId) && this.moaSession(r.sessionId)) this.rememberMoaCard(r.id);
    }
    return this.json(res, 200, {
      pending: listed.pending.filter(visible).map((r) => {
        const withheld = this.textWithheld(r);
        // One that could be answered here takes a deny still; any other stays as it is.
        const denyOnly = withheld && r.channel === 'native-rpc';
        return approvalWire(denyOnly ? { ...withoutAnswer(r), viewOnly: true } : this.deviceView(principal, r), caps, otherMaxCells(r), {
          text: withheld ? undefined : approvals.nativeRequestText?.(r.id),
          mayDeny: this.mayInput(principal),
          // Shown in full, this one could be allowed here.
          needsAccess: denyOnly,
        });
      }),
      recentlyResolved: listed.recentlyResolved.filter(visible).filter(answeredHere).map((r) => approvalWire(this.deviceView(principal, r), caps)),
    });
  }

  /**
   * Does this approval name the orchestrator brain's own pane?
   *
   * A BRAIN filter, not `readableSession`'s brain-or-unknown one, and for the
   * same reason `broadcastEvent` takes the flat one (#1402): an id the manager
   * no longer knows is a pane that closed while its record was still listed,
   * and treating that as "brain" would hide real approvals from a device.
   * `isBrainPty` falls back to the id prefix, so a brain pane that has already
   * gone is still recognised without its env.
   */
  private isBrainApproval(sessionId: string): boolean {
    const managed = this.deps.sessionManager.getSession(sessionId);
    return isBrainPty({ id: sessionId, env: managed?.meta.env });
  }

  /**
   * May a DEVICE not see or answer this pane's approvals? Every brain pane's,
   * except the Moa pane's while main vouches for it (#1772: its own
   * permission prompt is a `terminal_prompt` record a phone may answer). The
   * one check for the device list, every device route and their `authorize`
   * re-checks, so Moa switched off mid-request refuses there too.
   */
  private deviceBarredApproval(sessionId: string): boolean {
    return this.isBrainApproval(sessionId) && !this.moaSession(sessionId);
  }

  /**
   * #1772 — the record as this caller may see it. A device never presses a
   * Moa-pane record (devicePressBarred), so it gets the informational card
   * only — no choices, fingerprint, question, reason or decision-v2 form,
   * plan mode included — rather than buttons that always fail.
   */
  private deviceView(principal: WebPrincipal, r: ApprovalRequest): ApprovalRequest {
    return this.devicePressBarred(principal, r) ? withoutAnswer(r) : r;
  }

  /**
   * A chat request longer than the short line, on a server without
   * `--allow-transcript`: its text is transcript content (as at `/detail`), so
   * it is not sent, and what was not shown in full can only be denied.
   */
  private textWithheld(r: ApprovalRequest): boolean {
    return this.opts?.allowTranscript !== true
      && (this.deps.approvals?.nativeRequestText?.(r.id)?.length ?? 0) > TERMINAL_PROMPT_SUMMARY_MAX;
  }

  /** A device's `authorize` verdict on the record's pane, re-read at call time. */
  private moaAuthorizeVerdict(principal: WebPrincipal, record: ApprovalRequest): 'ok' | 'expired' {
    return principal.kind === 'device' && this.deviceBarredApproval(record.sessionId) ? 'expired' : 'ok';
  }

  /**
   * #1772 — may this caller not PRESS the record (answer or decline it)? A
   * device sees the Moa pane's own prompt but never presses it until the
   * parser binds Moa's dialog shapes (#1786); the desktop's Moa chat answers
   * it. Asked after `deviceBarredApproval`, so a brain record a device still
   * reaches is the Moa pane's.
   */
  private devicePressBarred(principal: WebPrincipal, record: ApprovalRequest): boolean {
    return principal.kind === 'device' && this.isBrainApproval(record.sessionId);
  }

  /**
   * `POST /api/approvals/:id` — answer one request.
   *
   * ┌───────────────────────────────────────────────────────────────────────┐
   * │ THIS ROUTE WORKS ON A READ-ONLY SERVER. THAT IS DELIBERATE.           │
   * └───────────────────────────────────────────────────────────────────────┘
   * Every other write path (`POST /api/input`) is 403 without `--allow-input`,
   * and that stays true — this carve-out widens NOTHING else. The reason it is
   * safe, and the reason the whole milestone exists:
   *
   *   - `--allow-input` grants ARBITRARY bytes to ANY pane at ANY time. This
   *     grants ONE answer to ONE request the DAEMON already decided to raise,
   *     from a hook-sourced `agent.awaiting_input` — the operator cannot invent
   *     a request, only respond to one.
   *   - The bytes are not the caller's. The caller sends `approve`/`deny`; the
   *     registry picks the keystrokes from its own per-agent map and re-reads
   *     the pane to confirm the prompt is still on screen before writing. A
   *     request that has expired, been superseded, or lost its prompt refuses.
   *   - Requiring `--allow-input` here would mean the answer to "my agent is
   *     blocked and I am not at my desk" is "you should have granted a fully
   *     writable terminal to the network in advance", which is a worse posture
   *     than the narrow grant it is trying to avoid.
   *
   * Still gated by the Bearer token like everything else, and the token is not
   * ambient authority (no cookie), so a hostile page cannot forge this POST.
   */
  private handleApprovalResolve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
    url: URL,
  ): void {
    const approvals = this.deps.approvals;
    if (!approvals) return this.json(res, 503, { error: 'approvals unavailable' });

    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      // Malformed percent-escape — no such request, by definition.
      return this.json(res, 404, { error: 'not-found' });
    }
    if (!id || id.includes('/')) return this.json(res, 404, { error: 'not-found' });

    // A screen-backed prompt is answerable on a read-only server: the daemon
    // already put that question on the pane, and the caller can only pick one
    // of ITS options. A permission gate is a different grant — approving it
    // runs the tool (arbitrary Bash, a write, a subagent), which is exactly
    // what --allow-input governs. Gate it accordingly (review: Claude).
    const record = approvals.list().pending.find((r) => r.id === id);
    // #1397 — a device may not answer the orchestrator brain's own prompt. The
    // same 404 as an unknown id, and BEFORE the gate check below: a 403 here
    // would confirm the record exists, which is half of what the exclusion is
    // for. The operator path is untouched.
    if (record && principal.kind === 'device' && this.deviceBarredApproval(record.sessionId)) {
      return this.json(res, 404, { error: 'not-found' });
    }
    // Moa's own prompt, or a request this server does not show in full: the same 501 as a record nobody can answer remotely.
    if (record && (this.devicePressBarred(principal, record) || this.textWithheld(record))) {
      return this.json(res, 501, { error: 'answer-in-terminal', reason: 'unsupported-shape' });
    }
    // The agent's own terminal dialog is answerable only by a client that
    // declared it understands one. An older client (the shipped iOS app among
    // them) maps 501 to "open the pane on the computer".
    const caps = clientCaps(req);
    // Not answerable remotely for THIS caller: no capability, or a record that
    // was never bound and parsed whole (no fingerprint to answer against). Said
    // before any body validation, so a capable client learns it is 501 rather
    // than being told its (necessarily absent) fingerprint is malformed.
    if (
      record?.kind === 'terminal_prompt'
      && (!caps.terminalPromptAnswer || !record.promptFingerprint || !record.choices?.length)
    ) {
      return this.json(res, 501, {
        error: 'answer-in-terminal',
        reason: caps.terminalPromptAnswer ? 'unsupported-shape' : 'no-capability',
      });
    }
    // A gate approval runs the tool; a terminal-prompt answer types a key into
    // the pane. Both need the same grant as typing.
    // A native decision is acted on by the agent's own server: same grant.
    if (record && needsInputGrant(record) && !this.mayInput(principal)) {
      return this.refuseInput(
        res,
        principal,
        isNativeDecision(record)
          ? 'answering an agent\'s own prompt acts on the agent — it needs the same grant as typing'
          : record.kind === 'terminal_prompt'
            ? 'answering a terminal prompt types into the pane — it needs the same grant as typing'
            : 'approving a tool permission runs the tool — it needs the same grant as typing',
      );
    }

    this.readJsonBody(req, res, (body) => {
      void (async () => {
      const decision = (body as { decision?: unknown } | null)?.decision;
      if (decision !== 'approve' && decision !== 'deny') {
        return this.json(res, 400, { error: "decision must be 'approve' or 'deny'" });
      }
      // choiceKey is presence-sensitive. A malformed, empty, or deny-side
      // key must never be dropped into the legacy "approve first option" path.
      const parsedBody = body as Record<string, unknown> | null;
      const hasChoiceKey = parsedBody !== null
        && typeof parsedBody === 'object'
        && !Array.isArray(parsedBody)
        && Object.prototype.hasOwnProperty.call(parsedBody, 'choiceKey');
      const rawChoiceKey = hasChoiceKey ? parsedBody?.['choiceKey'] : undefined;
      const terminalPrompt = record?.kind === 'terminal_prompt';
      if (hasChoiceKey && (
        // A terminal prompt names its option with either decision; the check
        // that the two agree is below.
        (decision !== 'approve' && !terminalPrompt)
        || typeof rawChoiceKey !== 'string'
        || !/^\d{1,2}$/.test(rawChoiceKey)
      )) {
        return this.json(res, 400, { error: 'invalid-choice-key' });
      }
      const choiceKey = hasChoiceKey ? rawChoiceKey as string : undefined;
      // A terminal prompt answer: `choiceKey` is authoritative, `decision` must
      // agree with the option it names (approve ↔ plain Yes, deny ↔ plain No),
      // and the dialog fingerprint the client was shown must ride along. The
      // registry re-checks all of it inside its mutation link.
      const rawFingerprint = parsedBody?.['promptFingerprint'];
      let promptFingerprint: string | undefined;
      if (terminalPrompt) {
        if (typeof rawFingerprint !== 'string' || !/^[0-9a-f]{32}$/.test(rawFingerprint)) {
          return this.json(res, 400, { error: 'invalid-prompt-fingerprint' });
        }
        promptFingerprint = rawFingerprint;
        const option = record.choices?.find((c) => c.key === choiceKey);
        if (!option || decisionForChoiceLabel(option.label) !== decision) {
          return this.json(res, 400, { error: 'invalid-choice' });
        }
      }
      // The brain exclusion and the permission-gate check before the body saw
      // the credential as it was when the HEADERS arrived. A device revoked or
      // narrowed while the body was on the wire must not answer, so both are
      // applied again to a freshly resolved principal.
      const sameCaller = (now: WebPrincipal): boolean =>
        now.kind === 'operator'
          ? principal.kind === 'operator'
          : principal.kind === 'device' && now.deviceId === principal.deviceId;
      const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
      if (!fresh.ok || !sameCaller(fresh.principal)) return this.json(res, 401, { error: 'authorization-expired' });
      const current = approvals.list().pending.find((r) => r.id === id);
      if (current && fresh.principal.kind === 'device' && this.deviceBarredApproval(current.sessionId)) {
        return this.json(res, 404, { error: 'not-found' });
      }
      if (current && needsInputGrant(current) && !this.mayInput(fresh.principal)) {
        return this.refuseInput(res, fresh.principal, 'Input permission changed');
      }
      // And once more from inside the registry's mutation link, which can queue
      // behind other resolves and re-read the screen before it writes. The
      // input grant matters only for a permission gate: a screen prompt stays
      // answerable read-only (see above).
      const authorize = async (record: ApprovalRequest): Promise<'ok' | 'expired' | 'read-only'> => {
        const now = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!now.ok || !sameCaller(now.principal)) return 'expired';
        if (this.moaAuthorizeVerdict(now.principal, record) === 'expired') return 'expired';
        if (needsInputGrant(record) && !this.mayInput(now.principal)) {
          return 'read-only';
        }
        return 'ok';
      };
      approvals
        .resolve({
          id,
          decision,
          resolvedBy: describePrincipal(fresh.principal),
          ...(choiceKey !== undefined ? { choiceKey } : {}),
          ...(promptFingerprint !== undefined ? { promptFingerprint } : {}),
          // Set HERE, for a capable caller only — never read from the body. A
          // native decision takes it from any web client: a native question
          // is answered like an AskUserQuestion, which needs no capability (a
          // native permission without one was refused 501 above).
          ...(caps.terminalPromptAnswer || (current && isNativeDecision(current))
            ? { terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER }
            : {}),
          authorize,
        })
        .then((result) => {
          if (!result.ok && result.reason === 'prompt-changed' && current) this.deps.moaPromptRefused?.(current.sessionId);
          if (result.ok) {
            // 200 with `durable:false` rather than an error: the keystroke IS in
            // the terminal, so the answer landed and the caller must not retry.
            // What did not land is the record of it — after a restart the
            // history will not show this decision or who made it. The client
            // says so instead of the daemon knowing it privately.
            return this.json(res, 200, {
              state: result.request.state,
              // A terminal prompt answer: the key is in the pane, and the record
              // stays pending until the dialog is seen gone.
              ...(typeof result.request.pressedAt === 'number' ? { pressedAt: result.request.pressedAt } : {}),
              durable: result.durable,
            });
          }
          switch (result.reason) {
            // Someone else got there first — hand back WHO, so the loser's UI
            // can say so instead of showing a bare conflict.
            case 'already-resolved':
              return this.json(res, 409, { error: 'already-resolved', resolvedBy: result.resolvedBy });
            // Gone: the request outlived its usefulness (timed out, replaced by
            // a newer prompt, or the prompt left the screen). 410, not 404 —
            // it existed, and the client should stop showing it. The registry
            // reports 'expired' for a supersede too, so the precise state rides
            // along when it knows it: "someone re-prompted" and "it timed out"
            // are the same status but not the same sentence to a human.
            case 'expired':
            case 'prompt-gone':
              return this.json(res, 410, {
                error: result.reason,
                ...(result.request ? { state: result.request.state } : {}),
              });
            // The daemon has no keystroke map for this agent, so it refuses to
            // guess bytes. Not the caller's fault: 501, not 4xx.
            case 'unsupported-agent':
              return this.json(res, 501, { error: 'unsupported-agent', reason: 'unsupported-agent' });
            // A terminal prompt this caller may not answer (see the registry).
            case 'answer-in-terminal':
              return this.json(res, 501, {
                error: 'answer-in-terminal',
                reason: result.answerRefusal,
              });
            // A multi-select or multi-question AskUserQuestion: one key cannot
            // answer it, so nothing was typed. Same `error` a v1 client already
            // maps to "answer on the computer"; `reason` says why.
            case 'needs-v2':
              return this.json(res, 501, { error: 'answer-in-terminal', reason: 'needs-v2' });
            // The one remote answer to this terminal prompt was already typed.
            case 'already-answered':
              return this.json(res, 409, { error: 'already-answered' });
            // The dialog on screen is not the one the client answered. The
            // record may have been superseded by a fresh parse (an SSE
            // `approval` event follows); nothing was typed.
            case 'prompt-changed':
              return this.json(res, 409, { error: 'prompt-changed' });
            case 'answer-too-soon':
              return this.json(res, 425, { error: 'answer-too-soon' });
            case 'prompt-unverified':
              return this.json(res, 409, { error: 'prompt-unverified', effect: 'none' });
            // A native decision's agent server: unreachable (nothing sent,
            // retry) or silent past the timeout (may have landed).
            case 'agent-unavailable':
              return this.json(res, 503, { error: 'agent-unavailable', effect: 'none' });
            case 'answer-uncertain':
              return this.json(res, 409, { error: 'answer-uncertain', effect: 'uncertain' });
            case 'invalid-choice':
              return this.json(res, 400, { error: 'invalid-choice' });
            // The choiceKey does not belong to this request or the option is not
            // visible on screen. The request is still pending — the caller can
            // retry with a valid key or use the default approve/deny.
            case 'invalid-choice-key':
              return this.json(res, 422, { error: 'invalid-choice-key' });
            case 'not-found':
              return this.json(res, 404, { error: 'not-found' });
            // The registry's own re-check refused: same answers as the
            // post-body check above.
            case 'unauthorized':
              return this.json(res, 401, { error: 'authorization-expired' });
            case 'input-revoked':
              return this.refuseInput(res, fresh.principal, 'Input permission changed');
            // 503, not 401: the check could not finish, which says nothing
            // about the credential — a 401 would send the phone to re-pair.
            case 'authorization-unconfirmed':
              return this.json(res, 503, { error: 'authorization-unconfirmed' });
            default: {
              // A reason this surface does not know how to map. Never silently
              // report success — say the server does not understand its own
              // registry and log it.
              const reason = String(result.reason);
              this.deps.log('warn', `[web] approval resolve returned unknown reason: ${reason}`);
              return this.json(res, 500, { error: reason });
            }
          }
        })
        .catch((err: unknown) => {
          this.deps.log('warn', `[web] approval resolve threw: ${errMsg(err)}`);
          try {
            this.json(res, 500, { error: `resolve failed: ${errMsg(err)}` });
          } catch {
            /* socket already gone */
          }
        });
      })().catch((err: unknown) => {
        this.deps.log('warn', `[web] approval resolve failed: ${errMsg(err)}`);
        try {
          this.json(res, 500, { error: 'approvals unavailable' });
        } catch {
          /* socket already gone */
        }
      });
    });
  }

  /**
   * `GET /api/approvals/:id/detail` — the FULL command of a pending
   * `terminal_prompt` bound to its tool call. The record carries a 200-char
   * `summary` only: it is replicated to SSE, the push payload and
   * approvals.json, and a command can be arbitrarily long. The phone fetches
   * the rest here, when the user opens the card.
   *
   * The full command is transcript content, so it needs what reading the
   * transcript needs — the server's `--allow-transcript` — AND what seeing
   * the dialog's question needs — the `terminal-prompt-answer` capability.
   * No input grant: this reads, it types nothing. The orchestrator brain's
   * pane is a 404 for a device, like an unknown id. 404 too for a record that
   * is settled, another kind, or was never bound (informational).
   */
  private handleApprovalDetail(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
  ): void {
    const approvals = this.deps.approvals;
    if (!approvals?.terminalPromptDetail) return this.json(res, 503, { error: 'approvals unavailable' });
    if (this.opts?.allowTranscript !== true) return this.json(res, 403, { error: 'transcript-disabled' });
    const caps = clientCaps(req);
    if (!caps.terminalPromptAnswer && !caps.decisionV2) return this.json(res, 501, { error: 'answer-in-terminal' });
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return this.json(res, 404, { error: 'not-found' });
    }
    if (!id || id.includes('/')) return this.json(res, 404, { error: 'not-found' });
    const record = approvals.list().pending.find((r) => r.id === id);
    if (!record || record.kind !== 'terminal_prompt' || isNativeDecision(record)) {
      return this.json(res, 404, { error: 'not-found' });
    }
    if (principal.kind === 'device' && this.deviceBarredApproval(record.sessionId)) {
      return this.json(res, 404, { error: 'not-found' });
    }
    // `decision-v2` alone opens the plan dialog's detail (its record says `hasDetail`).
    if (!caps.terminalPromptAnswer && record.form?.kind !== 'plan') {
      return this.json(res, 501, { error: 'answer-in-terminal' });
    }
    const detail = approvals.terminalPromptDetail(id);
    if (!detail) return this.json(res, 404, { error: 'not-found' });
    return this.json(res, 200, detail, { 'Cache-Control': 'no-store' });
  }

  /**
   * `POST /api/approvals/:id/decline` — cancel a `terminal_prompt` dialog with
   * ONE Esc. Declining is the safe direction, so it is open for an
   * informational record too (one the phone cannot answer Yes/No), but it is
   * as atomic as an answer: the registry writes the Esc only while the record
   * is still pending and a dialog is still active on the pane at write time,
   * and writes nothing otherwise (409/410).
   *
   * Only for a client that declared `terminal-prompt-decline`, and only with
   * the device's input grant (it types into the pane), re-checked after the
   * body and again from inside the registry right before the write. The
   * orchestrator brain's pane is a 404 for a device. Body: `{}` or
   * `{"promptFingerprint":"<hex>"}` (when present it must be the record's);
   * `decision` / `via`, if sent, must be `"deny"` / `"escape"`.
   */
  private handleApprovalDecline(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
    url: URL,
  ): void {
    const approvals = this.deps.approvals;
    if (!approvals) return this.json(res, 503, { error: 'approvals unavailable' });
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return this.json(res, 404, { error: 'not-found' });
    }
    if (!id || id.includes('/')) return this.json(res, 404, { error: 'not-found' });
    const find = (): ApprovalRequest | undefined => {
      const listed = approvals.list();
      return listed.pending.find((r) => r.id === id) ?? listed.recentlyResolved.find((r) => r.id === id);
    };
    const record = find();
    if (!record || (principal.kind === 'device' && this.deviceBarredApproval(record.sessionId))) {
      return this.json(res, 404, { error: 'not-found' });
    }
    // A native decision (a permission or a question) is declined by the
    // agent's own server — never an Esc — so a decision-v2 client may too.
    const native = isNativeDecision(record);
    if (record.kind !== 'terminal_prompt' && !native) return this.json(res, 400, { error: 'not-a-terminal-prompt' });
    const declineCaps = clientCaps(req);
    if (!declineCaps.terminalPromptDecline && !(native && declineCaps.decisionV2)) {
      return this.json(res, 501, { error: 'answer-in-terminal', reason: 'no-capability' });
    }
    if (!this.mayInput(principal)) {
      return this.refuseInput(res, principal, 'declining a terminal prompt types into the pane — it needs the same grant as typing');
    }
    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const parsedBody = (body ?? {}) as Record<string, unknown>;
        if (typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          return this.json(res, 400, { error: 'invalid-body' });
        }
        if (parsedBody['decision'] !== undefined && parsedBody['decision'] !== 'deny') {
          return this.json(res, 400, { error: "decision must be 'deny'" });
        }
        if (parsedBody['via'] !== undefined && parsedBody['via'] !== 'escape') {
          return this.json(res, 400, { error: "via must be 'escape'" });
        }
        const rawFingerprint = parsedBody['promptFingerprint'];
        if (rawFingerprint !== undefined && (typeof rawFingerprint !== 'string' || !/^[0-9a-f]{32}$/.test(rawFingerprint))) {
          return this.json(res, 400, { error: 'invalid-prompt-fingerprint' });
        }
        const sameCaller = (now: WebPrincipal): boolean =>
          now.kind === 'operator'
            ? principal.kind === 'operator'
            : principal.kind === 'device' && now.deviceId === principal.deviceId;
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || !sameCaller(fresh.principal)) return this.json(res, 401, { error: 'authorization-expired' });
        const current = find();
        if (!current || (fresh.principal.kind === 'device' && this.deviceBarredApproval(current.sessionId))) {
          return this.json(res, 404, { error: 'not-found' });
        }
        if (!this.mayInput(fresh.principal)) return this.refuseInput(res, fresh.principal, 'Input permission changed');
        // Moa's own prompt: no Esc from a device either. Refused with what the
        // registry answers a card it cannot prove, in its order; nothing typed.
        // A settled record goes on to the registry, which refuses it as such.
        if (current.state === 'pending' && this.devicePressBarred(fresh.principal, current)) {
          if (current.pressedAt !== undefined || current.step) return this.json(res, 409, { error: 'already-answered', effect: 'none' });
          if (this.now() - current.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) {
            return this.json(res, 425, { error: 'answer-too-soon', effect: 'none' });
          }
          return this.json(res, 409, { error: 'prompt-unverified', effect: 'none' });
        }
        const authorize = async (r: ApprovalRequest): Promise<'ok' | 'expired' | 'read-only'> => {
          const now = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
          if (!now.ok || !sameCaller(now.principal)) return 'expired';
          if (this.moaAuthorizeVerdict(now.principal, r) === 'expired') return 'expired';
          return this.mayInput(now.principal) ? 'ok' : 'read-only';
        };
        const result = await approvals.resolve({
          id,
          decision: 'deny',
          resolvedBy: describePrincipal(fresh.principal),
          ...(typeof rawFingerprint === 'string' ? { promptFingerprint: rawFingerprint } : {}),
          // Set HERE, for a client that declared the capability — never read from the body.
          terminalPromptDecline: TERMINAL_PROMPT_WEB_DECLINE,
          authorize,
        });
        if (!result.ok && result.reason === 'prompt-changed') this.deps.moaPromptRefused?.(current.sessionId);
        if (result.ok) {
          return this.json(res, 200, {
            state: result.request.state,
            ...(typeof result.request.pressedAt === 'number' ? { pressedAt: result.request.pressedAt } : {}),
            via: isNativeDecision(result.request) ? 'native' : 'escape',
            durable: result.durable,
          });
        }
        // Every refusal wrote nothing.
        switch (result.reason) {
          case 'already-resolved':
            return this.json(res, 409, { error: 'already-resolved', resolvedBy: result.resolvedBy, effect: 'none' });
          case 'already-answered':
            return this.json(res, 409, { error: 'already-answered', effect: 'none' });
          case 'prompt-changed':
            return this.json(res, 409, { error: 'prompt-changed', effect: 'none' });
          case 'prompt-unverified':
            return this.json(res, 409, { error: 'prompt-unverified', effect: 'none' });
          case 'answer-too-soon':
            return this.json(res, 425, { error: 'answer-too-soon', effect: 'none' });
          case 'expired':
          case 'prompt-gone':
            return this.json(res, 410, {
              error: result.reason,
              ...(result.request ? { state: result.request.state } : {}),
              effect: 'none',
            });
          case 'answer-in-terminal':
            return this.json(res, 501, { error: 'answer-in-terminal', reason: result.answerRefusal });
          case 'agent-unavailable':
            return this.json(res, 503, { error: 'agent-unavailable', effect: 'none' });
          case 'answer-uncertain':
            return this.json(res, 409, { error: 'answer-uncertain', effect: 'uncertain' });
          case 'invalid-choice':
            return this.json(res, 400, { error: 'invalid-choice' });
          case 'not-found':
            return this.json(res, 404, { error: 'not-found' });
          case 'unauthorized':
            return this.json(res, 401, { error: 'authorization-expired' });
          case 'input-revoked':
            return this.refuseInput(res, fresh.principal, 'Input permission changed');
          case 'authorization-unconfirmed':
            return this.json(res, 503, { error: 'authorization-unconfirmed' });
          default: {
            const reason = String(result.reason);
            this.deps.log('warn', `[web] approval decline returned unknown reason: ${reason}`);
            return this.json(res, 500, { error: reason });
          }
        }
      })().catch((err: unknown) => {
        this.deps.log('warn', `[web] approval decline failed: ${errMsg(err)}`);
        try {
          this.json(res, 500, { error: 'approvals unavailable' });
        } catch {
          /* socket already gone */
        }
      });
    });
  }

  /** The `decision-v2` form kinds this daemon produces now; none when unknown. */
  private decisionForms(): DecisionFormKind[] {
    try {
      return [...(this.deps.decisionForms?.() ?? [])];
    } catch {
      return [];
    }
  }

  /**
   * `POST /api/approvals/:id/answer` — a `decision-v2` answer: the form's
   * fingerprint, the client's own `clientAnswerId`, and an action, answers or
   * text (see decisionAnswer.ts; unknown fields are 400).
   *
   * Only for a client that declared `decision-v2`, always with the input
   * grant (a v2 answer can type several keys or text), re-checked after the
   * body and from inside the registry. The orchestrator brain's pane is a 404
   * for a device. Every answer is journaled under `(caller, clientAnswerId)`:
   * a retry while it runs is 202, after it the same final response again, a
   * different body under the same id 409 `answer-id-reused`, and one that was
   * running when the daemon stopped 409 `answer-uncertain` — never re-run.
   *
   * Only the forms `decisionForms` lists are answered (agent-native ones
   * through the agent's own server); the registry refuses every other
   * record with 501 `answer-in-terminal` / `unsupported-shape`.
   */
  private handleApprovalAnswer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawId: string,
    principal: WebPrincipal,
    url: URL,
  ): void {
    const approvals = this.deps.approvals;
    if (!approvals) return this.json(res, 503, { error: 'approvals unavailable' });
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return this.json(res, 404, { error: 'not-found' });
    }
    if (!id || id.includes('/')) return this.json(res, 404, { error: 'not-found' });
    const find = (): ApprovalRequest | undefined => {
      const listed = approvals.list();
      return listed.pending.find((r) => r.id === id) ?? listed.recentlyResolved.find((r) => r.id === id);
    };
    // A record that is gone is NOT refused yet: its receipt may still replay
    // (the history keeps a few records, a receipt keeps a day).
    const record = find();
    if (record && principal.kind === 'device' && this.deviceBarredApproval(record.sessionId)) {
      return this.json(res, 404, { error: 'not-found' });
    }
    // Moa's own prompt (an ExitPlanMode form included): never from a device. Nor a request this server does not show in full.
    if (record && (this.devicePressBarred(principal, record) || this.textWithheld(record))) {
      return this.json(res, 501, { error: 'answer-in-terminal', reason: 'unsupported-shape' });
    }
    if (!clientCaps(req).decisionV2) {
      return this.json(res, 501, { error: 'answer-in-terminal', reason: 'no-capability' });
    }
    // Every v2 answer needs the grant (see needsInputGrant), record or not.
    if (!this.mayInput(principal)) {
      return this.refuseInput(res, principal, 'answering a decision acts on the agent — it needs the same grant as typing');
    }
    this.readJsonBody(req, res, (body) => {
      void (async () => {
        const parsed = parseDecisionAnswerBody(body);
        if (!parsed.ok) return this.json(res, 400, { error: parsed.error, ...(parsed.textRefusal ? { reason: parsed.textRefusal } : {}) });
        const answer = parsed.answer;
        const sameCaller = (now: WebPrincipal): boolean =>
          now.kind === 'operator'
            ? principal.kind === 'operator'
            : principal.kind === 'device' && now.deviceId === principal.deviceId;
        const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
        if (!fresh.ok || !sameCaller(fresh.principal)) return this.json(res, 401, { error: 'authorization-expired' });
        if (!this.mayInput(fresh.principal)) return this.refuseInput(res, fresh.principal, 'Input permission changed');
        let receipts: AnswerReceiptStore;
        try {
          if (!this.deps.answerReceipts) return this.json(res, 503, { error: 'answer-receipts-unavailable' });
          receipts = this.deps.answerReceipts();
        } catch (err) {
          this.deps.log('warn', `[web] answer receipts unavailable: ${errMsg(err)}`);
          return this.json(res, 503, { error: 'answer-receipts-unavailable' });
        }
        const owner = answerOwner(fresh.principal);
        const bodyHash = receiptHash([id, answer]);
        const replyTo = (seen: AnswerReceiptBegin): void => {
          switch (seen.kind) {
            case 'in-flight':
              return this.json(res, 202, { state: 'pending', replayed: true });
            case 'replay':
              return this.json(res, seen.response.status, { ...seen.response.body, replayed: true });
            case 'reused':
              return this.json(res, 409, { error: 'answer-id-reused', effect: 'none' });
            case 'uncertain':
              return this.json(res, 409, { error: 'answer-uncertain', effect: 'uncertain' });
            case 'full':
              return this.json(res, 429, { error: 'answer-receipts-full', effect: 'none' });
            case 'new':
              return undefined;
          }
        };
        // The caller's own receipt first: a retry replays even after the
        // approval itself has left the list.
        const seen = receipts.peek(owner, answer.clientAnswerId, id, bodyHash);
        if (seen) return replyTo(seen);
        // A new execution needs a live record.
        const current = find();
        if (!current || (fresh.principal.kind === 'device' && this.deviceBarredApproval(current.sessionId))) {
          return this.json(res, 404, { error: 'not-found' });
        }
        let begun: AnswerReceiptBegin;
        try {
          begun = await receipts.begin(owner, answer.clientAnswerId, id, bodyHash);
        } catch (err) {
          this.deps.log('warn', `[web] answer receipt write failed: ${errMsg(err)}`);
          return this.json(res, 503, { error: 'answer-receipts-unavailable' });
        }
        if (begun.kind !== 'new') return replyTo(begun);
        const authorize = async (r: ApprovalRequest): Promise<'ok' | 'expired' | 'read-only'> => {
          const now = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
          if (!now.ok || !sameCaller(now.principal)) return 'expired';
          if (this.moaAuthorizeVerdict(now.principal, r) === 'expired') return 'expired';
          return needsInputGrant(r, 'answer') && !this.mayInput(now.principal) ? 'read-only' : 'ok';
        };
        let response: AnswerReceiptResponse;
        try {
          const result = await approvals.resolve({
            id,
            // Not read on the v2 path: the answer's action decides.
            decision: 'approve',
            resolvedBy: describePrincipal(fresh.principal),
            // Set HERE, for a client that declared the capability — never read from the body.
            decisionV2Answer: DECISION_V2_WEB_ANSWER,
            decisionAnswer: answer,
            authorize,
          });
          response = decisionAnswerResponse(result);
        } catch (err) {
          this.deps.log('warn', `[web] decision answer threw: ${errMsg(err)}`);
          response = { status: 500, body: { error: 'internal-error' } };
        }
        // Only a final outcome is kept; one the caller may retry past is released.
        const partial = response.body['effect'] === 'partial';
        if (answerIsRetryable(response) && !partial) {
          await receipts.release(owner, answer.clientAnswerId);
        } else {
          await receipts.finish(
            owner,
            answer.clientAnswerId,
            response.status === 200 ? 'done' : partial ? 'partial' : response.body['effect'] === 'uncertain' ? 'uncertain' : 'refused',
            response,
          );
        }
        if (response.status === 403 && !partial) return this.refuseInput(res, fresh.principal, 'Input permission changed');
        return this.json(res, response.status, response.body);
      })().catch((err: unknown) => {
        this.deps.log('warn', `[web] decision answer failed: ${errMsg(err)}`);
        try {
          this.json(res, 500, { error: 'approvals unavailable' });
        } catch {
          /* socket already gone */
        }
      });
    });
  }

  // --- phone channels (contract §9) -----------------------------------------

  /** `GET /api/channels` — the human workspace' observable channel list. */
  private handleChannelsList(res: http.ServerResponse): void {
    const channels = this.deps.channels;
    if (!channels) return this.json(res, 503, { error: 'channels-unavailable' });
    // Unread counts and cursors are live state: never let a cache answer for them.
    return this.json(res, 200, channels.list(), { 'Cache-Control': 'no-store' });
  }

  /** `GET /api/channels/:id/messages?since=&limit=` — cursor-paged messages. */
  private handleChannelsMessages(
    res: http.ServerResponse,
    url: URL,
    rawId: string,
  ): void {
    const channels = this.deps.channels;
    if (!channels) return this.json(res, 503, { error: 'channels-unavailable' });
    const id = decodePathSegment(rawId);
    if (!id) return this.json(res, 404, { error: 'not-found' });
    const result = channels.messages(
      id,
      url.searchParams.get('since'),
      url.searchParams.get('limit'),
    );
    if (!result.ok) {
      return this.json(res, result.error.status, {
        error: result.error.error,
        ...(result.error.detail ? { detail: result.error.detail } : {}),
      });
    }
    return this.json(
      res,
      200,
      {
        messages: result.messages,
        nextSince: result.nextSince,
        oldestRetainedSeq: result.oldestRetainedSeq,
        ...(result.gap ? { gap: true } : {}),
      },
      { 'Cache-Control': 'no-store' },
    );
  }

  /**
   * `POST /api/channels/:id/ack` — advance the human seat's read cursor.
   * Allowed without the input grant: marking what you read is part of reading.
   * The body arrives after header auth, so the caller is re-authenticated in
   * the body callback, right before the cursor moves — a device revoked while
   * its body was in flight gets 401, not an ack.
   */
  private handleChannelsAck(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    rawId: string,
  ): void {
    const channels = this.deps.channels;
    if (!channels) return this.json(res, 503, { error: 'channels-unavailable' });
    const id = decodePathSegment(rawId);
    if (!id) return this.json(res, 404, { error: 'not-found' });
    // readJsonBody never calls back for a request it already answered, and it
    // does not await the callback — so a rejection is caught here, or the
    // request would hang with no answer.
    this.readJsonBody(req, res, (body) => {
      void this.ackChannel(req, res, url, principal, channels, id, body)
        .catch((err: unknown) => this.failRequest(res, err));
    });
  }

  private async ackChannel(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
    channels: ChannelPhoneApi,
    id: string,
    body: unknown,
  ): Promise<void> {
    const fresh = await this.authenticate(req, url, false).catch(() => ({ ok: false as const }));
    if (!fresh.ok || !sameCaller(principal, fresh.principal)) {
      return this.json(res, 401, { error: 'authorization-expired' });
    }
    const result = await channels.ack(id, body);
    if (!result.ok) {
      return this.json(res, result.error.status, {
        error: result.error.error,
        ...(result.error.detail ? { detail: result.error.detail } : {}),
      });
    }
    return this.json(res, 200, { lastReadSeq: result.lastReadSeq });
  }

  /**
   * `POST /api/channels/:id/join` — take the human seat (idempotent). A write:
   * it plants a permanent seat and an `operator-join` system message, so it
   * needs this caller's input grant like every other write route.
   */
  private async handleChannelsJoin(
    res: http.ServerResponse,
    principal: WebPrincipal,
    rawId: string,
  ): Promise<void> {
    const channels = this.deps.channels;
    if (!channels) return this.json(res, 503, { error: 'channels-unavailable' });
    if (!this.mayInput(principal)) {
      return this.refuseInput(res, principal, 'Joining a channel requires input permission');
    }
    const id = decodePathSegment(rawId);
    if (!id) return this.json(res, 404, { error: 'not-found' });
    const result = await channels.join(id);
    if (!result.ok) {
      return this.json(res, result.error.status, {
        error: result.error.error,
        ...(result.error.detail ? { detail: result.error.detail } : {}),
      });
    }
    return this.json(res, 200, {
      lastReadSeq: result.lastReadSeq,
      alreadyMember: result.alreadyMember,
    });
  }

  /**
   * `GET /api/approvals/:id/answer/:clientAnswerId` — the caller's OWN receipt
   * for a v2 answer (another device's is a 404, as is an unknown id). A phone
   * that lost the POST's response reads the outcome here instead of guessing.
   */
  private handleAnswerReceipt(
    res: http.ServerResponse,
    rawId: string,
    rawAnswerId: string,
    principal: WebPrincipal,
  ): void {
    const approvals = this.deps.approvals;
    if (!approvals || !this.deps.answerReceipts) return this.json(res, 503, { error: 'approvals unavailable' });
    let id: string;
    let clientAnswerId: string;
    try {
      id = decodeURIComponent(rawId);
      clientAnswerId = decodeURIComponent(rawAnswerId);
    } catch {
      return this.json(res, 404, { error: 'not-found' });
    }
    if (!id || !/^[A-Za-z0-9-]{16,128}$/.test(clientAnswerId)) return this.json(res, 404, { error: 'not-found' });
    const listed = approvals.list();
    const record = listed.pending.find((r) => r.id === id) ?? listed.recentlyResolved.find((r) => r.id === id);
    if (record && principal.kind === 'device' && this.deviceBarredApproval(record.sessionId)) {
      return this.json(res, 404, { error: 'not-found' });
    }
    let receipt;
    try {
      receipt = this.deps.answerReceipts().lookup(answerOwner(principal), clientAnswerId);
    } catch (err) {
      this.deps.log('warn', `[web] answer receipts unavailable: ${errMsg(err)}`);
      return this.json(res, 503, { error: 'answer-receipts-unavailable' });
    }
    if (!receipt || receipt.approvalId !== id) return this.json(res, 404, { error: 'not-found' });
    return this.json(res, 200, {
      clientAnswerId,
      approvalId: id,
      state: receipt.state,
      ...(receipt.state === 'uncertain' ? { effect: 'uncertain' } : {}),
      ...(receipt.result ? { status: receipt.result.status, result: receipt.result.body } : {}),
    }, { 'Cache-Control': 'no-store' });
  }

  /**
   * Read a small JSON body. On a body that is too large or not JSON, this
   * answers the request itself and never calls back — so a caller can treat the
   * callback as "a parsed body arrived". An empty body parses as `null`, which
   * the caller rejects as a missing decision. `raw` is the body's text as
   * sent, for a caller that must see a key the pollution guard removes.
   */
  private readJsonBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    onBody: (body: unknown, raw: string) => void,
    maxBytes = MAX_JSON_BODY_BYTES,
  ): void {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        this.json(res, 413, { error: 'payload too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return onBody(null, raw);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw, (key, value) => {
          // Prototype pollution guard (mirrors config.ts / webStateStore).
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
          return value;
        });
      } catch {
        return this.json(res, 400, { error: 'invalid JSON body' });
      }
      onBody(parsed, raw);
    });
    req.on('error', () => {
      aborted = true;
    });
  }

  /**
   * Republish a registry lifecycle transition onto the attention channel.
   *
   * The CONTENT fields — `screenTail`, `question`, `options` — are deliberately
   * NOT on the wire here: a tail is a screenful of pane output, and this payload
   * is fanned out to every client AND kept in the replay window for the whole
   * TTL. Clients fetch `/api/approvals` on connect and on any `approval` event
   * for the full record: the event is the nudge, the route is the truth.
   *
   * CONSEQUENCE A UI MUST RESPECT: never render an approve/deny control from an
   * `approval` event alone. `approve` is encoded as "press the first option",
   * which is a safe word for a consent-shaped prompt and a dangerous one for
   * "which file should I delete?" — so the buttons belong to the route's record,
   * which carries the question, or to nothing at all.
   */
  private publishApproval(e: ApprovalEvent): void {
    if (!e || typeof e !== 'object' || !e.request) return;
    const r = e.request;
    // #1397 — the same producer-side gate `broadcastEvent` takes, for the same
    // reason. This fan-out is not keyed by pane and is not keyed by principal:
    // it writes to every open stream and lands in the replayable log that
    // `/api/events` serves, whose backlog route takes no principal. So a
    // delivery-side filter would still leave the brain's `toolName` and
    // `toolInputSummary` — and a brain pane id a device can then try elsewhere
    // — sitting in the replay window. FLAT, like the liveness gate: the desk
    // drives the brain over RPC, not this fan-out.
    //
    // #1772 — the Moa pane's own prompt is the exception while main vouches for
    // the Moa pane, and a card published that way keeps its later events
    // (press, resolve, expire, supersede) after Moa is off, so the phone that
    // showed it can close it — and its chat badge with it.
    const settles = e.type === 'resolve' || e.type === 'expire' || e.type === 'supersede';
    if (this.isBrainApproval(r.sessionId)) {
      const known = this.moaCardIds.has(r.id);
      if (!known && !this.moaSession(r.sessionId)) return;
      if (settles) this.moaCardIds.delete(r.id);
      else this.rememberMoaCard(r.id);
      if (!this.moaSession(r.sessionId)) {
        if (settles) this.releaseMoaChatBlocked(r.sessionId);
      } else {
        this.scheduleChatBlockedCheck(r.sessionId);
      }
    } else {
      // N3 — an approval opening or closing moves the pane's blocked state.
      this.scheduleChatBlockedCheck(r.sessionId);
    }
    this.publish('approval', {
      sessionId: r.sessionId,
      // NOT `id`: the envelope's own `id` is the replay cursor, and identity
      // fields are stamped last precisely so a payload cannot shadow them.
      approvalId: r.id,
      phase: e.type,
      state: r.state,
      agent: r.agent,
      // The record's own `kind` ('awaiting_input') is NOT copied: the backlog
      // route stamps the ENVELOPE kind onto that name, so carrying both would
      // mean `kind` said different things on the two shapes of the same event.
      createdAt: r.createdAt,
      // Carried on the nudge as well as the record: a client that wants to
      // raise the alert style for a destructive prompt should not have to wait
      // for the /api/approvals round trip to know it should.
      ...(r.risk ? { risk: r.risk } : {}),
      ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
      ...(r.decision ? { decision: r.decision } : {}),
      ...(r.resolvedBy ? { resolvedBy: r.resolvedBy } : {}),
      ...(typeof r.resolvedAt === 'number' ? { resolvedAt: r.resolvedAt } : {}),
      // #783 — gate-card fields so the phone can render what tool and what input.
      ...(r.kind === 'awaiting_permission' ? { kind: r.kind } : {}),
      ...(r.kind !== 'terminal_prompt' && r.toolName ? { toolName: r.toolName } : {}),
      ...(r.toolInputSummary ? { toolInputSummary: r.toolInputSummary } : {}),
      // Next to the summary it annotates, so a card built from the nudge shows it too.
      ...(r.kind === 'awaiting_permission' && r.newPackages ? { newPackages: r.newPackages } : {}),
      // The agent's own terminal dialog: the kind and nothing else. The nudge
      // carries no content; the capability-aware list is where the dialog is.
      ...(r.kind === 'terminal_prompt' ? { kind: r.kind } : {}),
    });
  }

  // --- fleet-wide event tee -----------------------------------------------

  /**
   * Record an attention event, then fan it out to EVERY connected client —
   * pane streams (whatever session they watch) and `/api/events` subscribers
   * alike. The wire payload flattens the event so the frontend sees
   * `{id, epoch, sessionId, ...event}`.
   *
   * Recording happens FIRST and unconditionally. That is the whole point of
   * #598: an approval raised while nobody was connected used to evaporate,
   * because a fan-out over an empty client set is a no-op. Now it lands in the
   * log and the next connect replays it.
   */
  private broadcastEvent(kind: 'critical' | 'notify', payload: { sessionId: string; event?: unknown }): void {
    if (!payload || typeof payload !== 'object') return;
    // #1402 — the same gate `emitAgentLiveness` takes, and for the same reason.
    // `DaemonSessionManager` re-emits `session:critical` / `session:notification`
    // for EVERY pty, the brain included, and this fan-out is not keyed by pane:
    // it writes to every open stream and records the entry in the replayable
    // `attentionLog` that `/api/events` serves. So a brain pane's events reached
    // every paired phone carrying both the pane id AND pane-authored content —
    // the critical detector's `matchedLine`, an OSC 9/777 title and body. That
    // is the channel through which a device learns the id the per-pane routes
    // (#1401) now refuse; refusing it there while handing out fresh ids here
    // closed the door and left the sign up. It has to be refused at the
    // producer: the log behind `/api/events` is shared and its backlog route
    // takes no principal, so a delivery-side filter would still leave brain
    // content in the replay window.
    //
    // FLAT, like the liveness gate: the desk drives the brain over RPC, not this
    // fan-out, and the pane is absent from `/api/sessions` anyway. A BRAIN
    // filter, not `readableSession`'s brain-or-unknown one: an id the manager no
    // longer knows is a pane that closed while its event was in flight, and
    // dropping those would lose real signals.
    const named = this.deps.sessionManager.getSession(payload.sessionId);
    if (isBrainPty({ id: payload.sessionId, env: named?.meta.env })) return;
    const event = payload.event && typeof payload.event === 'object' ? (payload.event as Record<string, unknown>) : {};
    const entry = this.publish(kind, { sessionId: payload.sessionId, ...event });

    // BACK-COMPAT (remove after one release): attention still rides the pane
    // streams so a cached PWA frontend that predates `/api/events` keeps
    // working. The extra `id`/`epoch` fields are ignored by old clients; new
    // ones dedup on them, so the double delivery is harmless.
    //
    // Approvals deliberately do NOT get this second copy: no frontend older
    // than the approval channel can act on one, so it would be pure noise on
    // every pane stream.
    const body = this.attentionWireBody(entry);
    for (const client of this.clients) {
      try {
        writeSse(client.res, kind, body);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  /**
   * Record one event in the replay window and fan it out to `/api/events`.
   *
   * Every kind shares ONE id space and ONE log: a client's cursor is a single
   * number, so an approval and a notification cannot be interleaved in a way
   * that makes a resume ambiguous.
   */
  private publish(kind: EventKind, payload: Record<string, unknown>): AttentionEntry {
    if (kind === 'channel.mention') this.coalesceChannelMention(payload['channelId']);
    const entry: AttentionEntry = {
      id: ++this.attentionSeq,
      at: this.now(),
      kind,
      tier: tierFor(kind, payload),
      payload,
    };
    this.attentionLog.push(entry);
    this.evictAttention();

    const body = this.attentionWireBody(entry);
    for (const client of this.eventClients) {
      try {
        writeSse(client.res, kind, body, this.sseId(entry.id));
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
    return entry;
  }

  /**
   * #782 — push a transcript nudge to the device(s) watching this pane, WITHOUT
   * recording it. Recording the nudge would land it in `attentionLog`, where a
   * busy pane's ~1Hz nudges would evict a pending approval; the phone then
   * replays the trimmed log on reconnect, re-derives the badge, and finds no
   * pending event — the badge clears while a human is still being waited on
   * (CRITICAL 3). Same `/api/events` SSE connection, auth and replay; this just
   * bypasses the log and `attentionSeq`, so a nudge is a live signal only and
   * never part of the replayed backlog.
   *
   * Coalesced per pane (`TRANSCRIPT_NUDGE_COALESCE_MS`): a turn fires several
   * hook signals in quick succession and the phone refetches on each nudge, so
   * collapsing the burst into one fetch is pure win. Delivered ONLY to devices
   * that opened this pane's turn view — a device that never queried the pane
   * never asked to hear about it. The nudge carries no payload on purpose: the
   * phone calls `delta()` and lets the cursor checks (fileSize/boundary)
   * decide whether to append or re-snapshot, instead of the server guessing.
   */
  /**
   * SSE `chat.queue`: a daemon queue item changed state. Live-only like
   * `chat.blocked`, and only to the item's owner among the pane's watchers.
   * `/turns` `chat.queue[]` stays the authoritative state.
   */
  emitChatQueue(event: ChatQueueEvent): void {
    if (!this.server || this.opts?.allowTranscript !== true) return;
    const body = JSON.stringify({ sessionId: event.sessionId, clientMessageId: event.clientMessageId, state: event.state,
      ...(event.reason ? { reason: event.reason } : {}), ...(event.deliver ? { deliver: event.deliver } : {}),
      ...(event.holdReason ? { holdReason: event.holdReason } : {}), at: event.at });
    this.deliverChatEvent(event.sessionId, () => ({ event: 'chat.queue', body }), (principal) => chatOwner(principal) === event.owner);
  }

  /** SSE `chat.cancel`: a cancel's progress changed. Live-only, only to its owner among the pane's watchers. */
  emitChatCancel(event: ChatCancelEvent): void {
    if (!this.server || this.opts?.allowTranscript !== true) return;
    const body = cancelEventBody(event);
    this.deliverChatEvent(event.sessionId, () => ({ event: 'chat.cancel', body }), (principal) => chatOwner(principal) === event.owner);
  }

  /** A web or phone client streams this pane (or is opening one) or watches its turns. */
  hasPaneViewer(sessionId: string): boolean {
    for (const client of this.clients) if (client.sessionId === sessionId) return true;
    for (const client of this.pendingStreams) if (client.sessionId === sessionId) return true;
    return (this.transcriptWatchers.get(sessionId)?.size ?? 0) > 0;
  }

  emitTranscriptNudge(sessionId: string): void {
    if (this.eventClients.size === 0) return;
    // N3 — a new transcript row can open or close an OpenCode dialog.
    this.scheduleChatBlockedCheck(sessionId);
    // 1s coalescing per pane. The FIRST nudge of a burst arms the timer; later
    // ones in the same window are dropped on purpose (a refetch is already
    // pending, and the cursor checks on that refetch subsume later writes).
    if (this.transcriptNudgeTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.transcriptNudgeTimers.delete(sessionId);
      this.deliverTranscriptNudge(sessionId);
    }, TRANSCRIPT_NUDGE_COALESCE_MS);
    timer.unref?.();
    this.transcriptNudgeTimers.set(sessionId, timer);
  }

  private deliverTranscriptNudge(sessionId: string): void {
    const watchers = this.transcriptWatchers.get(sessionId);
    if (!watchers || watchers.size === 0) return;
    // A device watching the Moa pane keeps its watcher entry after Moa is
    // withdrawn; from then on it is a brain pane like any other.
    const managed = this.deps.sessionManager.getSession(sessionId);
    if (managed && isBrainPty({ id: sessionId, env: managed.meta.env }) && !this.moaSession(sessionId)) return;
    const body = JSON.stringify({ sessionId });
    for (const client of this.eventClients) {
      if (!watchers.has(this.watcherKey(client.principal))) continue;
      try {
        writeSse(client.res, 'transcript.nudge', body);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  /**
   * Push one liveness state to the device(s) watching this pane, WITHOUT
   * recording it — the same three rules the transcript nudge established, for
   * the same reasons:
   *
   *   - NON-RECORDING. A busy pane raises one of these per tool call; through
   *     `attentionLog` they would evict a pending approval from the replay
   *     window, and a phone reconnecting would re-derive its badge from a log
   *     that no longer holds the approval it is waiting on (#782 CRITICAL 3).
   *     Liveness is a live signal by nature: a header state from before the
   *     reconnect is worthless, so there is nothing to replay anyway.
   *   - COALESCED per pane, keeping the newest state (see the constant).
   *   - WATCHERS ONLY on the FLEET stream (`/api/events`). A device that never
   *     opened this pane's turn view has no header to feed there, and its
   *     fleet-wide channel should not carry another pane's per-tool-call
   *     traffic. The per-pane stream is the other half (#1315): a client of
   *     `/api/stream?session=<id>` gets this pane's state unconditionally,
   *     minus `tool`, because it asked for that one pane by name. See
   *     `deliverPaneLiveness`.
   *
   * Terminal states (`isTerminalLiveness`) flush immediately and cancel any
   * open window, so "waiting for you" never queues behind a stale tool name.
   */
  emitAgentLiveness(body: AgentLivenessBody): void {
    const { sessionId } = body;
    // Record BEFORE the no-subscribers bail and before coalescing: the list
    // snapshot must be right for a phone that polls `/api/sessions` without
    // ever holding an SSE stream open, and it wants the newest state, not the
    // one a coalescing window happened to deliver.
    //
    // Gated on a session the daemon actually has. `sessionId` arrives from the
    // hook pipe, which is not a trusted producer — a pane can write anything
    // into it — and an ungated `set` would let a loop of invented ids grow this
    // map for the daemon's life. A pane the manager does not know is also a
    // pane `listSessions` would never render.
    if (this.deps.sessionManager.getSession(sessionId)) {
      this.recordLiveness(sessionId, body.state, body.at);
    }
    // #1315 — past this line the id arms a per-pane coalescing timer and ends
    // up on a wire, so it has to name a pane a phone may be told about. It used
    // to be inert on its own: an invented id could hold no watcher, so delivery
    // found nobody. With the pane stream as a second sink that is no longer
    // true, and `this.clients` is not keyed by pane — one open stream for pane A
    // would otherwise let an id off the untrusted hook pipe reach
    // `pendingLiveness`/`livenessTimers`, the same growth `recordLiveness` above
    // is gated against. Same gate as the transcript routes, so the orchestrator
    // brain's pane is refused here too.
    if (!this.readableSession(sessionId)) return;
    // N3 — `awaiting_input` and its end are blocked-state transitions.
    this.scheduleChatBlockedCheck(sessionId);
    // Both sinks, not just the fleet one (#1315): a phone on the terminal face
    // holds a pane stream and no `/api/events` connection at all, and bailing on
    // `eventClients` alone left it with nothing to render.
    if (this.eventClients.size === 0 && this.clients.size === 0) return;
    if (isTerminalLiveness(body.state)) {
      const timer = this.livenessTimers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        this.livenessTimers.delete(sessionId);
      }
      this.pendingLiveness.delete(sessionId);
      this.deliverLiveness(body);
      return;
    }
    // Busy states: keep the newest and let the open window deliver it. Assigning
    // before the timer check is what makes this last-write-wins rather than
    // first-write-wins.
    this.pendingLiveness.set(sessionId, body);
    if (this.livenessTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.livenessTimers.delete(sessionId);
      const pending = this.pendingLiveness.get(sessionId);
      if (!pending) return;
      this.pendingLiveness.delete(sessionId);
      this.deliverLiveness(pending);
    }, AGENT_LIVENESS_COALESCE_MS);
    timer.unref?.();
    this.livenessTimers.set(sessionId, timer);
  }

  /**
   * Write one pane's liveness into the `/api/sessions` snapshot, if the payload
   * can be believed.
   *
   * `at` is a number off the hook pipe, and the list renders elapsed time from
   * it, so three cases have to be handled before it is stored — all of them
   * producing a row that reads as an agent working since a time that never
   * happened:
   *
   *   - NOT A FINITE NUMBER (absent, NaN, a string that slipped the type).
   *     Refused outright: there is no sensible stand-in, and the previous entry
   *     is at least true.
   *   - IN THE FUTURE. Clamped to now, which is the earliest moment the state
   *     can actually have been observed. A clock skewed an hour forward would
   *     otherwise pin a row at "0s" forever, and — worse — outlive the staleness
   *     cutoff no matter how long the agent has been dead.
   *   - OLDER THAN WHAT IS STORED. Dropped. Hook delivery is not ordered (the
   *     pipe coalesces, retries, and interleaves panes), so an `idle` that
   *     arrives after a later `busy` must not resurrect the earlier state.
   */
  private recordLiveness(sessionId: string, state: AgentLivenessState, at: number): void {
    if (!Number.isFinite(at)) return;
    const stamped = Math.min(at, this.now());
    const previous = this.latestLiveness.get(sessionId);
    if (previous && previous.at > stamped) return;
    this.latestLiveness.set(sessionId, { state, at: stamped });
  }

  /**
   * Tell every connected device the gate was armed or disarmed.
   *
   * NOT recorded, for the opposite reason to the liveness event: this is rare
   * (a human presses it) but it is also pure STATE, and the authoritative copy
   * is one `/api/config` call away. A replayed transition would be a second
   * source of truth that can disagree with that call after a reconnect, so the
   * push is live-only and a reconnecting client re-reads config as it already
   * does on every start.
   *
   * Unlike liveness this reaches every client, not just watchers: the gate is
   * daemon-wide, not per-pane.
   */
  private broadcastGateState(gateEnabled: boolean): void {
    const body = JSON.stringify({ gateEnabled });
    for (const client of this.eventClients) {
      try {
        writeSse(client.res, 'gate.state', body);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  private deliverLiveness(body: AgentLivenessBody): void {
    const watchers = this.transcriptWatchers.get(body.sessionId);
    if (watchers && watchers.size > 0) {
      const wire = JSON.stringify(body);
      for (const client of this.eventClients) {
        if (!watchers.has(this.watcherKey(client.principal))) continue;
        try {
          writeSse(client.res, 'agent.liveness', wire);
        } catch {
          /* client stream broken — its own 'close' handler cleans up */
        }
      }
    }
    this.deliverPaneLiveness(body);
  }

  /**
   * #1315 — the same liveness state, on the pane stream the terminal face is
   * already holding open.
   *
   * The fleet copy above reaches a device only after it has read that pane's
   * `/api/sessions/:id/turns`, which is itself 403 without `--allow-transcript`.
   * A phone that only ever opens the terminal mirror therefore never saw a
   * liveness frame and had to infer "is it running" from a 30 s poll plus an
   * activity window — up to ~150 s of lag on a state the daemon knew exactly.
   *
   * No new route, no new ticket, no new registry: the subscription IS the SSE
   * connection, so it ends when the socket does (`handleStream`'s `close`
   * handler removes the client from `this.clients`). That is the difference
   * from `transcriptWatchers`, which is deliberately never undone.
   *
   * Scoped to the client's OWN pane, so this reaches nobody who was not already
   * receiving that pane's raw PTY bytes on the same connection — strictly less
   * than the stream already carries.
   *
   * `tool` is withheld, exactly as `livenessSummary` withholds it from
   * `/api/sessions`: it is per-call content the pane itself chose, arriving over
   * a hook pipe that is not a trusted producer, and widening the STATE is the
   * point here while widening what the pane is typing is not. `agent` stays
   * because it is the pane's identity, which `/api/sessions` already serves in
   * its own `agent` field — this is not a second, narrower trust claim about the
   * pipe, only about which of its fields this wire needs. The body is rebuilt
   * field by field rather than deleted from, so a future field on
   * `AgentLivenessBody` is opt-in rather than leaked by default.
   *
   * Which pane a frame may name is settled in `emitAgentLiveness`, which refuses
   * an unknown id and the brain pane before a timer is ever armed.
   */
  private deliverPaneLiveness(body: AgentLivenessBody): void {
    if (this.clients.size === 0) return;
    const wire = JSON.stringify({
      sessionId: body.sessionId,
      state: body.state,
      agent: body.agent,
      at: body.at,
      // Contract v-next item 1, narrowed like `tool`: the provider's message
      // is transcript-grade text this stream's grant does not cover.
      ...(body.failure ? { failure: withoutMessage(body.failure) } : {}),
    });
    for (const client of this.clients) {
      if (client.sessionId !== body.sessionId) continue;
      try {
        writeSse(client.res, 'agent.liveness', wire);
      } catch {
        /* client stream broken — its own 'close' handler cleans up */
      }
    }
  }

  /** Stable key for a principal in `transcriptWatchers`. */
  private watcherKey(principal: WebPrincipal): string {
    return principal.kind === 'operator' ? 'operator' : principal.deviceId;
  }

  /**
   * Record that this principal opened the pane's turn view, so the non-recording
   * nudge reaches it. Called from `handleSessionTurns` on every successful read;
   * idempotent, and intentionally never undone — a device that stops reading the
   * pane simply has no SSE open, and a dangling entry is a cheap no-op on the
   * next nudge (the `eventClients` loop finds no matching client).
   */
  private noteTranscriptWatcher(sessionId: string, principal: WebPrincipal): void {
    const key = this.watcherKey(principal);
    let set = this.transcriptWatchers.get(sessionId);
    if (!set) {
      set = new Set();
      this.transcriptWatchers.set(sessionId, set);
    }
    set.add(key);
  }

  /** Drop entries past the cap (oldest first) and anything past the TTL. */
  private evictAttention(): void {
    if (this.attentionLog.length > ATTENTION_CAP) {
      this.markAttentionLost(this.attentionLog.splice(0, this.attentionLog.length - ATTENTION_CAP));
    }
    const cutoff = this.now() - ATTENTION_TTL_MS;
    // Entries are appended in time order, so the expired ones are a prefix.
    let drop = 0;
    while (drop < this.attentionLog.length && this.attentionLog[drop].at < cutoff) drop += 1;
    if (drop > 0) this.markAttentionLost(this.attentionLog.splice(0, drop));
  }

  private markAttentionLost(dropped: AttentionEntry[]): void {
    for (const e of dropped) this.attentionLostThrough = Math.max(this.attentionLostThrough, e.id);
  }

  /**
   * Phone channel Inbox (§9) — make room for a new `channel.mention`. The
   * channel's previous mention is superseded, not lost: the new one carries the
   * same instruction (refetch that channel), so removing it moves no watermark.
   * Past ATTENTION_MENTION_CAP the oldest other-channel mention is genuinely
   * dropped, so it does move the watermark — a client behind it gets `reset`
   * (refetch `/api/channels`, whose seat unread is durable) instead of a silent
   * hole. Either way approvals are never the entries that make room.
   */
  private coalesceChannelMention(channelId: unknown): void {
    this.attentionLog = this.attentionLog.filter(
      (e) => e.kind !== 'channel.mention' || e.payload['channelId'] !== channelId,
    );
    const mentions = this.attentionLog.filter((e) => e.kind === 'channel.mention');
    const excess = mentions.length - (ATTENTION_MENTION_CAP - 1);
    if (excess <= 0) return;
    const dropped = new Set(mentions.slice(0, excess));
    this.markAttentionLost([...dropped]);
    this.attentionLog = this.attentionLog.filter((e) => !dropped.has(e));
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /**
   * Drop rate-limit entries for sessions that no longer exist.
   *
   * Called only when the map outgrows its cap, so the common case costs
   * nothing. Forgetting a live session's entry would be harmless anyway — it
   * grants one extra resize — which is why this can be lazy rather than wired
   * into session teardown.
   */
  private sweepResizeTracking(): void {
    const live = new Set(this.deps.sessionManager.listLiveSessions().map((s) => s.id));
    for (const id of this.lastResizeAt.keys()) {
      if (!live.has(id)) this.lastResizeAt.delete(id);
    }
  }

  /** The exact JSON one attention event carries on the wire, live or replayed. */
  private attentionWireBody(entry: AttentionEntry): string {
    // Identity fields — and `tier`, which is the server's judgement, not the
    // pane's — go LAST so pane-supplied payload data can never shadow them.
    return JSON.stringify({ ...entry.payload, tier: entry.tier, id: entry.id, epoch: this.attentionEpoch });
  }

  /** SSE `id:` value — epoch-qualified so a stale cursor is detectable. */
  private sseId(id: number): string {
    return `${this.attentionEpoch}:${id}`;
  }

  /** Highest id ever issued (NOT the log's head — the log evicts, ids do not). */
  private headId(): number {
    return this.attentionSeq;
  }

  /**
   * Parse an `epoch:id` cursor. A UUID contains no colon, but split on the LAST
   * one anyway so a future epoch format cannot silently mis-parse.
   */
  private parseCursor(raw: string | undefined | null): AttentionCursor | null {
    if (typeof raw !== 'string') return null;
    const value = raw.trim();
    const cut = value.lastIndexOf(':');
    if (cut <= 0) return null;
    const epoch = value.slice(0, cut);
    const id = Number(value.slice(cut + 1));
    if (!epoch || !Number.isFinite(id) || id < 0) return null;
    return { epoch, id: Math.floor(id) };
  }

  /**
   * Everything a cursor has not seen yet. A cursor from another epoch (or none
   * at all) cannot be positioned in this id space, so the caller is told to
   * resync and handed the whole current window.
   *
   * A MATCHING epoch is not on its own enough, and that was the gap. The log
   * evicts — 100 entries, 30 minutes — while ids never rewind, so a cursor can
   * be perfectly valid and still sit below everything still held. Answering
   * `reset:false` there hands back the retained tail and lets the client treat
   * it as contiguous with what it last saw: the events in between are gone, the
   * client is never told, and on a phone that reconnects after a long sleep
   * that silently swallows the attention events this whole channel exists to
   * deliver. `reset` is the only signal that continuity broke, so it has to
   * fire whenever it did — not only when the epoch changed.
   */
  private replayFrom(cursor: AttentionCursor | null): { reset: boolean; entries: AttentionEntry[] } {
    this.evictAttention();
    if (!cursor || cursor.epoch !== this.attentionEpoch) {
      return { reset: true, entries: this.attentionLog.slice() };
    }
    // Continuity survives only if nothing after the cursor was lost. With pure
    // prefix eviction this is the old "the cursor's NEXT id is still held" test
    // (lostThrough = oldest - 1, or headId once the log is empty); the explicit
    // watermark also stays right when a superseded mention left the middle.
    const gap = cursor.id < this.attentionLostThrough;
    // A cursor above every id we ever issued cannot be positioned either; it did
    // not come from us in this epoch.
    if (gap || cursor.id > this.headId()) {
      return { reset: true, entries: this.attentionLog.slice() };
    }
    return { reset: false, entries: this.attentionLog.filter((e) => e.id > cursor.id) };
  }

  /**
   * `GET /api/events` (SSE) — the durable attention channel.
   *
   * Unlike the pane streams this one is opened ONCE per page and never
   * torn down on a pane switch, which is what makes replay meaningful: the
   * browser resends `Last-Event-ID` on every automatic reconnect, so a phone
   * that lost signal picks up exactly where it stopped.
   */
  private handleEventStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    principal: WebPrincipal,
  ): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...this.securityHeaders(),
    });
    // Send the headers and a first byte now. Node holds the headers until the
    // first body write, and a reconnect with nothing to replay would otherwise
    // write nothing until the first heartbeat (25 s): the phone treats the
    // stream as open only once the 200 arrives, so it sat "not connected".
    res.flushHeaders();
    res.write(': open\n\n');

    // EventSource's own resume header wins; `?since=` covers a page RELOAD,
    // where the browser starts a fresh EventSource with no memory of the id.
    const lastEventId = req.headers['last-event-id'];
    const cursor =
      this.parseCursor(typeof lastEventId === 'string' ? lastEventId : null) ??
      this.parseCursor(url.searchParams.get('since'));

    const { reset, entries } = this.replayFrom(cursor);
    if (reset) {
      // Say so BEFORE the backlog: the client renders a summary for a resync
      // instead of a burst of banners for events it may already have acted on.
      writeSse(res, 'reset', JSON.stringify({ epoch: this.attentionEpoch, headId: this.headId() }));
    }
    for (const entry of entries) {
      try {
        writeSse(res, entry.kind, this.attentionWireBody(entry), this.sseId(entry.id));
      } catch {
        /* client vanished mid-replay — its own 'close' handler cleans up */
        return;
      }
    }

    const detach = startSseHeartbeat(res);
    const client: EventClient = { res, detach, principal, caps: clientCaps(req) };
    this.eventClients.add(client);
    if (principal.kind === 'device') this.presence.update();

    onSseClose(res, () => {
      detach();
      this.eventClients.delete(client);
      if (principal.kind === 'device') this.presence.update();
    });
  }

  /**
   * `GET /api/events` (JSON) — the same window as a plain fetch, for a client
   * that wants the backlog up front (or has no EventSource at all, e.g. the
   * native app). Bearer-only: a non-SSE route never accepts `?token=`.
   */
  private handleEventBacklog(res: http.ServerResponse, url: URL): void {
    const cursor = this.parseCursor(url.searchParams.get('since'));
    const { reset, entries } = this.replayFrom(cursor);
    return this.json(res, 200, {
      epoch: this.attentionEpoch,
      headId: this.headId(),
      reset,
      // Identity fields go LAST so pane-supplied payload data can never shadow them.
      events: entries.map((e) => ({ ...e.payload, tier: e.tier, id: e.id, kind: e.kind, at: e.at })),
    });
  }

  // --- pairing ------------------------------------------------------------

  /** Mint a fresh single-use pairing code with a bounded lifetime + attempts. */
  private generatePairCode(): void {
    const bytes = crypto.randomBytes(PAIR_CODE_LEN);
    let code = '';
    for (let i = 0; i < PAIR_CODE_LEN; i++) {
      code += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
    }
    this.pairCode = code;
    this.pairExpiresAt = Date.now() + PAIR_TTL_MS;
    this.pairAttempts = PAIR_MAX_ATTEMPTS;
    this.pairGeneration += 1;
    // The workspace-create grant belongs to the ONE code pairStart returned:
    // a refreshed or lazily re-minted code may be read off the GUI's phone card,
    // so it never inherits it. startPairing sets it again after minting.
    this.pendingDeviceCanCreateWorkspace = false;
    // Deliberately does NOT clear `pendingDeviceName`. A replacement minted
    // after a burned attempt budget is still the same operator pairing the same
    // device, so the name has to survive it — see the test that burns five
    // attempts and expects the mint to carry the original name. The name is
    // consumed on REDEMPTION instead (burnPairCode), which is the moment it
    // actually became a device.
    this.pairRegeneratedAt = Date.now();
  }

  /**
   * Exchange a pairing code for THIS DEVICE'S OWN credential. Correct code →
   * `{deviceId, deviceSecret, token}` and the code is immediately invalidated
   * (single use). Wrong/expired → 403; a wrong code decrements the attempt
   * budget and burns the code when it hits zero.
   *
   * Before M3 this handed back the server-wide bearer token, which meant every
   * paired device shared one secret and losing a phone meant rotating everyone.
   * The wire keeps a `token` field carrying the composed `deviceId.secret`
   * because that is the string the client presents as its Bearer — one value to
   * store, and the pairing screen keeps working unchanged — but it is now a
   * per-device credential, not the operator's.
   */
  private async handlePair(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const supplied = (url.searchParams.get('code') ?? '').trim().toUpperCase();

    if (!this.pairCode || Date.now() > this.pairExpiresAt) {
      // A burned or expired code used to be gone until the next `start()`,
      // which turned "5 wrong guesses" into a permanent pairing outage. Mint a
      // fresh one instead — rate-limited so this cannot be spun as an oracle —
      // and let the operator read it from `daemon.web.status` / the GUI popover.
      this.pairCode = '';
      if (Date.now() - this.pairRegeneratedAt >= PAIR_REGEN_COOLDOWN_MS) {
        this.generatePairCode();
      }
      return this.json(res, 403, { error: 'expired' });
    }
    if (this.pairAttempts <= 0) {
      this.pairCode = '';
      if (Date.now() - this.pairRegeneratedAt >= PAIR_REGEN_COOLDOWN_MS) {
        this.generatePairCode();
      }
      return this.json(res, 403, { error: 'too many attempts' });
    }

    if (!timingSafeEquals(supplied, this.pairCode)) {
      this.pairAttempts -= 1;
      if (this.pairAttempts <= 0) this.pairCode = '';
      return this.json(res, 403, {
        error: 'invalid code',
        attemptsLeft: Math.max(0, this.pairAttempts),
      });
    }

    // The code is right. Now the transport: a device credential is durable and
    // never expires, so it must not be handed over in the clear to something
    // off-machine. Checked HERE and not only at pairStart because the operator
    // may have restarted the server with `--expose` since the code was minted.
    // The code is NOT burned — the operator should be able to fix the transport
    // and use the code they already read out, and a refusal reveals nothing.
    const refusal = this.mintRefusal();
    if (refusal) return this.json(res, 403, { error: 'insecure-transport', detail: refusal });

    const devices = this.deps.devices;
    if (!devices) {
      // No identity core wired (a daemon that failed to build one). Fail
      // closed: the shared operator token is not revocable per device, and a
      // remote pairing (an SSH-added PC) would hold it for good. 503 because
      // this is the server's condition, not the caller's. The code is NOT
      // burned, for the same reason as the transport refusal above.
      this.deps.log('error', '[web] pairing refused — no device store on this server');
      return this.json(res, 503, {
        error: 'pairing-unavailable',
        detail: 'this server has no device roster, so it cannot issue a revocable credential',
      });
    }

    // Claim the slot BEFORE the await: the mint is async, and in that window
    // a second redemption of the same code, or the other card starting a
    // new pairing, must not see (or burn) this one. Everything the device is
    // minted with is read now, from the pairing this code belonged to.
    const claimed = {
      code: this.pairCode,
      expiresAt: this.pairExpiresAt,
      attempts: this.pairAttempts,
      name: this.pendingDeviceName,
      allowInput: this.pendingDeviceAllowInput,
      canCreateWorkspace: this.pendingDeviceCanCreateWorkspace,
      flow: this.pendingPairFlow,
      kind: this.redeemingDeviceKind(req),
    };
    this.burnPairCode();
    const claimedGeneration = this.pairGeneration;

    let minted: { deviceId: string; deviceSecret: string };
    try {
      minted = await devices.mint({
        name: claimed.name, allowInput: claimed.allowInput, kind: claimed.kind,
        ...(claimed.canCreateWorkspace ? { canCreateWorkspace: true } : {}),
      });
    } catch (err) {
      // The roster could not be persisted. Do NOT fall back to the shared
      // token: a credential the daemon cannot remember is one the operator
      // can never revoke. Give the code back so the operator can retry —
      // unless the slot has moved on since, in which case the newer pairing
      // stays exactly as it is.
      if (this.pairGeneration === claimedGeneration && this.server) {
        this.pairCode = claimed.code;
        this.pairExpiresAt = claimed.expiresAt;
        this.pairAttempts = claimed.attempts;
        this.pendingDeviceName = claimed.name;
        this.pendingDeviceAllowInput = claimed.allowInput;
        this.pendingDeviceCanCreateWorkspace = claimed.canCreateWorkspace;
        this.pendingPairFlow = claimed.flow;
        this.pairGeneration += 1;
      }
      this.deps.log('error', `[web] device mint failed: ${errMsg(err)}`);
      return this.json(res, 500, { error: 'pairing failed' });
    }

    // Success: the code was consumed when it was claimed above.
    return this.json(res, 200, {
      deviceId: minted.deviceId,
      deviceSecret: minted.deviceSecret,
      token: `${minted.deviceId}${DEVICE_CREDENTIAL_SEP}${minted.deviceSecret}`,
    });
  }

  /**
   * What the redeeming device is, for the roster icon only.
   *
   * The desktop client says so in a header. Without one, a code minted by the
   * phone card was redeemed by what the operator called a phone (the web page
   * or the phone app, neither of which sends the header); anything else is
   * `unknown`. Never read by an authorization decision — the header is
   * caller-written and only picks an icon.
   */
  private redeemingDeviceKind(req: http.IncomingMessage): DeviceKind {
    const claimed = normalizeDeviceKind(req.headers[DEVICE_KIND_HEADER]);
    if (claimed !== 'unknown') return claimed;
    return this.pendingPairFlow === 'phone' ? 'phone' : 'unknown';
  }

  /** Consume the active pairing code (single use) and its pending name. */
  private burnPairCode(): void {
    this.pairCode = '';
    this.pairExpiresAt = 0;
    this.pairAttempts = 0;
    this.pairGeneration += 1;
    this.pendingDeviceName = undefined;
    this.pendingPairFlow = undefined;
    // Back to the server's default rather than to `false`: a redeemed code
    // must not leave the NEXT device on this host worse off than the first.
    this.pendingDeviceAllowInput = this.defaultPendingGrant();
    this.pendingDeviceCanCreateWorkspace = false;
  }

  // --- helpers ------------------------------------------------------------

  /** Per-guest post/read budgets (guestBotRoutes.ts). */
  private readonly guestLimiter = new GuestRateLimiter();

  /**
   * What the owner's Bots page shows about the gates a guest must pass
   * (everything but the owner's own switch, which the store holds).
   */
  guestGates(): Omit<GuestBotGates, 'enabled'> {
    const running = !!this.server && !!this.opts;
    return {
      serverRunning: running,
      transcript: running && this.opts?.allowTranscript === true,
      input: running && this.opts?.allowInput === true,
      secureTransport: running && this.mintRefusal() === null,
    };
  }

  /** Forget a revoked guest's budgets. */
  forgetGuest(guestId: string): void {
    this.guestLimiter.forget(guestId);
  }

  /**
   * `/api/guest/*` — a guest credential and nothing else. Never a fallthrough:
   * every answer comes from guestRouteResponse.
   */
  private handleGuest(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string): void {
    res.setHeader('Cache-Control', 'no-store');
    void guestRouteResponse({
      method: req.method ?? 'GET',
      pathname: p,
      query: url.searchParams,
      bearer: bearerOf(req),
      hasOrigin: req.headers['origin'] !== undefined,
      readBody: () => readGuestBody(req),
      gates: {
        transcript: this.opts?.allowTranscript === true,
        input: this.opts?.allowInput === true,
        transportRefusal: this.mintRefusal(),
      },
      guests: this.deps.guests,
      desktop: this.availableDesktop(),
      limiter: this.guestLimiter,
      log: (level, msg) => this.deps.log(level, msg),
    }).then((r) => {
      if (res.headersSent || res.destroyed) return;
      this.json(res, r.status, r.body, r.headers);
      // A body the route never read (a refusal before it) is drained.
      req.resume();
    }).catch((err: unknown) => this.failRequest(res, err));
  }

  /**
   * `/api/a2a/*` — accepts a PEER credential and nothing else: no browser
   * (`Origin` present — server-to-server calls carry none), no operator token,
   * no device credential, no `?token=` and no stream ticket. (Every OTHER route
   * refuses a peer credential in `handle` before reaching here.)
   *
   * Fail closed: no resolver or no handler is 503, never a fallthrough.
   */
  private async handleA2a(req: http.IncomingMessage, res: http.ServerResponse, url: URL, p: string): Promise<void> {
    const bearer = bearerOf(req);
    const refuse = (status: number, error: A2aRemoteErrorCode, extra?: Record<string, unknown>): void =>
      this.json(res, status, { ok: false, error, ...extra });

    if (req.headers['origin'] !== undefined) return refuse(403, 'forbidden');
    const cred = parsePeerCredential(bearer);
    if (!cred) {
      // A malformed peer credential is a failed peer login (401). Any OTHER
      // credential is a principal that is never allowed here (403). The operator
      // check is a constant-time compare, not an authentication.
      if (looksLikePeerCredential(bearer)) return refuse(401, 'unauthorized');
      const otherCredential =
        (bearer !== null && !!this.token && timingSafeEquals(bearer, this.token)) ||
        (bearer !== null && bearer.indexOf(DEVICE_CREDENTIAL_SEP) > 0) ||
        url.searchParams.has('token') ||
        url.searchParams.has('ticket');
      return otherCredential ? refuse(403, 'forbidden') : refuse(401, 'unauthorized');
    }

    const peers = this.deps.peers;
    if (!peers) return refuse(503, 'unavailable');
    let result: Awaited<ReturnType<WebPeerResolver['resolve']>>;
    try {
      result = await peers.resolve(cred.peerId, cred.secret);
    } catch (err) {
      // A store that cannot answer is not an authorization.
      this.deps.log('warn', `[web] peer auth failed: ${errMsg(err)}`);
      return refuse(401, 'unauthorized', { reason: 'unknown' });
    }
    if (!result.ok) return refuse(401, 'unauthorized', { reason: result.reason });
    // Bookkeeping, never fatal — whether it throws or returns a rejecting promise.
    const touchFailed = (err: unknown): void => this.deps.log('warn', `[web] peer touch failed: ${errMsg(err)}`);
    try {
      Promise.resolve(peers.touch?.(result.peerId)).catch(touchFailed);
    } catch (err) {
      touchFailed(err);
    }

    const routes = this.deps.a2a;
    if (!routes) return refuse(503, 'unavailable');
    try {
      await routes.handle(req, res, url, p, { peerId: result.peerId, hostId: result.hostId, name: result.name });
    } catch (err) {
      this.deps.log('warn', `[web] a2a handler threw: ${errMsg(err)}`);
      if (!res.headersSent) return refuse(500, 'unavailable');
      // Mid-response: the body is already partial, so end the exchange.
      res.destroy();
    }
  }

  /**
   * Authenticate an `/api/*` request. Two credential forms, one gate:
   *
   *   `Bearer <token>`             the OPERATOR (CLI, GUI, `--status` URLs)
   *   `Bearer <deviceId>.<secret>` a paired DEVICE
   *
   * The operator token is tried first and always timing-safe, so a device
   * credential that happens to contain a dot cannot be probed against it.
   * Device lookup is BY ID — the store compares one hash, never a linear scan
   * over the roster (§2).
   *
   * `allowQuery` is true ONLY for the two SSE routes, which must accept
   * `?token=` because EventSource cannot set headers. That exception is for the
   * OPERATOR TOKEN ALONE: a device secret is durable with no fixed end, and a
   * query string is the one place a credential is guaranteed to be written down
   * (history, proxy logs, Referer). So a device credential presented in the
   * query authenticates nothing, on any route.
   *
   * A request with no usable credential at all may still be the operator by
   * the trusted proxy's word (authenticateViaProxy), never one whose
   * credential failed.
   */
  private async authenticate(req: http.IncomingMessage, url: URL, allowQuery: boolean): Promise<AuthOutcome> {
    if (!this.token) return { ok: false, reason: 'unknown' };
    const header = req.headers['authorization'];
    const fromHeader =
      typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
    const fromQuery = allowQuery ? url.searchParams.get('token') : null;

    if (timingSafeEquals(fromHeader ?? fromQuery ?? '', this.token)) {
      return { ok: true, principal: { kind: 'operator' } };
    }

    const devices = this.deps.devices;
    // Header only — see above. `null` here is "no Bearer header at all".
    const cut = fromHeader ? fromHeader.indexOf(DEVICE_CREDENTIAL_SEP) : -1;
    if (!devices || cut <= 0) {
      // No usable header credential. On the SSE routes a device may instead
      // present a stream TICKET (B3) — the narrow, expiring capability that
      // exists precisely because EventSource cannot send a header. Checked last
      // so it can never shadow a real credential, and never on a non-SSE route.
      const viaTicket = allowQuery ? this.resolveStreamTicket(url.searchParams.get('ticket')) : null;
      if (viaTicket && viaTicket.kind === 'device') {
        this.touchDevice(viaTicket.deviceId);
        return { ok: true, principal: viaTicket };
      }
      return this.authenticateViaProxy(req, url);
    }
    const deviceId = fromHeader!.slice(0, cut);
    const secret = fromHeader!.slice(cut + 1);
    // A credential with NOTHING after the separator is malformed, and refusing
    // it here is parsing, not comparison: this branch reads only the bytes the
    // caller sent, never anything stored, so it cannot leak a stored secret's
    // length or content. The constant-time property §2 asks for lives one layer
    // down, where the store derives a fixed-length key from an input of ANY
    // length and reaches the same `timingSafeEqual` every time. Passing a
    // secret-less credential through instead would buy nothing and would hand
    // an unauthenticated caller a free KDF derivation per request.
    if (!secret) return { ok: false, reason: 'unknown' };

    let result: DeviceAuthResult;
    try {
      result = await devices.resolve(deviceId, secret);
    } catch (err) {
      // A store that cannot answer is not an authorization. Fail closed, and
      // never turn an auth failure into a 500 on the route behind it.
      this.deps.log('warn', `[web] device auth failed: ${errMsg(err)}`);
      return { ok: false, reason: 'unknown' };
    }
    if (!result.ok) return { ok: false, reason: result.reason, ...(result.cause ? { cause: result.cause } : {}) };
    this.touchDevice(result.deviceId, !SELF_REGISTRATION_ROUTES.has(url.pathname));
    return {
      ok: true,
      principal: {
        kind: 'device',
        deviceId: result.deviceId,
        ...(result.name ? { name: result.name } : {}),
        allowInput: result.allowInput,
        ...(result.canCreateWorkspace === true ? { canCreateWorkspace: true as const } : {}),
      },
    };
  }

  /**
   * The last way in: a request with no usable wmux credential that the
   * trusted proxy vouches for (trustedProxy.ts). Every other outcome is the
   * same 401 an unknown credential gets. Refusals are counted by reason and
   * never log a header value.
   */
  private authenticateViaProxy(req: http.IncomingMessage, url: URL): AuthOutcome {
    const decision = decideTrustedProxy(
      this.opts?.trustedProxy,
      {
        remoteAddress: req.socket.remoteAddress,
        rawHeaders: req.rawHeaders,
        method: req.method,
        hostHeader: req.headers.host,
        queryCredential: url.searchParams.has('token') || url.searchParams.has('ticket'),
      },
      { isOwnAddress: (ip) => this.ownAddresses.has(ip) },
    );
    if (decision.kind === 'accepted') {
      if (!this.proxyAnnounced) {
        this.proxyAnnounced = true;
        this.deps.log('info', `[web] trusted proxy: first request as ${decision.user}`);
      }
      return { ok: true, principal: { kind: 'operator', proxyUser: decision.user } };
    }
    if (decision.kind === 'refused') {
      const count = (this.proxyRefusals.get(decision.reason) ?? 0) + 1;
      this.proxyRefusals.set(decision.reason, count);
      if (count === 1) {
        this.deps.log('warn', `[web] trusted proxy: refused a request (${decision.reason}); later ones are counted in status`);
      }
    }
    return { ok: false, reason: 'unknown' };
  }

  /**
   * The desktop bridge when the first-party desktop process is attached, else
   * null. The one availability judgment: the desktop routes use it to decide
   * 503, and `/api/config` uses it to decide what to advertise.
   */
  private availableDesktop(): DesktopPhoneBridge | null {
    const desktop = this.deps.desktop?.();
    return desktop?.available ? desktop : null;
  }

  /**
   * May this caller type, spawn or close a pane, toggle the permission gate, or
   * approve a tool permission?
   *
   * These five are ONE grant and always have been — the codebase argues each of
   * them back to "it requires the same grant as typing". This is where that
   * grant is decided, so a new write route gets the whole rule by asking rather
   * than by remembering to repeat it.
   *
   * TWO gates, and the order is the security property:
   *
   *  1. `--allow-input` is the CEILING. A server started without it grants
   *     nothing to anyone, exactly as before per-device grants existed, so
   *     "I started it read-only" remains a complete answer and the CLI banner
   *     keeps meaning what it says.
   *  2. Within that, a device brings its own grant. The operator token does
   *     not: it IS the operator, and a credential the operator is holding at
   *     their own desk is not something the roster is entitled to narrow.
   */
  private mayInput(principal: WebPrincipal): boolean {
    if (this.opts?.allowInput !== true) return false;
    return principal.kind === 'operator' || principal.allowInput;
  }

  /** A principal as the bot approval routes see it: a device's grant under
   *  the ceiling and whether the roster holds one set explicitly. */
  private botApprovalsCaller(principal: WebPrincipal): BotApprovalsCaller {
    if (principal.kind === 'operator') return { kind: 'operator' };
    let explicitInputGrant = false;
    try { explicitInputGrant = this.deps.devices?.hasExplicitInputGrant?.(principal.deviceId) === true; } catch { explicitInputGrant = false; }
    return { kind: 'device', deviceId: principal.deviceId, mayInput: this.mayInput(principal), explicitInputGrant };
  }

  /** The 403 for a caller the grant above refused, worded for whichever gate said no. */
  private refuseInput(res: http.ServerResponse, principal: WebPrincipal, detail: string): void {
    const serverReadOnly = this.opts?.allowInput !== true;
    return this.json(res, 403, {
      error: serverReadOnly
        ? 'read-only: server started without --allow-input'
        : 'read-only: this device was paired without permission to type',
      detail: serverReadOnly
        ? detail
        : `${detail}. ${GRANT_HINT}`,
    });
  }

  /** Report a device's activity to the roster. Bookkeeping — never fatal. */
  private touchDevice(deviceId: string, countsAsUse = true): void {
    try {
      this.deps.devices?.touch?.(deviceId, countsAsUse);
    } catch (err) {
      this.deps.log('warn', `[web] device touch failed: ${errMsg(err)}`);
    }
    // The request opens (or extends) the device's attach window.
    this.presence.update();
  }

  /**
   * Baseline headers every response carries — the hardening a local HTTP server
   * owes the browser (the same controls Docker / VS Code / Electron apply):
   *   - frame protection, so a page on evil.com cannot iframe this authenticated
   *     terminal and redress clicks into a pane (worse with `--allow-input`);
   *   - `nosniff`, so nothing is re-interpreted as an executable type;
   *   - `no-referrer`, which also keeps the SSE URL's `?token=` (the one route
   *     that must carry it) out of any outbound Referer;
   *   - the full CSP, which used to be `frame-ancestors 'none'` alone. That was
   *     defensible only while the credential an XSS could steal expired at the
   *     next restart; M3 made credentials durable, so `script-src` pinned to the
   *     inlined bundle's hashes is now part of what makes them safe to hand out.
   *     See webCsp.ts for how the hashes are derived and why `style-src` is the
   *     one directive that is not hash-pinned.
   */
  private securityHeaders(): Record<string, string> {
    return {
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Baseline only. The full policy — script hashes and all — rides the HTML
      // response, which is the only thing that executes; #612 made that call
      // and it is the right one, because the alternative puts ~250 bytes of
      // hashes on every JSON reply, and a phone typing pays that per keystroke.
      'Content-Security-Policy': "frame-ancestors 'none'",
    };
  }

  private serveStatic(
    res: http.ServerResponse,
    body: Buffer | null,
    contentType: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    if (!body) {
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        ...this.securityHeaders(),
      });
      res.end('wmux web assets not built — run `npm run build:daemon-web`.');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      ...this.securityHeaders(),
      ...extraHeaders,
    });
    res.end(body);
  }

  private json(
    res: http.ServerResponse,
    status: number,
    obj: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      ...this.securityHeaders(),
      ...extraHeaders,
    });
    res.end(body);
  }

  private buildUrls(): string[] {
    if (!this.opts) return [];
    const { host, port } = this.opts;
    const token = this.token;
    const scheme = this.opts.tls ? 'https' : 'http';
    const suffix = `:${port}/?token=${token}`;
    // A named reachable host comes FIRST, because it is the address that
    // actually works from a phone. For `--tailscale` this names the HTTPS front;
    // for native TLS it can name the certificate's DNS host instead of an IP
    // address that fails hostname verification.
    //
    // No port: a front is named because it terminates TLS on 443. An operator
    // who fronted on another port writes it into `--allow-host` themselves and
    // it rides through verbatim.
    const named = this.advertisedHosts().map((h) =>
      this.opts?.tls
        ? `https://${urlAuthority(h)}:${port}/?token=${token}`
        : `https://${h}/?token=${token}`,
    );
    // When bound to all interfaces, enumerate concrete reachable addresses so
    // the operator can pick their tailnet IP; otherwise report the bind host.
    if (host === '0.0.0.0' || host === '::') {
      const addrs = collectIpv4();
      const urls = addrs.map((a) => `${scheme}://${a}${suffix}`);
      urls.push(`${scheme}://127.0.0.1${suffix}`);
      return [...named, ...urls];
    }
    return [...named, `${scheme}://${urlAuthority(host)}${suffix}`];
  }

  /**
   * Names the operator supplied with `--allow-host`, normalized the same way
   * the Host gate normalizes them so the two cannot disagree.
   *
   * Only the operator-supplied extras — never the loopback names and local IPs
   * the server adds for the rebinding check. With a proxy these are separately
   * fronted HTTPS addresses; with native TLS they are certificate DNS names.
   */
  private advertisedHosts(): string[] {
    return (this.opts?.allowedHosts ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
  }

  private loadAssets(): void {
    const dir = this.deps.assetsDir;
    this.terminalHtml = readIfExists(path.join(dir, 'terminal.html'));
    this.manifest = readIfExists(path.join(dir, 'manifest.webmanifest'));
    this.serviceWorker = readIfExists(path.join(dir, 'sw.js'));
    this.icon = readIfExists(path.join(dir, 'icon-512.png'));
    this.appHtml = readIfExists(path.join(dir, 'app.html'));
    this.appCsp = buildWebCsp(this.appHtml ? this.appHtml.toString('utf8') : null);
    this.appFonts = new Map();
    try {
      for (const name of fs.readdirSync(path.join(dir, 'app-assets'))) {
        if (!WEB_APP_FONT_FILE.test(name)) continue;
        const bytes = readIfExists(path.join(dir, 'app-assets', name));
        if (bytes) this.appFonts.set(name, bytes);
      }
    } catch {
      /* no /app build — `/app` answers 503 like a missing shell */
    }
    // Derived from the page we just loaded, once per start rather than per
    // request: hashing 583 KB on the way out of every response would be a real
    // cost for a header that cannot change while the process runs.
    //
    // This supersedes #612's buildHtmlCsp, which computed the same policy but
    // hashed the file's raw bytes. The HTML parser rewrites CRLF to LF before
    // the tokenizer runs, so a page built from a Windows checkout — where the
    // frontend sources carry CRLF — produced hashes matching nothing the
    // browser would compute, and every inline block was refused: a blank
    // terminal. Verified in a real browser both ways; buildWebCsp normalizes
    // first.
    this.csp = buildWebCsp(this.terminalHtml ? this.terminalHtml.toString('utf8') : null, { wasm: true });
    if (!this.terminalHtml) {
      this.deps.log('warn', `[web] terminal.html missing under ${dir} — run \`npm run build:daemon-web\``);
    }
  }
}

// === module helpers =========================================================


/**
 * One SSE frame. `id` is optional and emitted only on the attention stream —
 * the browser echoes the last one back as `Last-Event-ID` when it reconnects,
 * which is the entire replay mechanism. Pane streams stay id-less: their resume
 * story is the ring-buffer snapshot, not an id cursor.
 */
function writeSse(res: http.ServerResponse, event: string, data: string, id?: string): void {
  res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${data}\n\n`);
}

/**
 * Which workspace a pane belongs to, for the browser's session labels.
 *
 * `DaemonSession` has no workspace field — workspaces are a renderer/main
 * concept — but main stamps the identity into every pane's child env at spawn
 * (resolveSpawnEnv) and the daemon persists that env verbatim, so the answer is
 * already here. We read EXACTLY the two identity keys: the session env is the
 * pane's full resolved environment (credentials, account config dirs) and must
 * never reach a browser wholesale.
 *
 * ONLY the name is surfaced. The workspace id is deliberately NOT a fallback:
 * it is a UUID (`ws-192b59b5-…`), which tells a human nothing and is strictly
 * worse than the cwd label the frontend already falls back to.
 *
 * HONEST LIMITATION: the name is a spawn-time snapshot of the env, so panes
 * created before WMUX_WORKSPACE_NAME existed have none (the frontend shows the
 * cwd, exactly as before), and a workspace renamed after a pane spawned keeps
 * showing the old name here. We never invent a label.
 */
/**
 * A short, human name for the program a pane is running, taken from the
 * recorded command. Without it, a pane with no detected agent had nothing to be
 * called but its own cwd, which the row already prints underneath — so every
 * such row read as the same string twice and panes were indistinguishable.
 * Only the basename is surfaced: the full command line can carry arguments, and
 * arguments can carry secrets.
 */
function shellLabelOf(cmd: string | undefined): { shell?: string } {
  if (typeof cmd !== 'string' || !cmd.trim()) return {};
  // Windows program paths contain spaces as a matter of course
  // (C:\Program Files\...\pwsh.exe) and are NOT quoted when they carry no
  // arguments, so neither splitting on whitespace nor trusting quotes is enough
  // on its own: the real shells this sees arrive bare. Take the quoted span
  // when there is one, else everything up to an executable-extension boundary,
  // else the first whitespace-delimited token (the POSIX case, which has no
  // extension to anchor on).
  const trimmed = cmd.trim();
  const quoted = /^"([^"]+)"/.exec(trimmed);
  const exe = /^(.*?\.(?:exe|cmd|bat|com))(?:\s|$)/i.exec(trimmed);
  const first = quoted ? quoted[1] : exe ? exe[1] : trimmed.split(/\s+/)[0];
  const base = first.split(/[\\/]/).pop() ?? '';
  const name = base.replace(/\.(exe|cmd|bat|com)$/i, '');
  return name ? { shell: name } : {};
}

/**
 * One path segment as an id, or null if it cannot be one.
 *
 * Same discipline as the approval-id decode: a malformed percent-escape is not
 * an error to report, it is an id that by definition names nothing, and a
 * segment containing `/` was never a single segment. Returning null lets both
 * callers answer their own 404 rather than sharing a thrown error.
 */
function decodePathSegment(raw: string): string | null {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!id || id.includes('/')) return null;
  return id;
}

/** Receipt owner namespace for an HTTP principal, as `/api/input` keys its receipts. */
function chatOwner(principal: WebPrincipal): ChatOwner {
  return principal.kind === 'device' ? `device:${principal.deviceId}` : 'operator';
}

/** Same credential class and, for a device, the same device (the #1447 rule). */
function sameCaller(original: WebPrincipal, now: WebPrincipal): boolean {
  return now.kind === 'operator'
    ? original.kind === 'operator'
    : original.kind === 'device' && now.deviceId === original.deviceId;
}

/**
 * A sidebar workspace row as `/api/workspaces` carries it: the task link is
 * flattened onto the row (`ownerWorkspaceId`, `detached`, `createdAt`,
 * `nested`), present only on a fan-out task workspace; `taskSummary` only on
 * an owner row with nested tasks. `nested`, the summary and the pane placement
 * (`nestedUnder`, `requesterPaneId`) are the phone-list view from
 * `phoneTaskNesting`; the per-task state bits stay internal.
 */
function sidebarWorkspaceFields(
  row: PhoneSidebarWorkspace,
  nested: boolean | undefined,
  taskSummary: PhoneSidebarTaskSummary | undefined,
  placement: { nestedUnder: PhoneTaskNestedUnder; requesterPaneId?: string } | undefined,
  /** #3021 — a deeper task's parent task row and level, when that row is listed. */
  deep?: { parentTaskWorkspaceId: string; depth: number },
): Record<string, unknown> {
  const { task } = row;
  return {
    order: row.order,
    pinned: row.pinned,
    ...(row.color !== undefined ? { color: row.color } : {}),
    ...(row.gitBranch !== undefined ? { gitBranch: row.gitBranch } : {}),
    ...(row.gitIsWorktree !== undefined ? { gitIsWorktree: row.gitIsWorktree } : {}),
    ...(row.gitSync !== undefined ? { gitSync: row.gitSync } : {}),
    ...(row.moaHandoff !== undefined ? { moaHandoff: row.moaHandoff } : {}),
    ...(row.bots !== undefined ? { bots: row.bots } : {}),
    ...(row.openQuestions !== undefined ? { openQuestions: row.openQuestions } : {}),
    ...(taskSummary !== undefined ? { taskSummary } : {}),
    ...(task
      ? {
          ownerWorkspaceId: task.ownerWorkspaceId,
          detached: task.detached,
          ...(task.createdAt !== undefined ? { createdAt: task.createdAt } : {}),
          nested: nested === true,
          ...(nested === true && placement
            ? {
                nestedUnder: placement.nestedUnder,
                ...(placement.requesterPaneId !== undefined ? { requesterPaneId: placement.requesterPaneId } : {}),
              }
            : {}),
          ...(nested !== true && deep ? { parentTaskWorkspaceId: deep.parentTaskWorkspaceId, depth: deep.depth } : {}),
        }
      : {}),
  };
}

/** Which chat write a Moa pane check is for (see `moaWriteCleared`). */
type MoaWriteKind = 'send' | 'cancel';

/**
 * `role: "hq"` for a row of the desktop's Moa HQ workspace, nothing for any
 * other row or without a snapshot. The phone hides HQ rows by this key alone.
 */
function hqRole(sidebar: PhoneSidebarSnapshot | null, workspaceId: unknown): { role?: 'hq' } {
  return sidebar?.hqWorkspaceId !== undefined && workspaceId === sidebar.hqWorkspaceId ? { role: 'hq' } : {};
}

/** The snapshot's bot workers by workspace id, for `botWorkerField`. */
function botWorkerIndex(sidebar: PhoneSidebarSnapshot): Map<string, { botId: string; taskId?: string }> {
  return new Map((sidebar.botWorkers ?? []).map((w) => [w.workspaceId, { botId: w.botId, ...(w.taskId !== undefined ? { taskId: w.taskId } : {}) }]));
}

/** Longest one list poll spends reading workers' transcripts; the rest of the
 *  rows get theirs on a later one. */
const WORKER_STEPS_BUDGET_MS = 50;

/** What a bot's worker did, on its pane's row (`botWorker.steps`). */
interface PhoneWorkerSteps { count: number; seconds: number; last?: WorkerStep }

/**
 * `botWorker: {botId, taskId?}` on a row of a factory bot's worker workspace,
 * nothing for any other row. The desktop keeps those workspaces out of its
 * sidebar; the phone still lists them and decides how to show them by this.
 */
function botWorkerField(index: ReadonlyMap<string, { botId: string; taskId?: string }>, workspaceId: unknown): { botWorker?: { botId: string; taskId?: string } } {
  const worker = typeof workspaceId === 'string' ? index.get(workspaceId) : undefined;
  return worker ? { botWorker: worker } : {};
}

/** A pane's extracted scrollback is current while nothing was written and the geometry held. */
function scrollbackKey(managed: ManagedSession): string {
  return `${managed.meta.incarnationId ?? ''}\0${managed.ringBuffer.totalBytesWritten}\0${managed.meta.cols}x${managed.meta.rows}`;
}

/** Longest workspace name a create may set: the remote rename's own cap (RemoteWorkspaceItem). */
export const MAX_NEW_WORKSPACE_NAME_CHARS = 64;

// C0/C1 controls, DEL, the Unicode line/paragraph separators, zero-width and
// directional marks, and the bidi embedding/override/isolate characters: the
// set cleanRemoteText strips from remote display text, plus U+200B–U+200F.
// eslint-disable-next-line no-control-regex
const WORKSPACE_NAME_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * POST /api/sessions `workspaceName`: control and invisible formatting
 * characters removed (it becomes WMUX_WORKSPACE_NAME in the child's env and a
 * sidebar label), trimmed, and cut to MAX_NEW_WORKSPACE_NAME_CHARS code
 * points. Anything else is no name.
 */
export function newWorkspaceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(WORKSPACE_NAME_CONTROLS, '').trim();
  const name = Array.from(clean).slice(0, MAX_NEW_WORKSPACE_NAME_CHARS).join('').trim();
  return name || undefined;
}

/** `spawnCwd` for a session row: present only when it is a usable path. */
function spawnCwdOf(spawnCwd: string | undefined): { spawnCwd?: string } {
  return typeof spawnCwd === 'string' && spawnCwd ? { spawnCwd } : {};
}

/**
 * Whether a requested pane cwd is certainly unusable. Same `~` expansion as
 * the spawn; a relative path has no anchor a phone could mean. On Windows only
 * a drive or UNC path is checked here: a `/…` or `~` path may be meant for a
 * WSL default shell, which the spawn resolves inside the distro, so those keep
 * the spawn's own handling. Never throws.
 */
async function cwdUnusable(requested: string): Promise<boolean> {
  if (process.platform === 'win32') {
    if (requested.startsWith('/') || requested.startsWith('~')) return false;
    if (!path.win32.isAbsolute(requested) || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(requested)) return true;
  }
  const dir = expandTilde(requested);
  if (!path.isAbsolute(dir)) return true;
  try {
    if (!(await fs.promises.stat(dir)).isDirectory()) return true;
    // A shell must be able to enter it, not only see it.
    if (process.platform !== 'win32') await fs.promises.access(dir, fs.constants.X_OK);
    return false;
  } catch { return true; }
}

/**
 * The projection of an approval record that reaches a browser.
 *
 * Field-by-field on purpose, exactly like `workspaceLabelOf`: the registry is
 * daemon-internal and free to grow fields (resolved keystrokes, pane env, the
 * hook envelope it was built from), and none of those should reach the network
 * because someone added them upstream. What is here is what a human needs to
 * decide: which pane, which agent, what was asked, what was on screen, and how
 * it ended.
 *
 * `question` / `options` are AGENT-AUTHORED TEXT (extracted from the
 * AskUserQuestion tool_input), the same trust class as `screenTail`: safe to
 * transport, never safe to render unescaped, and `options` is not a closed set
 * anything security-relevant may key on — the keystroke map, not this list,
 * decides what a decision sends.
 */
/**
 * What a client declared it understands, from `X-Wmux-Client-Caps` — a
 * comma-separated token list. Unknown tokens are ignored; no header means an
 * older client.
 */
export interface ClientCaps {
  /** Understands (and can answer) a `terminal_prompt` record's dialog. */
  terminalPromptAnswer: boolean;
  /** Can decline a `terminal_prompt` dialog (`POST /api/approvals/:id/decline`). */
  terminalPromptDecline?: boolean;
  /** Set by the server, not the client: `/detail` is open to this caller (`--allow-transcript`). */
  terminalPromptDetail?: boolean;
  /** Understands `form` records and answers them through `POST /api/approvals/:id/answer`. */
  decisionV2?: boolean;
  /** Uses `POST /api/sessions/:id/chat/cancel` (no route yet). Today it only adds `chat.turn` to `/turns`. */
  chatCancel?: boolean;
  /** Uses the daemon-held chat queue: a send carrying it is queued during a turn; `/turns` adds `chat.turn` and `chat.queue`. */
  chatQueue?: boolean;
  /** Reads Moa's replies as room cards (`/api/rooms`): with the agent factory on, `/api/config` offers `moaWake` only to such a client. */
  roomsV1?: boolean;
  /**
   * Reads dialogs answered in the pane: `recentlyResolved` lists them, and a
   * `terminal_prompt` carries `settledBy`, `choiceLabel`, `choiceScope` and
   * `savedRule`. A client without it sees what it saw before.
   */
  deskAnswers?: boolean;
}

export const CLIENT_CAPS_HEADER = 'x-wmux-client-caps';
export const CLIENT_CAP_TERMINAL_PROMPT_ANSWER = 'terminal-prompt-answer';
export const CLIENT_CAP_TERMINAL_PROMPT_DECLINE = 'terminal-prompt-decline';
export const CLIENT_CAP_DECISION_V2 = 'decision-v2';
export const CLIENT_CAP_CHAT_CANCEL = 'chat-cancel';
export const CLIENT_CAP_CHAT_QUEUE = 'chat-queue';
export const CLIENT_CAP_ROOMS_V1 = 'rooms-v1';
export const CLIENT_CAP_DESK_ANSWERS = 'desk-answers';

export function clientCaps(req: http.IncomingMessage): ClientCaps {
  const raw = req.headers[CLIENT_CAPS_HEADER];
  const joined = Array.isArray(raw) ? raw.join(',') : raw ?? '';
  const tokens = new Set(joined.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean));
  return {
    terminalPromptAnswer: tokens.has(CLIENT_CAP_TERMINAL_PROMPT_ANSWER),
    terminalPromptDecline: tokens.has(CLIENT_CAP_TERMINAL_PROMPT_DECLINE),
    decisionV2: tokens.has(CLIENT_CAP_DECISION_V2),
    chatCancel: tokens.has(CLIENT_CAP_CHAT_CANCEL),
    chatQueue: tokens.has(CLIENT_CAP_CHAT_QUEUE),
    roomsV1: tokens.has(CLIENT_CAP_ROOMS_V1),
    deskAnswers: tokens.has(CLIENT_CAP_DESK_ANSWERS),
  };
}

/** Who a v2 answer receipt belongs to. */
function answerOwner(principal: WebPrincipal): string {
  return principal.kind === 'device' ? `device:${principal.deviceId}` : 'operator';
}

/** Statuses a caller may retry past: their answer receipt is released, not kept. */
const ANSWER_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([401, 403, 425, 500, 503]);

/**
 * Whether a v2 answer's outcome is one the caller may retry past (its receipt
 * is released, so the retry is checked afresh): the retryable statuses, and a
 * 409 `already-answered` — another answer to the record was in flight.
 */
function answerIsRetryable(response: AnswerReceiptResponse): boolean {
  return ANSWER_RETRYABLE_STATUSES.has(response.status)
    || (response.status === 409 && response.body['error'] === 'already-answered');
}

/** A v2 answer's registry result as the HTTP response it is journaled and replayed as. */
function decisionAnswerResponse(result: ApprovalResolveResult): AnswerReceiptResponse {
  const response = decisionAnswerOutcome(result);
  // A stepwise answer that typed some of its keys before it stopped says so,
  // whatever stopped it.
  if (!result.ok && result.effect === 'partial' && result.request?.step) {
    const { index, total, status } = result.request.step;
    return { status: response.status, body: { ...response.body, effect: 'partial', step: { index, total, status } } };
  }
  return response;
}

function decisionAnswerOutcome(result: ApprovalResolveResult): AnswerReceiptResponse {
  if (result.ok) {
    return { status: 200, body: { state: result.request.state, effect: 'complete', durable: result.durable } };
  }
  switch (result.reason) {
    case 'already-resolved':
      return { status: 409, body: { error: 'already-resolved', ...(result.resolvedBy ? { resolvedBy: result.resolvedBy } : {}), effect: 'none' } };
    case 'prompt-changed':
    case 'already-answered':
    case 'prompt-unverified':
      return { status: 409, body: { error: result.reason, effect: 'none' } };
    case 'expired':
    case 'prompt-gone':
      return { status: 410, body: { error: result.reason, ...(result.request ? { state: result.request.state } : {}), effect: 'none' } };
    case 'answer-too-soon':
      return { status: 425, body: { error: 'answer-too-soon', effect: 'none' } };
    case 'agent-unavailable':
      return { status: 503, body: { error: 'agent-unavailable', effect: 'none' } };
    case 'answer-uncertain':
      return { status: 409, body: { error: 'answer-uncertain', effect: 'uncertain' } };
    case 'answer-in-terminal':
      return { status: 501, body: { error: 'answer-in-terminal', reason: result.answerRefusal } };
    case 'needs-v2':
    case 'unsupported-agent':
      return { status: 501, body: { error: 'answer-in-terminal', reason: result.reason } };
    case 'invalid-choice':
    case 'invalid-choice-key':
      return { status: 400, body: { error: 'invalid-choice' } };
    case 'invalid-text':
      return { status: 400, body: { error: 'invalid-text', ...(result.textRefusal ? { reason: result.textRefusal } : {}) } };
    case 'not-found':
      return { status: 404, body: { error: 'not-found' } };
    case 'unauthorized':
      return { status: 401, body: { error: 'authorization-expired' } };
    case 'input-revoked':
      return { status: 403, body: { error: 'input-revoked' } };
    case 'authorization-unconfirmed':
      return { status: 503, body: { error: 'authorization-unconfirmed' } };
    default:
      // Closed on the wire: an unmapped reason is a server bug, not something
      // to hand the client verbatim.
      return { status: 500, body: { error: 'internal-error' } };
  }
}

/**
 * The `decision-v2` projection of a record: its form and fingerprint while it
 * can still be answered, and a stepwise answer's progress. Nothing for a
 * client that did not declare `decision-v2`, so every older client's bytes are
 * unchanged.
 */
function decisionV2Wire(r: ApprovalRequest, caps: ClientCaps, otherMaxCells?: number): Record<string, unknown> {
  if (!caps.decisionV2) return {};
  // A stepwise answer that started (running, partial or done) leaves nothing to answer.
  const open = r.state === 'pending' && r.pressedAt === undefined && !r.step && !!r.form && !!r.formFingerprint;
  // The plan dialog: its question, and the whole plan at `/detail`.
  const plan = open && r.kind === 'terminal_prompt' && r.form?.kind === 'plan' && !isNativeDecision(r);
  return {
    ...(open
      ? { form: otherMaxCells !== undefined ? { ...r.form, otherMaxCells } : r.form, formFingerprint: r.formFingerprint }
      : {}),
    ...(plan && r.question ? { question: r.question } : {}),
    ...(plan && caps.terminalPromptDetail ? { hasDetail: true } : {}),
    ...(r.step ? { step: { index: r.step.index, total: r.step.total, status: r.step.status } } : {}),
  };
}

/** A record as a caller sees it that has nothing to answer it with. */
function withoutAnswer(r: ApprovalRequest): ApprovalRequest {
  const view: Partial<ApprovalRequest> = { ...r };
  delete view.choices;
  delete view.promptFingerprint;
  delete view.question;
  delete view.reason;
  delete view.form;
  delete view.formFingerprint;
  return view as ApprovalRequest;
}

/** The line a card shows that a device can only look at, or only deny. */
const VIEW_ONLY = 'Answer this at the computer.';
const VIEW_ONLY_MAY_DENY = 'Answer this at the computer, or deny it here.';
/** `web.allowTranscript`'s label in the app. */
const NEEDS_ACCESS = 'To see the whole request here, turn on “Conversation access” for phones at the computer.';

/** `card`: what a pending card alone shows — a chat request's whole text, whether this caller may decline it, and whether a grant would show it whole. */
function approvalWire(
  r: ApprovalRequest,
  caps: ClientCaps = { terminalPromptAnswer: false },
  otherMaxCells?: number,
  card?: { text: string | undefined; mayDeny: boolean; needsAccess: boolean },
): Record<string, unknown> {
  // The agent's own terminal dialog, projected per caller. An older client (no
  // capability) gets the informational card only — kind, tool, summary — so it
  // can never render controls for a dialog it cannot answer. A capable client
  // gets the parsed dialog when the record is answerable.
  if (r.kind === 'terminal_prompt') {
    const parsed = caps.terminalPromptAnswer && !!r.promptFingerprint && !!r.choices?.length;
    // Once the one answer is in (`pressedAt`), or the record is settled, the
    // dialog stays readable but there is nothing left to press.
    const answerable = parsed && r.pressedAt === undefined && r.state === 'pending';
    // Only a client that draws the card's controls gets the long text; the rest keep the short line.
    const draws = caps.terminalPromptAnswer || caps.decisionV2 === true;
    const summary = (draws ? card?.text : undefined) ?? r.summary;
    const viewOnly = draws && r.viewOnly && r.state === 'pending';
    return {
      id: r.id,
      sessionId: r.sessionId,
      agent: r.agent,
      kind: r.kind,
      state: r.state,
      createdAt: r.createdAt,
      ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
      ...(r.toolName ? { toolName: r.toolName } : {}),
      ...(summary ? { summary } : {}),
      ...(viewOnly
        ? { reason: `${card?.needsAccess ? `${NEEDS_ACCESS} ` : ''}${card?.mayDeny && (caps.terminalPromptDecline || caps.decisionV2) ? VIEW_ONLY_MAY_DENY : VIEW_ONLY}` }
        : {}),
      // Packages the command installs that the project lacks: one quiet line,
      // informational only (see ApprovalRequest.newPackages).
      ...(r.newPackages ? { newPackages: r.newPackages } : {}),
      // A hint for the client's own confirm step — computed at creation from the
      // call's full command. Never a permission.
      ...(r.risk ? { risk: r.risk } : {}),
      // When Claude denies the dialog by itself (its unattended countdown), for
      // every client: a time, never agent-authored text. Only while pending.
      ...(r.autoDenyAt && r.state === 'pending' ? { autoDenyAt: r.autoDenyAt } : {}),
      ...(parsed
        ? {
            ...(r.question ? { question: r.question } : {}),
            ...(r.reason ? { reason: r.reason } : {}),
          }
        : {}),
      ...(answerable ? { choices: r.choices, promptFingerprint: r.promptFingerprint } : {}),
      // The full command is at `GET /api/approvals/:id/detail` (an answerable
      // record is always bound to its call, so it always has one). A native
      // decision has no screen dialog and so no detail.
      ...(answerable && caps.terminalPromptDetail && !isNativeDecision(r) ? { hasDetail: true } : {}),
      ...decisionV2Wire(r, caps, otherMaxCells),
      ...(typeof r.pressedAt === 'number' ? { pressedAt: r.pressedAt } : {}),
      ...(r.decision ? { decision: r.decision } : {}),
      // A key picked in the pane goes only to a client that reads desk answers.
      ...(r.selectedChoiceKey && (r.settledBy !== 'desk' || caps.deskAnswers) ? { selectedChoiceKey: r.selectedChoiceKey } : {}),
      ...(caps.deskAnswers
        ? {
            ...(r.settledBy ? { settledBy: r.settledBy } : {}),
            ...(r.choiceLabel ? { choiceLabel: r.choiceLabel } : {}),
            ...(r.choiceScope ? { choiceScope: r.choiceScope } : {}),
            ...(r.savedRule ? { savedRule: r.savedRule } : {}),
          }
        : {}),
      ...(r.resolvedBy ? { resolvedBy: r.resolvedBy } : {}),
      ...(typeof r.resolvedAt === 'number' ? { resolvedAt: r.resolvedAt } : {}),
    };
  }
  return {
    id: r.id,
    sessionId: r.sessionId,
    agent: r.agent,
    kind: r.kind,
    state: r.state,
    createdAt: r.createdAt,
    ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
    // Presence-checked, not truthiness-checked: an empty question or an empty
    // options list is a fact the registry recorded, not a missing field.
    ...(typeof r.question === 'string' ? { question: r.question } : {}),
    ...(Array.isArray(r.options) ? { options: r.options } : {}),
    // Structured choices with key+label for per-option resolve. Additive
    // alongside options — old clients ignore it, new clients use it for
    // choiceKey resolution.
    ...(Array.isArray(r.choices) && r.choices.length > 0 ? { choices: r.choices } : {}),
    // A hint for UI step-up (see ApprovalRequest.risk). Never a permission:
    // every request on this list is answerable through POST regardless.
    ...(r.risk ? { risk: r.risk } : {}),
    ...(r.screenTail ? { screenTail: r.screenTail } : {}),
    ...(r.decision ? { decision: r.decision } : {}),
    ...(r.resolvedBy ? { resolvedBy: r.resolvedBy } : {}),
    ...(typeof r.resolvedAt === 'number' ? { resolvedAt: r.resolvedAt } : {}),
    // Which specific choice was selected, when resolved via choiceKey.
    ...(r.selectedChoiceKey ? { selectedChoiceKey: r.selectedChoiceKey } : {}),
    // #783 — what the gate is asking about. The SSE nudge carries these, but a
    // client that starts (or reconnects) with a gate already pending builds its
    // card from THIS list: without them the operator is asked to approve a
    // shell command with nothing on screen saying which one.
    ...(r.toolName ? { toolName: r.toolName } : {}),
    ...(r.toolInputSummary ? { toolInputSummary: r.toolInputSummary } : {}),
    ...(r.newPackages ? { newPackages: r.newPackages } : {}),
    ...decisionV2Wire(r, caps, otherMaxCells),
  };
}

/**
 * Construct the HTTP(S) listener and validate native TLS before a live server
 * is stopped. The returned server has not listened yet, so no request can race
 * the caller installing its new options.
 */
function createTransportServer(
  options: WebTerminalStartOptions,
  listener: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): http.Server | https.Server {
  if (!options.tls) return http.createServer(listener);
  if (options.tailscale) {
    throw new Error('native TLS cannot be combined with the Tailscale transport');
  }

  const cert = readTlsPem('certificate', options.tls.certPath);
  const key = readTlsPem('private key', options.tls.keyPath);
  try {
    // createServer builds its secure context immediately. A malformed cert,
    // key, or mismatched pair therefore fails here, before start() stops an
    // existing listener.
    return https.createServer({ cert, key }, listener);
  } catch (error) {
    throw new Error(`TLS certificate/key could not be loaded: ${errMsg(error)}`);
  }
}

/**
 * #1342 — project a host-local {@link ResumeBinding} onto the wire.
 *
 * Two fields are deliberately transformed rather than copied:
 *   - `transcriptPath` is DROPPED. It is an absolute path on this machine; the
 *     attaching desktop can do nothing with it but display or leak it, and the
 *     staleness probe it exists for has already run host-side.
 *   - `cwd` becomes the boolean `cwdMatches`. `--resume` is cwd-scoped, and
 *     only this host can compare its own paths, so it answers the question
 *     instead of shipping the path for the desktop to guess with.
 */
function resumeInfoOf(binding: ResumeBinding, paneCwd: string | undefined): RemoteResumeInfo {
  return {
    agent: binding.agent,
    sessionId: binding.sessionId,
    // A folder the daemon reports gone never matches, even when the pane's
    // recorded cwd still names it: the desktop would type `--resume` there.
    cwdMatches: binding.cwdMissing !== true &&
      !!paneCwd && !!binding.cwd && normalizeResumeCwd(binding.cwd) === normalizeResumeCwd(paneCwd),
    ...(binding.permissionMode ? { permissionMode: binding.permissionMode } : {}),
  };
}

function readTlsPem(kind: 'certificate' | 'private key', filePath: string): Buffer {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`TLS ${kind} path must be absolute`);
  }
  try {
    return fs.readFileSync(filePath);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : 'READ_FAILED';
    // Do not echo an absolute local path into RPC logs or bug reports. The
    // flag name already tells the operator which file needs attention.
    throw new Error(`TLS ${kind} file could not be read (${code})`);
  }
}

/**
 * Compare two secrets without leaking WHERE they differ. The length check is a
 * timingSafeEqual precondition (it throws on a mismatch), so credential length
 * remains observable — as it was before M3, and as it is for every bearer
 * scheme that does not pad.
 */
/** The `Authorization: Bearer` value, or null when there is none. */
function bearerOf(req: http.IncomingMessage): string | null {
  const header = req.headers['authorization'];
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

function timingSafeEquals(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readIfExists(p: string): Buffer | null {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The eight bytes every PNG starts with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * What this blob actually is, by its leading bytes — or null for anything that
 * is not one of the two formats we accept.
 *
 * The Content-Type header is deliberately not consulted. It is a claim by the
 * client about a file the client did not necessarily produce, and the one thing
 * that must not be client-controlled here is the extension we write to disk.
 */
function sniffImageExt(body: Buffer): 'jpg' | 'png' | null {
  if (body.length < PNG_SIGNATURE.length) return null;
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'jpg';
  if (body.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'png';
  return null;
}

/** How many leading bytes `sniffImageContentType` needs — WebP's marker ends at 12. */
const IMAGE_MAGIC_BYTES = 16;

/**
 * The `Content-Type` for a blob `/turns/image` is about to serve, by its
 * leading bytes — or null for anything that is not one of the four formats a
 * phone can render.
 *
 * Separate from `sniffImageExt`, which answers a different question (what
 * extension do we WRITE for an upload) over a deliberately narrower set. Widening
 * that one to GIF and WebP would start writing extensions the upload route's
 * deletion predicate does not recognise.
 */
function sniffImageContentType(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'image/jpeg';
  }
  if (head.length >= PNG_SIGNATURE.length && head.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return 'image/png';
  }
  if (head.length >= 6) {
    const gif = head.subarray(0, 6).toString('latin1');
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  }
  // RIFF containers carry the real format at byte 8; only the WEBP one is an image.
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * The ISO BMFF major brands `/turns/file` hands back as `video/mp4`.
 *
 * `iso4`/`iso5`/`iso6`/`dash` are here because a FRAGMENTED mp4 carries one of
 * them as its major brand — `ffmpeg -movflags frag_keyframe+empty_moov` writes
 * `iso5` — and an agent rendering a clip for streaming is the exact use this
 * route exists for. Without them a perfectly ordinary mp4 is refused with a
 * status the client treats as permanent.
 *
 * `M4A ` stays OUT: it is audio, and this route's contract is what a phone can
 * show in a turn view.
 */
const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'dash', 'mp41', 'mp42', 'avc1', 'mp4v', 'M4V ',
]);

/**
 * The `Content-Type` for a blob `/turns/file` is about to serve: everything
 * `/turns/image` accepts, plus the ISO BMFF containers an agent writes (a
 * screen recording, an ffmpeg render) — or null for anything else.
 *
 * Delegates rather than duplicates, and leaves `sniffImageContentType` exactly
 * as narrow as it was. That one backs a route already in shipped phone builds
 * whose promise is "what comes back renders as an image"; widening it to video
 * would break that promise for every client that never asked for it.
 */
function sniffTurnFileContentType(head: Buffer): string | null {
  const image = sniffImageContentType(head);
  if (image) return image;
  // ISO BMFF puts a `ftyp` box at byte 4 and its major brand at byte 8. Unlike
  // every other entry here the marker is not at offset 0 — the first four bytes
  // are the box's own length.
  //
  // And that length is CHECKED, because the marker alone is twelve bytes of
  // ASCII that a text file can hold by accident or by design: `<!--ftypisom`
  // would otherwise be served as `video/mp4`. A `ftyp` box is 4 (size) + 4
  // ('ftyp') + 4 (major brand) + 4 (minor version) + four per compatible brand,
  // so its length is always 16 or more and always a multiple of four. Prose
  // that happens to carry the marker does not also carry a plausible length
  // in front of it.
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
    const boxBytes = head.readUInt32BE(0);
    if (boxBytes >= 16 && boxBytes % 4 === 0) {
      const brand = head.subarray(8, 12).toString('latin1');
      if (brand === 'qt  ') return 'video/quicktime';
      if (MP4_BRANDS.has(brand)) return 'video/mp4';
    }
  }
  return null;
}

/** Leading bytes read for a sent file: enough to reach a WebM DocType. */
const SENT_FILE_MAGIC_BYTES = 64;

/** EBML magic, and the DocType element ID that names the Matroska flavour. */
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const EBML_DOCTYPE = Buffer.from([0x42, 0x82]);

/**
 * The `Content-Type` for a file served because the agent sent it with
 * `SendUserFile`: what `/turns/file` serves, plus WebM. Kept apart so the
 * spawn-cwd and uploads paths keep the exact set they always had.
 */
function sniffSentFileContentType(head: Buffer): string | null {
  const known = sniffTurnFileContentType(head.subarray(0, IMAGE_MAGIC_BYTES));
  if (known) return known;
  // An EBML header whose DocType is `webm` (a one-byte size, 0x84, in front).
  if (head.length < 12 || !head.subarray(0, 4).equals(EBML_MAGIC)) return null;
  const at = head.indexOf(EBML_DOCTYPE, 4);
  if (at < 0 || head[at + 2] !== 0x84) return null;
  return head.subarray(at + 3, at + 7).toString('latin1') === 'webm' ? 'video/webm' : null;
}

/**
 * A room message's `attachments`: 1–PER_MESSAGE objects that are exactly
 * `{uploadId}`, each a name this server's upload routes generate, no name
 * twice. The upload names in order, or null for any other shape.
 */
function roomMessageUploads(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > ROOM_ATTACHMENT_LIMITS.PER_MESSAGE) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const keys = Object.keys(entry);
    const id = (entry as { uploadId?: unknown }).uploadId;
    if (keys.length !== 1 || keys[0] !== 'uploadId' || typeof id !== 'string' || !UPLOAD_NAME_RE.test(id) || out.includes(id)) return null;
    out.push(id);
  }
  return out;
}

// UPLOAD_NAME_RE (the uploads sweep's deletion predicate) lives in
// shared/roomAttachments.ts: a room message names an upload by the same rule.


/**
 * Delete uploads older than the TTL. Modelled on `pruneOldLogs`, including the
 * swallow-everything posture: a sweep is housekeeping, and a failure to tidy up
 * must never turn into a failed upload.
 */
function pruneUploads(dir: string, now: number): void {
  try {
    const cutoff = now - UPLOAD_TTL_MS;
    for (const file of fs.readdirSync(dir)) {
      if (!UPLOAD_NAME_RE.test(file)) continue;
      const full = path.join(dir, file);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {
        /* skip file on stat/unlink failure */
      }
    }
  } catch {
    /* dir missing — nothing to sweep */
  }
}

/**
 * What this route is currently holding, for the quota check. Counts the SAME
 * names the sweep would delete and nothing else — an operator's own staged
 * files are not ours to delete, so they are not ours to charge for either.
 *
 * An unreadable directory reads as empty. The write is about to fail on its own
 * if the directory is genuinely broken, and that error is the useful one.
 */
function measureUploads(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  try {
    for (const file of fs.readdirSync(dir)) {
      if (!UPLOAD_NAME_RE.test(file)) continue;
      try {
        bytes += fs.statSync(path.join(dir, file)).size;
        files += 1;
      } catch {
        /* vanished between readdir and stat — not holding anything */
      }
    }
  } catch {
    /* dir missing — nothing held */
  }
  return { files, bytes };
}

/**
 * A host as it may appear in a URL authority: IPv6 literals must be bracketed
 * (`http://::1:7681` is rejected by browsers and `new URL()` alike).
 */
function urlAuthority(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Non-internal IPv4 addresses, tailnet-first. Tailscale hands out CGNAT-range
 * addresses (100.64.0.0/10), which are the ones a phone actually reaches, so
 * surface them ahead of ordinary LAN addresses.
 */
function collectIpv4(): string[] {
  const out: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push(info.address);
      }
    }
  }
  const isTailnet = (ip: string): boolean => {
    const m = ip.match(/^100\.(\d+)\./);
    if (!m) return false;
    const second = Number(m[1]);
    return second >= 64 && second <= 127;
  };
  return out.sort((a, b) => Number(isTailnet(b)) - Number(isTailnet(a)));
}
