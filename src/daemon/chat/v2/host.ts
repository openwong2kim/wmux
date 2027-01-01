import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { applyHarnessEvent, blockChangeFrom, withoutApprovalRequest } from '../../../shared/chatv2/apply';
import type { HarnessEvent, StampedHarnessEvent } from '../../../shared/chatv2/harnessEvents';
import {
  CHATV2_AGENT_CAPS,
  CHATV2_AGENTS,
  CHATV2_ATTACHMENT_DIR,
  CHATV2_MODEL,
  CHATV2_PROVIDER_SESSION_ID,
  chatV2Error,
  type ChatV2Agent,
  type ChatV2Binding,
  type ChatV2Capabilities,
  type ChatV2Error,
  type ChatV2EventsPush,
  type ChatV2Method,
  type ChatV2ParamsByMethod,
  type ChatV2ResultByMethod,
  type ChatV2Status,
} from '../../../shared/chatv2/ipc';
import {
  CHATV2_APPROVAL_REQUEST_BYTES,
  CHATV2_BODY_STORE_MAX_BYTES,
  CHATV2_DISPOSE_TIMEOUT_MS,
  CHATV2_IDLE_REST_MS,
  CHATV2_PAGE_BUDGET_BYTES,
  CHATV2_PERSIST_DEBOUNCE_MS,
  CHATV2_ANSWER_ARM_MS,
  CHATV2_SEND_LEDGER_MAX,
  CHATV2_STOP_GRACE_MS,
  CHATV2_RUNNING_REFRESH_MS,
  truncateUtf8,
  utf8Bytes,
} from '../../../shared/chatv2/limits';
import { chatPaneStatus, chatPendingSummary, chatStatusAnnounced, type ChatPaneEdge, type ChatPaneState } from '../../../shared/chatv2/paneState';
import { agentExecEnv } from '../../../shared/execEnv';
import { newChatSession, sessionNeedsInput, type ApprovalRequest, type Attachment, type Block, type Session, type TurnOutcome } from '../../../shared/chatv2/session';
import { CHAT_IMAGE_EXTENSIONS, CHAT_IMAGE_MAX_BYTES } from '../../../shared/transcript/chatAttachments';
import type { DecisionForm, NativeDecisionOutcome, NativeDecisionRef, NativeDecisionReply } from '../../approvals/types';
import { ClaudeDriver } from './claude/claudeDriver';
import { CodexDriver } from './codex/codexDriver';
import { CLAUDE_SETTING_SOURCES, CLAUDE_SETTING_SOURCES_PATTERN } from './claude/claudeProtocol';
import { driverCwd } from './cwd';
import { buildDriverEnv, DriverEnvError } from './env';
import { boundEvent, EventBatcher } from './eventBatcher';
import { beginPaneMove, claimChatV2Pane, endPaneMove, isPaneMoving, releaseChatV2Pane } from './paneClaims';
import { driverState, handOffToTerminal, handedOffRefusal } from './handoff';
import { checkTerminal, describeProcesses, holdersRefusal, releaseTerminal, STOPPED_PREFIX, type FromTerminalDeps } from './fromTerminal';
import { whichOnPath } from '../../web/agentLaunch';
import type { ResumeBinding } from '../../../shared/agentResume';
import { findExecutable } from '../../../shared/exeSearch';
import { sameProcessStartTime } from '../../phantomExit';
import { classifyShell } from '../../shell-integration';
import { withLinks } from './approvalRequest';
import { phoneRequest, type PhoneRequest } from './phoneRequest';
import { ChatV2Store } from './store';
import { loadChatSkills } from '../../transcript/chatSkills';
import {
  CHATV2_DAEMON_EVENT,
  type ChatV2Driver,
  type ChatV2DriverDecision,
  type ChatV2DriverFactory,
  type ChatV2Host,
  type ChatV2HostDeps,
  type ChatV2StoredRecord,
  type ChatV2TerminalDeps,
} from './types';

/**
 * Dev and test knob, read from the daemon's own environment: the
 * `--setting-sources` a Claude driver starts with. Production leaves it unset
 * (`user,project,local`). An isolated check sets `project` so the user's own
 * allow rules do not answer the permission prompts it exercises.
 */
export const CHATV2_SETTING_SOURCES_ENV = 'WMUX_CHATV2_SETTING_SOURCES';

/** The built-in drivers. */
export function defaultChatV2Drivers(env: NodeJS.ProcessEnv = process.env): ChatV2DriverFactory {
  const requested = env[CHATV2_SETTING_SOURCES_ENV];
  const settingSources = requested && CLAUDE_SETTING_SOURCES_PATTERN.test(requested) ? requested : CLAUDE_SETTING_SOURCES;
  const make: Record<ChatV2Agent, () => ChatV2Driver> = {
    claude: () => new ClaudeDriver({ settingSources }),
    codex: () => new CodexDriver(),
  };
  return (agent) => ((CHATV2_AGENTS as readonly string[]).includes(agent) ? make[agent as ChatV2Agent]() : null);
}

type Result<M extends ChatV2Method> = ChatV2ResultByMethod[M];

/** One decision the host holds for the driver, by its request id. */
interface HeldDecision {
  kind: 'permission' | 'questions';
  /** The driver's own request id (`native.requestId` carries the driver's tag in front). */
  requestId: string;
  /** The permission card's revision as the driver raised it, passed back with its answer. */
  revision?: string;
  /** The digest of what the permission card asks; an allow that names one must name this. */
  digest?: string;
  /** The card's block holds a part of what it asks, so an allow must name the digest. */
  cut?: boolean;
  native: NativeDecisionRef;
  /** The registry record, or null when none was made (failed closed). */
  registryId: string | null;
  /** Denied at once: no registry, or no record. */
  failClosed: boolean;
  /**
   * The record landed on the `none` channel (native phone decisions are
   * off, or a phone may not allow this request): answered from the desktop,
   * straight to the driver.
   */
  desktopOnly: boolean;
  /** A `desktopOnly` card a phone may still deny. */
  phoneMayDeny: boolean;
  /** What the driver raised, and what a phone was shown of it. */
  asked: ChatV2DriverDecision;
  phone?: PhoneRequest;
  /** A permission: its request as every view gets it, with the links of its files, and the event that carries it. */
  request?: ApprovalRequest;
  event?: HarnessEvent;
  /** When the host recorded it; a desktop-only answer arms CHATV2_ANSWER_ARM_MS later. */
  notedAt: number;
  /** An answer to a desktop-only card is on its way to the driver. */
  answering: boolean;
  /** Settles once the registry call (and a fail-closed deny) is done. */
  recorded: Promise<void>;
}

type InboxItem =
  | { kind: 'event'; driver: ChatV2Driver; event: HarnessEvent }
  /** `again`: the card to record anew, unless it is settled by then. */
  | { kind: 'decision'; driver: ChatV2Driver; decision: ChatV2DriverDecision; again?: HeldDecision }
  | { kind: 'gone'; requestId: string }
  | { kind: 'exited'; driver: ChatV2Driver }
  | { kind: 'stamp'; event: HarnessEvent };

interface Live {
  record: ChatV2StoredRecord;
  /** Uncapped fold for `bodies`, rebased onto the capped fold at every turn end. */
  shadow: Session;
  epoch: string;
  driver: ChatV2Driver | null;
  /** A start in flight. */
  starting: boolean;
  /** The last start failed. */
  failed: boolean;
  /** The driver is being stopped on purpose (close, dispose): its exit is not an error. */
  stopping: boolean;
  error?: ChatV2Error;
  /** A send between its checks and the driver write. */
  sending: boolean;
  closed: boolean;
  decisions: Map<string, HeldDecision>;
  inbox: InboxItem[];
  draining: boolean;
  /** Resolves when the inbox is empty again. */
  drained: Promise<void>;
  /** The driver's end is queued in the inbox: report `stopped` before it is folded. */
  exitPending: boolean;
  /** A stop did not see the process exit: it may still run, so nothing restarts until it does. */
  unreaped: boolean;
  /** Bumped by every start and by close: a start that outlived its generation stops its driver. */
  generation: number;
  /** Saves run one at a time, in order. */
  saveChain: Promise<void>;
  /** A save that is queued but not yet running; a later persist joins it. */
  savePending: Promise<boolean> | null;
  batcher: EventBatcher;
  /** The capped session when the current batch began. */
  batchBase: Session;
  persistTimer: ReturnType<typeof setTimeout> | null;
  lastBindingKey: string;
  /** Armed by the first Stop of a turn: stamps `stop.overdue` if the turn is still open at CHATV2_STOP_GRACE_MS. */
  stopTimer: ReturnType<typeof setTimeout> | null;
  /** A force stop is running: no turn starts, and no second force stop, until it ends. */
  forceStopping: boolean;
  /**
   * The driver a force stop ended the turn of, until its process is gone:
   * what it still says is dropped, its exit aside, even after a kill that
   * did not see it exit.
   */
  supersededDriver: ChatV2Driver | null;
  /** The pid of the last driver spawned, kept after a failed start: a rollback proves it exited first. */
  lastPid?: number;
  /** The last driver's `marker`, kept with lastPid. */
  lastMarker?: string;
  /**
   * New for every driver spawned, in front of its request ids in the registry:
   * a Codex app-server numbers its requests from 0 in each process, so the
   * same id from another pane or a restarted driver is never taken for one
   * the registry already settled, and an answer never reaches a later driver.
   */
  driverTag: string;
  /** When something last happened in the chat (an event, a start). */
  activeAt: number;
  /** Runs while a driver does: looks whether the chat has been idle long enough to stop it (restIfIdle). */
  restTimer: ReturnType<typeof setTimeout> | null;
  /** The host is stopping the idle driver: a call that needs the agent waits for this first. */
  resting: Promise<void> | null;
  /** The host stopped the driver for being idle, and none has started since. */
  rested: boolean;
}

/** Calls that act on the agent process: they wait for an idle stop in flight, then find the chat at rest. */
const WAITS_FOR_REST: ReadonlySet<ChatV2Method> = new Set<ChatV2Method>(['send', 'configure', 'forceStop', 'toTerminal', 'fromTerminal', 'close']);

/** Why a Codex chat does not resume its thread. */
const CODEX_THREAD_HELD = 'This conversation is open in a terminal Codex.';

const PERMISSION_ACTIONS: DecisionForm['actions'] = [
  { id: 'approve', label: 'Allow once' },
  { id: 'deny', label: 'Reject' },
];
const QUESTION_ACTIONS: DecisionForm['actions'] = [
  { id: 'submit', label: 'Submit' },
  { id: 'deny', label: 'Dismiss' },
];

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * One `bodies` page, in UTF-8 bytes. JSON can grow a byte to six (`\u00XX`), so
 * a page stays well under the pipe's 1 MiB frame limit whatever the text is.
 */
const BODY_PAGE_BYTES = 128 * 1024;

function newEpoch(): string {
  return randomBytes(8).toString('hex');
}

function sendDigest(text: string, attachments: readonly string[]): string {
  return createHash('sha256').update([text, ...attachments].join('\u0000')).digest('hex');
}

/** The id of the user block that opened the last turn, or undefined. */
function openTurnId(session: Session): string | undefined {
  for (let i = session.blocks.length - 1; i >= 0; i--) if (session.blocks[i].role === 'user') return session.blocks[i].id;
  return undefined;
}

/** How the newest turn ended: the outcome on the last prompt (none before the first, or while it runs). */
function lastTurnOutcome(blocks: readonly Block[]): TurnOutcome | undefined {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (blocks[index].role === 'user') return blocks[index].outcome;
  }
  return undefined;
}

/** Start index of the longest tail of `blocks` within `budget` bytes (at least one block). */
function tailStart(blocks: readonly Block[], budget: number): number {
  let bytes = 0;
  let start = blocks.length;
  while (start > 0) {
    const size = utf8Bytes(JSON.stringify(blocks[start - 1]));
    if (start < blocks.length && bytes + size > budget) break;
    bytes += size;
    start -= 1;
  }
  return start;
}

/** The record as it is saved: what an approval asks stays in memory, while it waits. */
function savedRecord(record: ChatV2StoredRecord): ChatV2StoredRecord {
  if (!record.session.blocks.some((block) => block.approval?.request)) return record;
  const blocks = record.session.blocks.map((block) => (block.approval?.request ? withoutApprovalRequest(block) : block));
  return { ...record, session: { ...record.session, blocks } };
}

/** The value a capped block field had before the cap. */
function fieldOf(block: Block | undefined, field: 'text' | 'detail' | 'output'): string | undefined {
  if (!block) return undefined;
  if (field === 'text') return block.text;
  if (field === 'detail') return block.tool?.detail;
  return block.tool?.preview?.output;
}

/**
 * Windows: the `claude` the chat driver's spawn will start from `env` (the
 * pane env's Path, any key spelling), when it is a claude.exe; otherwise
 * undefined. It is resolved exactly as spawnAgent resolves it (Path
 * directories in order, each trying the PATHEXT extensions), so a
 * `claude.cmd` in an earlier directory wins over a later claude.exe here
 * too: only a native claude.exe is run, and a shim found first is refused
 * before the TUI is stopped rather than started after it. Pure but for
 * `isFile`.
 */
export function claudeForWindowsChat(env: Record<string, string | undefined>, isFile: (file: string) => boolean): string | undefined {
  const found = findExecutable('claude', { env, platform: 'win32', extensions: 'pathext', isFile });
  return found && /\.exe$/i.test(found) ? found : undefined;
}

/**
 * The chat-v2 host: records keyed by the anchor pane, the authoritative fold,
 * batching and pushes, persistence, and the bridge between a driver's
 * decisions and the ApprovalRegistry. See src/shared/chatv2/ipc.ts.
 */
export function createChatV2Host(deps: ChatV2HostDeps): ChatV2Host {
  return new Host(deps);
}

class Host implements ChatV2Host {
  private readonly store: ChatV2Store;
  private readonly drivers: ChatV2DriverFactory;
  private readonly byPane = new Map<string, Live>();
  /** Panes a move into chat holds (fromTerminal): no `create`, and no launch or resume line typed in. In memory only. */
  private readonly reserved = new Set<string>();
  private readonly subscribers = new Map<string, Set<string>>();
  private readonly pushListeners = new Set<(push: ChatV2EventsPush) => void>();
  private readonly paneStateListeners = new Set<(state: ChatPaneState, edge: ChatPaneEdge) => void>();
  /** #3275 — each pane's chat state as last published, and when. */
  private readonly published = new Map<string, { state: ChatPaneState; at: number }>();
  /** #3275 — while a pane's turn runs: its refresh, which a quiet turn (a long tool, silent reasoning) also gets. */
  private readonly refreshTimers = new Map<string, ReturnType<typeof setInterval>>();
  private started: Promise<void> | null = null;
  private disposed = false;
  /** Work started without an await (a terminal takeover, decisions expiring) that dispose() still waits for. */
  private readonly background = new Set<Promise<void>>();
  /** How long an idle chat keeps its agent process. */
  private readonly idleRestMs: number;

  constructor(private readonly deps: ChatV2HostDeps) {
    this.store = new ChatV2Store(path.join(deps.wmuxDir, 'chat-sessions', 'v2'));
    this.drivers = deps.drivers ?? defaultChatV2Drivers();
    this.idleRestMs = deps.idleRestMs ?? CHATV2_IDLE_REST_MS;
  }

  // --- lifecycle ----------------------------------------------------------

  start(): Promise<void> {
    this.started ??= this.load();
    return this.started;
  }

  private async load(): Promise<void> {
    const records = this.store.load((message) => this.deps.log('warn', message));
    const newest = new Map<string, ChatV2StoredRecord>();
    for (const record of records) {
      const other = newest.get(record.paneId);
      if (!other || other.savedAt < record.savedAt) newest.set(record.paneId, record);
    }
    for (const record of newest.values()) {
      await this.sweepOrphan(record);
      // Still held when the last daemon went: the agent never got it, so a retry is no duplicate.
      record.sends = record.sends.filter((s) => !s.held);
      const live = this.newLive(record);
      this.byPane.set(record.paneId, live);
      claimChatV2Pane(record.paneId);
      // The process that held the open turn is gone: close it, which settles
      // its approval cards and question in the transcript.
      if (record.session.busy || sessionNeedsInput(record.session)) {
        this.stamp(live, { type: 'session.ended', code: null });
      }
      void this.persistNow(live);
      // A restored chat rests (no driver until the next send): published as idle, holding its pane.
      this.publishPaneState(live);
    }
    // Bindings the daemon learned before these records were loaded (or while
    // the sweep awaited) found no chat to yield; check them once now.
    let held: ReturnType<NonNullable<ChatV2HostDeps['terminalBindings']>> = [];
    try {
      held = this.deps.terminalBindings?.() ?? [];
    } catch (error) {
      this.deps.log('warn', `[chatv2] could not read the terminals' conversations: ${String(error)}`);
    }
    for (const h of held) this.terminalHolds(h.paneId, h.agent, h.sessionId, h.paneExact);
  }

  /** Kill a driver left by a previous daemon only when pid, start time and argv marker all match. */
  private async sweepOrphan(record: ChatV2StoredRecord): Promise<void> {
    const process = record.process;
    if (!process) return;
    delete record.process;
    let identity: { startTime: string; commandLine: string } | null = null;
    try {
      identity = await this.deps.processIdentity(process.pid);
    } catch {
      identity = null;
    }
    if (!identity || !process.startTime || !sameProcessStartTime(process.startTime, identity.startTime) || !process.marker
      || !identity.commandLine.includes(process.marker)) {
      return;
    }
    this.deps.log('info', `[chatv2] stopping driver ${process.pid} left by a previous daemon (${record.chatSessionId})`);
    try {
      await this.deps.killTree(process.pid);
    } catch (error) {
      this.deps.log('warn', `[chatv2] could not stop driver ${process.pid}: ${String(error)}`);
    }
    // Its decisions died with it. Their registry cards are already gone: the
    // registry expires every pending record when the daemon starts again
    // (ApprovalRegistry's constructor), and none is made from this record
    // until its next driver runs.
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.refreshTimers.values()) clearInterval(timer);
    this.refreshTimers.clear();
    const lives = [...this.byPane.values()];
    const stops = (async () => {
      await Promise.all(lives.map(async (live) => {
        live.generation += 1;
        if (!(await this.stopDriver(live))) this.deps.log('warn', `[chatv2] the driver of ${live.record.paneId} did not exit`);
        live.batcher.flush();
        await this.persistNow(live);
      }));
      // A takeover's last save or an expiry the stops set off may still be
      // writing; what they start in turn is waited for too.
      while (this.background.size) await Promise.all([...this.background]);
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      stops,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, CHATV2_DISPOSE_TIMEOUT_MS); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
    for (const live of lives) {
      if (live.persistTimer) clearTimeout(live.persistTimer);
      this.clearStopTimer(live);
      this.clearRestTimer(live);
      live.batcher.dispose();
    }
  }

  // --- reads --------------------------------------------------------------

  bindingForPane(paneId: string): ChatV2Binding | null {
    const live = this.byPane.get(paneId);
    return live ? this.binding(live) : null;
  }

  sessionForPane(paneId: string): Readonly<Session> | null {
    return this.byPane.get(paneId)?.record.session ?? null;
  }

  statusForPane(paneId: string): ChatV2Status | null {
    const live = this.byPane.get(paneId);
    return live ? this.status(live) : null;
  }

  ownsPane(paneId: string): boolean {
    if (this.reserved.has(paneId)) return true;
    const live = this.byPane.get(paneId);
    return !!live && !live.closed && live.record.state !== 'handed-off';
  }

  activeSessionIds(): string[] {
    return [...this.byPane.values()].filter((l) => !l.closed && l.record.state !== 'handed-off').map((l) => l.record.providerSessionId);
  }

  activePaneIds(): string[] {
    return [...this.byPane.keys()].filter((id) => this.ownsPane(id));
  }

  terminalHolds(paneId: string, agent: string, sessionId: string, paneExact: boolean): void {
    if (this.disposed) return;
    for (const live of this.byPane.values()) {
      const { record } = live;
      if (live.closed || record.state !== 'active' || record.paneId === paneId || record.agent !== agent || record.providerSessionId !== sessionId) continue;
      void this.track(this.yieldToTerminal(live, paneId, paneExact)).catch((error) => {
        this.deps.log('error', `[chatv2] ${record.paneId} could not give way to ${paneId}: ${String(error)}`);
      });
    }
  }

  /**
   * The chat gives its conversation up to the terminal agent in `paneId`: the
   * tombstone first, in memory so no send or start (an in-flight one is
   * superseded) reaches the driver again, and on disk so a crash during the
   * stop does not load the chat as active again; then the driver stops. An
   * open turn is closed in the transcript, as after a daemon restart. The
   * pane is named to the view only when the binding came from that pane
   * itself, not from a hook routed to it by its folder.
   */
  private async yieldToTerminal(live: Live, paneId: string, paneExact: boolean): Promise<void> {
    const { record } = live;
    this.deps.log('info', `[chatv2] the conversation of ${record.paneId} continued in a terminal in ${paneId}; stopping the chat`);
    live.generation += 1;
    record.state = 'handed-off';
    record.continuedIn = paneExact ? { paneId } : {};
    if (!(await this.persistNow(live))) this.deps.log('warn', `[chatv2] could not save ${record.paneId} as handed off`);
    if (!(await this.stopDriver(live))) this.deps.log('warn', `[chatv2] the driver of ${record.paneId} did not exit`);
    if (live.closed) return;
    if (record.session.busy || sessionNeedsInput(record.session)) this.stamp(live, { type: 'session.ended', code: null });
    // A visible boundary, and the push that carries the `handed-off` binding.
    this.stamp(live, { type: 'status', text: 'Continued in a terminal in another pane.' });
    await this.persistNow(live);
  }

  /** Other panes whose active chat-v2 record holds conversation `sessionId`. */
  private chatHolders(paneId: string, sessionId: string): string[] {
    return [...this.byPane.values()]
      .filter((l) => l.record.paneId !== paneId && !l.closed && l.record.state !== 'handed-off' && l.record.providerSessionId === sessionId)
      .map((l) => l.record.paneId);
  }

  onPush(listener: (push: ChatV2EventsPush) => void): () => void {
    this.pushListeners.add(listener);
    return () => { this.pushListeners.delete(listener); };
  }

  /**
   * #3275 — a pane's chat state, each time it changes (`changed`), and again
   * every CHATV2_RUNNING_REFRESH_MS while a turn runs (`changed` false), so a
   * long turn is still heard from. `announce`: a change into needs-you, or the
   * end of a turn that ran or waited (chatStatusAnnounced). A pane the chat
   * lets go of (closed, handed off, gone) is published once with `holds: false`.
   */
  onPaneState(listener: (state: ChatPaneState, edge: ChatPaneEdge) => void): () => void {
    this.paneStateListeners.add(listener);
    return () => { this.paneStateListeners.delete(listener); };
  }

  /** Every pane a live chat holds, with its state, once the records are loaded (main's replay). */
  async paneStates(): Promise<ChatPaneState[]> {
    await this.start();
    return [...this.byPane.values()].map((live) => this.paneStateOf(live)).filter((state) => state.holds);
  }

  private paneStateOf(live: Live): ChatPaneState {
    const { paneId, agent } = live.record;
    const prev = this.published.get(paneId)?.state;
    const binding = this.binding(live);
    // A driver starting with no turn asked of it (a new chat, a restart between turns) is not a turn:
    // as `running` it would read as a finished turn once it is up.
    const shown = binding.status === 'starting' && !live.record.session.busy ? { ...binding, status: 'idle' as const } : binding;
    const status = live.closed ? null : chatPaneStatus(shown, prev?.holds ? prev.status : undefined);
    if (status === null) return { paneId, agent, status: 'idle', holds: false };
    return status === 'awaiting_input'
      ? { paneId, agent, status, holds: true, pending: chatPendingSummary(live.record.session) }
      : { paneId, agent, status, holds: true };
  }

  /** Publish the pane's chat state when it changed, or to refresh a running turn. */
  private publishPaneState(live: Live): void {
    if (this.disposed) return;
    const next = this.paneStateOf(live);
    const prev = this.published.get(next.paneId);
    // Never published as held: nothing to let go of.
    if (!next.holds && !prev) return;
    const statusChanged = !prev || prev.state.status !== next.status;
    // A second card while one is already waiting changes what it waits on, not whether: shown, not announced again.
    const changed = statusChanged || prev.state.agent !== next.agent || prev.state.holds !== next.holds || prev.state.pending !== next.pending;
    const now = this.deps.now();
    this.armRefresh(live, next);
    if (!changed && !(next.holds && next.status === 'running' && now - prev.at >= CHATV2_RUNNING_REFRESH_MS)) return;
    if (next.holds) this.published.set(next.paneId, { state: next, at: now });
    else this.published.delete(next.paneId);
    const announce = statusChanged && next.holds && chatStatusAnnounced(next.status, prev?.state.holds ? prev.state.status : undefined);
    this.emitPaneState(next, { changed, announce });
  }

  /** A running turn's refresh timer, armed while it runs and cleared otherwise. */
  private armRefresh(live: Live, state: ChatPaneState): void {
    const timer = this.refreshTimers.get(state.paneId);
    if (state.holds && state.status === 'running' && !this.disposed) {
      if (timer) return;
      const next = setInterval(() => this.publishPaneState(live), CHATV2_RUNNING_REFRESH_MS);
      next.unref?.();
      this.refreshTimers.set(state.paneId, next);
    } else if (timer) {
      clearInterval(timer);
      this.refreshTimers.delete(state.paneId);
    }
  }

  /** A record left the pane (closed, or removed after a failed start): let go of it once. */
  private releasePaneState(paneId: string): void {
    const prev = this.published.get(paneId);
    if (!prev || this.byPane.has(paneId)) return;
    this.published.delete(paneId);
    const timer = this.refreshTimers.get(paneId);
    if (timer) clearInterval(timer);
    this.refreshTimers.delete(paneId);
    this.emitPaneState({ paneId, agent: prev.state.agent, status: 'idle', holds: false }, { changed: true, announce: false });
  }

  private emitPaneState(state: ChatPaneState, edge: ChatPaneEdge): void {
    for (const listener of this.paneStateListeners) {
      try {
        listener(state, edge);
      } catch (error) {
        this.deps.log('warn', `[chatv2] pane state listener failed: ${String(error)}`);
      }
    }
  }

  clientGone(clientId: string): void {
    for (const [paneId, clients] of this.subscribers) {
      clients.delete(clientId);
      if (!clients.size) this.subscribers.delete(paneId);
    }
  }

  private status(live: Live): ChatV2Status {
    if (live.record.state === 'handed-off') return 'handed-off';
    if (live.starting) return 'starting';
    if (live.unreaped) return 'failed';
    if (!live.driver || live.exitPending) return live.failed ? 'failed' : 'stopped';
    if (sessionNeedsInput(live.record.session)) return 'needs-input';
    return live.record.session.busy ? 'running' : 'idle';
  }

  private capabilities(live: Live): ChatV2Capabilities {
    const active = live.record.state === 'active';
    // Only an agent with a terminal handoff continues there (handoff.ts types `claude --resume`).
    return { send: active, interrupt: active, approvals: active, questions: active, images: active, toTerminal: active && CHATV2_AGENT_CAPS[live.record.agent].terminalHandoff };
  }

  private binding(live: Live): ChatV2Binding {
    const { record } = live;
    const lastOutcome = record.session.busy ? undefined : lastTurnOutcome(record.session.blocks);
    return {
      paneId: record.paneId,
      chatSessionId: record.chatSessionId,
      agent: record.agent,
      mode: record.mode,
      model: record.model,
      status: this.status(live),
      providerSessionId: record.providerSessionId,
      epoch: live.epoch,
      seq: record.seq,
      capabilities: this.capabilities(live),
      ...(live.error ? { error: { ...live.error } } : {}),
      ...(record.state === 'handed-off' && record.continuedIn ? { continuedIn: { ...record.continuedIn } } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
    };
  }

  private bindingKey(binding: ChatV2Binding): string {
    return JSON.stringify({ ...binding, seq: 0 });
  }

  // --- RPC ----------------------------------------------------------------

  async call<M extends ChatV2Method>(method: M, params: ChatV2ParamsByMethod[M], clientId: string): Promise<Result<M>> {
    await this.start();
    if (this.disposed) return chatV2Error('unavailable', 'Chat is shutting down.') as Result<M>;
    if (WAITS_FOR_REST.has(method)) await this.byPane.get(params.paneId)?.resting;
    const run = this.handlers[method] as (p: ChatV2ParamsByMethod[M], c: string) => Promise<Result<M>>;
    return run(params, clientId);
  }

  private readonly handlers: { [M in ChatV2Method]: (params: ChatV2ParamsByMethod[M], clientId: string) => Promise<Result<M>> } = {
    create: (p) => this.create(p),
    bindingForPane: async (p) => {
      const binding = this.bindingForPane(p.paneId);
      if (binding) return { ok: true, binding };
      // No chat yet: say where a new one would run.
      const pane = this.deps.sessionManager.getSession(p.paneId);
      const cwd = pane ? await (this.deps.driverCwd ?? driverCwd)(pane.meta) : undefined;
      return { ok: true, binding: null, ...(cwd ? { cwd } : {}) };
    },
    snapshot: async (p) => this.snapshot(p),
    history: async (p) => this.history(p),
    subscribe: async (p, clientId) => {
      let clients = this.subscribers.get(p.paneId);
      if (!clients) this.subscribers.set(p.paneId, (clients = new Set()));
      clients.add(clientId);
      return { ok: true, binding: this.bindingForPane(p.paneId) };
    },
    unsubscribe: async (p, clientId) => {
      const clients = this.subscribers.get(p.paneId);
      clients?.delete(clientId);
      if (clients && !clients.size) this.subscribers.delete(p.paneId);
      return { ok: true };
    },
    send: (p) => this.send(p),
    interrupt: (p) => this.interrupt(p),
    forceStop: (p) => this.forceStop(p),
    answer: (p) => this.answer(p),
    bodies: async (p) => this.bodies(p),
    toTerminal: (p) => this.toTerminal(p),
    fromTerminal: (p) => this.fromTerminal(p),
    close: (p) => this.close(p),
    configure: (p) => this.configure(p),
    skills: (p) => this.skills(p),
  };

  private liveFor(paneId: string, chatSessionId: string): Live | null {
    const live = this.byPane.get(paneId);
    return live && live.record.chatSessionId === chatSessionId && !live.closed ? live : null;
  }

  private async create(p: ChatV2ParamsByMethod['create']): Promise<Result<'create'>> {
    const pane = this.deps.sessionManager.getSession(p.paneId);
    if (!pane) return chatV2Error('pane-not-found', 'That pane is gone.');
    if (this.byPane.has(p.paneId)) return chatV2Error('already-exists', 'This pane already has a chat.');
    if (this.reserved.has(p.paneId) || isPaneMoving(p.paneId)) return chatV2Error('handoff-refused', 'This pane is moving between the terminal and a chat.');
    const meta = pane.meta;
    const cwd = await (this.deps.driverCwd ?? driverCwd)(meta);
    // Checked again after the await: the pane may have closed (or been replaced
    // under the same id, so compare the session itself), or another create won.
    const again = this.deps.sessionManager.getSession(p.paneId);
    if (!again || again !== pane || again.meta.incarnationId !== meta.incarnationId) {
      return chatV2Error('pane-not-found', 'That pane is gone.');
    }
    if (this.byPane.has(p.paneId)) return chatV2Error('already-exists', 'This pane already has a chat.');
    if (this.reserved.has(p.paneId) || isPaneMoving(p.paneId)) return chatV2Error('handoff-refused', 'This pane is moving between the terminal and a chat.');
    if (!cwd) return chatV2Error('pane-not-found', 'The pane has no known working directory.');
    // The RPC layer validated it; the argv rule is checked again where it is used.
    if (p.model !== undefined && !CHATV2_MODEL.test(p.model)) return chatV2Error('invalid-params', 'Invalid model.');
    // An agent with no bypass mode always asks before a command or an edit (Codex runs on-request).
    if (p.mode === 'bypass' && !CHATV2_AGENT_CAPS[p.agent].bypass) return chatV2Error('invalid-params', 'This chat always asks before it runs a command or edits a file.');
    if (p.effort !== undefined && !CHATV2_AGENT_CAPS[p.agent].efforts.includes(p.effort)) return chatV2Error('invalid-params', 'This agent does not take that effort level.');
    const chatSessionId = randomUUID();
    const providerSessionId = randomUUID();
    const model = p.model ?? '';
    const record: ChatV2StoredRecord = {
      version: 1,
      paneId: p.paneId,
      chatSessionId,
      agent: p.agent,
      mode: p.mode,
      model,
      state: 'active',
      providerSessionId,
      seq: 0,
      session: newChatSession({ id: chatSessionId, harness: p.agent, cwd, model, runtimeMode: p.mode, ...(p.effort ? { modelSettings: { effort: p.effort } } : {}) }),
      bodies: {},
      sends: [],
      savedAt: this.deps.now(),
    };
    const live = this.newLive(record);
    // Reserved before the driver starts, so a second create for the pane is refused.
    this.byPane.set(p.paneId, live);
    const started = await this.startDriver(live);
    const saved = started.ok && await this.persistNow(live);
    if (!started.ok || !saved) {
      if (started.ok) await this.stopDriver(live);
      live.closed = true;
      live.batcher.dispose();
      if (this.byPane.get(p.paneId) === live) this.byPane.delete(p.paneId);
      this.releasePaneState(p.paneId);
      return started.ok ? chatV2Error('driver-failed', 'The chat could not be saved.') : started;
    }
    claimChatV2Pane(p.paneId);
    return { ok: true, binding: this.binding(live) };
  }

  private snapshot(p: ChatV2ParamsByMethod['snapshot']): Result<'snapshot'> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    const { blocks, ...head } = live.record.session;
    const start = tailStart(blocks, CHATV2_PAGE_BUDGET_BYTES);
    return {
      ok: true,
      snapshot: {
        binding: this.binding(live),
        head,
        baseIndex: start,
        blocks: blocks.slice(start),
        blockCount: blocks.length,
      },
    };
  }

  private history(p: ChatV2ParamsByMethod['history']): Result<'history'> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    const blocks = live.record.session.blocks;
    const index = blocks.findIndex((b) => b.id === p.beforeBlockId);
    if (p.epoch !== live.epoch || index < 0) return chatV2Error('stale-epoch', 'The transcript changed; load it again.');
    const before = blocks.slice(0, index);
    const start = tailStart(before, CHATV2_PAGE_BUDGET_BYTES);
    return {
      ok: true,
      page: { epoch: live.epoch, seq: live.record.seq, baseIndex: start, blocks: before.slice(start), reachedStart: start === 0 },
    };
  }

  private bodies(p: ChatV2ParamsByMethod['bodies']): Result<'bodies'> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    if (p.epoch !== live.epoch) return chatV2Error('stale-epoch', 'The transcript changed; load it again.');
    const capped = live.record.session.blocks.find((b) => b.id === p.blockId);
    if (!capped) return chatV2Error('body-gone', 'That text is no longer kept.');
    let full: string | undefined;
    if (p.field === 'request') {
      // From the uncapped fold only, and only the text the caller is reading.
      const waits = capped.approval && !capped.approval.decided && capped.approval.request?.digest === p.digest;
      const asked = waits ? live.shadow.blocks.find((b) => b.id === p.blockId)?.approval?.request : undefined;
      if (asked?.digest === p.digest) full = asked?.text;
    } else if (!capped.overflow?.[p.field]) {
      full = fieldOf(capped, p.field);
    } else {
      // The shadow holds the full value until the turn that wrote it settles;
      // after that (a rebased, capped block) the harvested store does.
      const shadow = live.shadow.blocks.find((b) => b.id === p.blockId);
      full = (shadow && !shadow.overflow?.[p.field] ? fieldOf(shadow, p.field) : undefined)
        ?? live.record.bodies[`${p.blockId}:${p.field}`];
    }
    if (full === undefined) return chatV2Error('body-gone', 'That text is no longer kept.');
    const offset = Math.min(p.offset ?? 0, full.length);
    const rest = full.slice(offset);
    // Never empty while text remains (a code point is at most 4 bytes), so a reader always moves forward.
    const page = truncateUtf8(rest, BODY_PAGE_BYTES);
    const next = offset + page.length;
    return { ok: true, text: page, ...(next < full.length ? { nextOffset: next } : {}) };
  }

  /**
   * An image must be a staged copy (read and sent to the agent); any other
   * file is a path the agent opens itself, so it only has to be a regular
   * file now (see ipc.ts, Attachments).
   */
  private checkAttachments(paths: readonly string[]): Attachment[] | null {
    const dir = path.resolve(this.deps.wmuxDir, CHATV2_ATTACHMENT_DIR);
    const out: Attachment[] = [];
    for (const file of paths) {
      const resolved = path.resolve(file);
      if (resolved !== file) return null;
      const ext = path.extname(resolved).toLowerCase();
      const staged = path.dirname(resolved) === dir;
      const image = staged && CHAT_IMAGE_EXTENSIONS.includes(ext);
      // Inside the staging directory only staged images are accepted.
      if (staged && !image) return null;
      let stat: fs.Stats;
      try {
        stat = image ? fs.lstatSync(resolved) : fs.statSync(resolved);
      } catch {
        return null;
      }
      if (!stat.isFile() || (image && (stat.isSymbolicLink() || stat.size > CHAT_IMAGE_MAX_BYTES))) return null;
      out.push({
        id: randomUUID(),
        name: path.basename(resolved),
        mimeType: image ? IMAGE_MIME[ext] ?? 'application/octet-stream' : 'application/octet-stream',
        kind: image ? 'image' : 'file',
        size: stat.size,
        path: resolved,
      });
    }
    return out;
  }

  /**
   * Change the chat's model and/or effort between turns. Serialised like
   * `send`: driver output still queued is folded first, and a send is refused
   * while this runs. A running agent takes it live when its driver can;
   * otherwise it is restarted on the same conversation with the new options.
   */
  private async configure(p: ChatV2ParamsByMethod['configure']): Promise<Result<'configure'>> {
    let live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    await live.drained;
    while (live.resting) { await live.resting; await live.drained; }
    live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    const { record } = live;
    const handedOff = handedOffRefusal(record);
    if (handedOff) return handedOff;
    const caps = CHATV2_AGENT_CAPS[record.agent];
    if (p.model !== undefined && p.model !== '' && !CHATV2_MODEL.test(p.model)) return chatV2Error('invalid-params', 'Invalid model.');
    if (p.effort !== undefined && p.effort !== '' && !caps.efforts.includes(p.effort)) return chatV2Error('invalid-params', 'This agent does not take that effort level.');
    if (sessionNeedsInput(record.session)) return chatV2Error('needs-input', 'Answer the pending request first.');
    if (record.session.busy || live.sending || live.starting) return chatV2Error('turn-running', 'The agent is still working.');
    if (live.unreaped) return chatV2Error('driver-failed', 'The last agent process has not exited yet.');
    if (live.forceStopping) return chatV2Error('turn-running', 'The agent is being stopped.');
    const model = p.model ?? record.model;
    const effort = p.effort ?? record.session.modelSettings.effort ?? '';
    if (model === record.model && effort === (record.session.modelSettings.effort ?? '')) {
      return { ok: true, binding: this.binding(live), applied: live.driver ? 'live' : 'saved' };
    }
    // A resumed conversation of such an agent (Codex) keeps its last model and
    // effort, so with no agent running a reset to the default could only be
    // saved, never applied (the running driver refuses it the same way).
    const resumes = record.resumeExisting === true || record.session.blocks.some((b) => b.role === 'user');
    const toDefault = (model !== record.model && !model) || (effort !== (record.session.modelSettings.effort ?? '') && !effort);
    if (!live.driver && caps.resumeKeepsSettings && resumes && toDefault) {
      return chatV2Error('invalid-params', 'The agent does not take that model or effort.');
    }
    live.sending = true;
    // This change holds the send lock until release(); after that it belongs to whoever takes it next.
    const owner = live;
    let held = true;
    const release = () => { if (held) { held = false; owner.sending = false; } };
    try {
      const driver = live.driver;
      let applied: 'live' | 'restarted' | 'saved' = 'saved';
      if (driver) {
        let outcome: 'live' | 'restart' | 'refused' = 'restart';
        try {
          outcome = (await driver.configure?.({ model, effort })) ?? 'restart';
        } catch (error) {
          this.deps.log('warn', `[chatv2] ${record.paneId}: live model/effort change failed: ${String(error)}`);
        }
        if (live.closed || live.driver !== driver) return chatV2Error('driver-failed', 'The agent stopped.');
        // The agent said no to these options: a restart with them would fail the same way.
        if (outcome === 'refused') {
          // Part of the change may have landed first (the model, then the effort was refused): record what runs.
          const now = driver.settings?.();
          if (now && (now.model !== record.model || now.effort !== (record.session.modelSettings.effort ?? ''))) {
            record.model = now.model;
            release();
            this.stamp(live, { type: 'session.configChanged', model: now.model, modelSettings: { effort: now.effort } });
            await this.persistNow(live);
          }
          return chatV2Error('invalid-params', 'The agent does not take that model or effort.');
        }
        if (outcome === 'restart') {
          // Same conversation, new options. The record keeps the old ones until the new start succeeded.
          if (!(await this.stopDriver(live))) return chatV2Error('driver-failed', 'The agent did not stop, so the change waits for it.');
          if (live.closed) return chatV2Error('session-not-found', 'The chat was closed.');
          // No message yet, so no conversation to keep: a fresh session id, so an
          // agent that already wrote its session file is never asked to create it
          // again (Codex starts a new thread either way and reports its id).
          const fresh = !record.resumeExisting && !record.session.blocks.some((b) => b.role === 'user');
          if (fresh) record.providerSessionId = randomUUID();
          const started = await this.startDriver(live, { model, effort });
          if (!started.ok) {
            // Back on what ran before, once, so the chat is not left failed by a change; the change's error is the answer.
            // A fresh chat takes another id: the failed start may have written a session under the last one.
            if (!live.closed && !live.driver && !live.unreaped) {
              if (fresh) record.providerSessionId = randomUUID();
              if ((await this.startDriver(live)).ok) await this.persistNow(live);
            }
            return started;
          }
        }
        applied = outcome === 'live' ? 'live' : 'restarted';
      }
      // What the agent runs with now (a level it refused at start falls back to its default).
      const now = live.driver?.settings?.() ?? { model, effort };
      record.model = now.model;
      // Free before the stamp, so a send that answers this change's event is not refused as a running turn.
      release();
      this.stamp(live, { type: 'session.configChanged', model: now.model, modelSettings: { effort: now.effort } });
      await this.persistNow(live);
      return { ok: true, binding: this.binding(live), applied };
    } finally {
      release();
    }
  }

  /** The skills and commands the chat's agent offers in the chat's folder, with the env its driver gets. */
  private async skills(p: ChatV2ParamsByMethod['skills']): Promise<Result<'skills'>> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    const pane = this.deps.sessionManager.getSession(p.paneId);
    if (!pane) return chatV2Error('pane-not-found', 'That pane is gone.');
    let env: Record<string, string>;
    try {
      env = buildDriverEnv(p.paneId, pane.meta.env, process.env);
    } catch {
      return { ok: true, catalog: { skills: [], state: 'unavailable' } };
    }
    const load = this.deps.loadSkills ?? loadChatSkills;
    const catalog = await load(live.record.agent, live.record.session.cwd, env).catch(() => ({ skills: [], state: 'unavailable' as const }));
    return { ok: true, catalog };
  }

  private async send(p: ChatV2ParamsByMethod['send']): Promise<Result<'send'>> {
    let live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    // Driver output still queued (a decision being recorded, an exit) is
    // folded first, so a new turn never lands before the end of the last one.
    await live.drained;
    // The idle stop began since call() looked.
    while (live.resting) { await live.resting; await live.drained; }
    live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    if (p.epoch !== live.epoch) return chatV2Error('stale-epoch', 'The transcript changed; load it again.');
    const attachmentPaths = p.attachments ?? [];
    const digest = sendDigest(p.text, attachmentPaths);
    const earlier = live.record.sends.find((s) => s.clientMessageId === p.clientMessageId);
    if (earlier) {
      return earlier.digest === digest
        ? { ok: true, clientMessageId: p.clientMessageId, seq: earlier.seq, duplicate: true }
        : chatV2Error('client-message-conflict', 'This message id was already used for another message.');
    }
    const handedOff = handedOffRefusal(live.record);
    if (handedOff) return handedOff;
    if (sessionNeedsInput(live.record.session)) return chatV2Error('needs-input', 'Answer the pending request first.');
    if (live.record.session.busy || live.sending || live.starting) return chatV2Error('turn-running', 'The agent is still working.');
    if (live.unreaped) return chatV2Error('driver-failed', 'The last agent process has not exited yet.');
    if (live.forceStopping) return chatV2Error('turn-running', 'The agent is being stopped.');
    const attachments = this.checkAttachments(attachmentPaths);
    if (!attachments) return chatV2Error('attachment-refused', 'An attachment could not be used.');
    live.sending = true;
    try {
      if (!live.driver) {
        const started = await this.startDriver(live);
        if (!started.ok) return started;
      }
      const driver = live.driver;
      if (!driver || live.closed) return chatV2Error('driver-failed', 'The agent stopped.');
      // From before the save, so a Stop during it is not missed.
      const held = driver.ready?.() ?? null;
      held?.catch(() => undefined);
      this.stamp(live, {
        type: 'user.message',
        text: p.text,
        ...(attachments.length ? { attachments } : {}),
        clientMessageId: p.clientMessageId,
      });
      const seq = live.record.seq;
      const entry: ChatV2StoredRecord['sends'][number] = { clientMessageId: p.clientMessageId, digest, seq, ...(held ? { held: true as const } : {}) };
      live.record.sends.push(entry);
      if (live.record.sends.length > CHATV2_SEND_LEDGER_MAX) live.record.sends.splice(0, live.record.sends.length - CHATV2_SEND_LEDGER_MAX);
      // The turn reaches the agent only once it is on disk: a ledger that was
      // never saved could not answer a retry after a restart.
      const current = live;
      const failTurn = (message: string): void => {
        current.record.sends = current.record.sends.filter((s) => s !== entry);
        this.stamp(current, { type: 'session.error', message });
        this.stamp(current, { type: 'turn.ended', outcome: 'failed' });
      };
      const undelivered = (error: unknown): Result<'send'> => {
        failTurn(`The message could not be delivered: ${error instanceof Error ? error.message : String(error)}`);
        return chatV2Error('driver-failed', 'The message could not be delivered to the agent.');
      };
      let saved = await this.persistNow(live);
      if (saved && held) {
        try {
          await held;
        } catch (error) {
          return undelivered(error);
        }
        delete entry.held;
        saved = await this.persistNow(live);
      }
      if (!saved) {
        failTurn('The message could not be saved, so it was not sent.');
        return chatV2Error('driver-failed', 'The message could not be saved.');
      }
      // A terminal took the conversation (terminalHolds) or the driver went during the save or the wait.
      if (live.record.state !== 'active' || live.driver !== driver) {
        failTurn('The message was not sent: the agent stopped.');
        return handedOffRefusal(live.record) ?? chatV2Error('driver-failed', 'The agent stopped.');
      }
      try {
        await driver.send({ text: p.text, attachments: attachments.map((a) => ({ path: a.path, mimeType: a.mimeType, kind: a.kind })) });
      } catch (error) {
        // Off the ledger: a retry with the same id is a new attempt, not a duplicate.
        return undelivered(error);
      }
      return { ok: true, clientMessageId: p.clientMessageId, seq };
    } finally {
      live.sending = false;
    }
  }

  private async interrupt(p: ChatV2ParamsByMethod['interrupt']): Promise<Result<'interrupt'>> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    // The caller's guards, checked in the same synchronous step as the write.
    if (p.epoch !== undefined && p.epoch !== live.epoch) return chatV2Error('stale-epoch', 'The transcript changed; load it again.');
    if (!live.driver || !live.record.session.busy) return { ok: true, interrupted: false };
    if (p.turnId !== undefined && openTurnId(live.record.session) !== p.turnId) return { ok: true, interrupted: false };
    // Armed whatever the agent says: a turn the host holds open must end, or be offered a force stop.
    this.armStopTimer(live);
    try {
      return { ok: true, interrupted: await live.driver.interrupt() };
    } catch {
      return chatV2Error('driver-failed', 'The agent did not take the stop request.');
    }
  }

  // Mirrors T3 Code's unresponsive-interrupt mark and force stop (MIT, see THIRD_PARTY_NOTICES).
  /**
   * Start the stop grace period for the open turn (a repeated Stop keeps the
   * first deadline). Past it, a turn still open is marked `stop.overdue`.
   */
  private armStopTimer(live: Live): void {
    if (live.stopTimer) return;
    const turnId = openTurnId(live.record.session);
    live.stopTimer = setTimeout(() => {
      live.stopTimer = null;
      const { session } = live.record;
      if (live.closed || !session.busy || session.stopOverdue || openTurnId(session) !== turnId) return;
      // Behind any driver output still queued, so a turn end already on its way wins.
      this.enqueue(live, { kind: 'stamp', event: { type: 'stop.overdue' } });
    }, CHATV2_STOP_GRACE_MS);
    live.stopTimer.unref?.();
  }

  private clearStopTimer(live: Live): void {
    if (!live.stopTimer) return;
    clearTimeout(live.stopTimer);
    live.stopTimer = null;
  }

  /**
   * Stop for an agent that ignores `interrupt`: the open turn ends as
   * interrupted first (so the driver's exit folds as a no-op, not `failed`),
   * its decisions are settled, then the driver's process tree is stopped the
   * way close does it. The record stays; the next send starts a driver that
   * resumes the conversation (startDriver).
   */
  private async forceStop(p: ChatV2ParamsByMethod['forceStop']): Promise<Result<'forceStop'>> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    if (p.epoch !== undefined && p.epoch !== live.epoch) return chatV2Error('stale-epoch', 'The transcript changed; load it again.');
    // Not `stopped: false`: the turn is not over yet, so the view keeps offering the force stop.
    if (live.forceStopping) return chatV2Error('turn-running', 'The agent is already being stopped.');
    // A turn already ended by an earlier force stop whose process did not exit: kill it again.
    const retry = !live.record.session.busy && live.unreaped && !!live.driver;
    if (!live.record.session.busy && !retry) return { ok: true, stopped: false };
    if (!retry && p.turnId !== undefined && openTurnId(live.record.session) !== p.turnId) return { ok: true, stopped: false };
    // send() is between its user turn and the driver write: its own failure path would end the turn.
    if (live.sending) return chatV2Error('turn-running', 'The message is still being sent. Try again in a moment.');
    this.deps.log('info', `[chatv2] force stopping the turn on ${live.record.paneId}`);
    this.clearStopTimer(live);
    live.forceStopping = true;
    const driver = live.driver;
    live.supersededDriver = driver;
    const held = [...live.decisions.values()];
    let stopped: boolean;
    try {
      if (!retry) {
        // The turn's cards and question settle as cancelled, as when the agent drops them.
        for (const h of held) {
          this.enqueue(live, {
            kind: 'stamp',
            event: h.kind === 'permission'
              ? { type: 'approval.resolved', requestId: h.requestId, decision: 'cancelled' }
              : { type: 'question.resolved', requestId: h.requestId, decision: 'cancelled' },
          });
        }
        this.enqueue(live, { kind: 'stamp', event: { type: 'turn.ended', outcome: 'interrupted' } });
        // Off the books before the stop's wait, so no answer reaches the agent meanwhile.
        await this.expireDecisions(live, 'turn-ended');
      }
      stopped = await this.stopDriver(live);
      await live.drained;
      // Decisions that were still being recorded when the turn ended: their
      // registry cards may have been made after the expiry above. No other
      // driver can have raised one: no turn starts while this runs.
      if (live.driver === null || live.driver === driver) await this.expireDecisions(live, 'turn-ended');
      const registry = this.deps.approvals();
      for (const h of held) {
        if (h.registryId) await registry?.expireNative(live.record.paneId, h.native, 'turn-ended').catch(() => undefined);
      }
    } finally {
      live.forceStopping = false;
    }
    await this.persistNow(live);
    if (!stopped) return chatV2Error('driver-failed', 'The agent did not exit. Try again.');
    return { ok: true, stopped: true };
  }

  private async answer(p: ChatV2ParamsByMethod['answer']): Promise<Result<'answer'>> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    // An answer racing the registry call waits for it, then re-reads: a close
    // or an exit meanwhile drops the decision.
    await live.decisions.get(p.requestId)?.recorded;
    const held = live.decisions.get(p.requestId);
    // Allowed for another text than the one that waits now. Nothing is awaited
    // between this and the two answer paths, and both refuse a card replaced later.
    if (held?.kind === 'permission' && p.decision === 'allow') {
      if (p.digest === undefined ? held.cut : p.digest !== held.digest) {
        return chatV2Error('approval-refused', p.digest === undefined ? 'request-not-shown' : 'prompt-changed');
      }
    }
    if (held?.desktopOnly) return this.answerDesktopOnly(live, p, held);
    const registry = this.deps.approvals();
    if (!held || held.failClosed || !held.registryId || !registry) {
      return chatV2Error('approval-not-found', 'That request is no longer waiting.');
    }
    const result = await registry.answerNativeFromDesktop({
      sessionId: live.record.paneId,
      native: held.native,
      decision: p.decision === 'allow' ? 'approve' : 'deny',
      ...(p.answers ? { answers: p.answers } : {}),
    });
    if (result.ok) return { ok: true };
    if (result.reason === 'not-found') return chatV2Error('approval-not-found', 'That request is no longer waiting.');
    return chatV2Error('approval-refused', result.reason);
  }

  /**
   * The desktop's answer to a card on the `none` channel: no phone can allow
   * it, so it goes straight to the driver, under the same arming delay and
   * one answer at a time; the registry's view-only card is then settled.
   */
  private async answerDesktopOnly(live: Live, p: ChatV2ParamsByMethod['answer'], held: HeldDecision): Promise<Result<'answer'>> {
    if (this.deps.now() - held.notedAt < CHATV2_ANSWER_ARM_MS) return chatV2Error('approval-refused', 'answer-too-soon');
    if (held.answering) return chatV2Error('approval-refused', 'already-answered');
    const driver = live.driver;
    if (!driver) return chatV2Error('approval-not-found', 'That request is no longer waiting.');
    held.answering = true;
    try {
      if (p.decision === 'allow' && !(await this.stillAsShown(live, held, true))) {
        return live.decisions.has(held.requestId) ? chatV2Error('approval-refused', 'prompt-changed') : chatV2Error('approval-not-found', 'That request is no longer waiting.');
      }
      const reply: NativeDecisionReply = {
        decision: p.decision === 'allow' ? 'approve' : 'deny',
        formKind: held.kind,
        ...(p.answers && held.kind === 'questions' ? { answers: p.answers } : {}),
        ...(held.revision !== undefined ? { revision: held.revision } : {}),
      };
      const outcome = await this.settleAnswer(live, held, driver, reply);
      if (outcome === 'ok') {
        void this.deps.approvals()?.settleFromDesktop(live.record.paneId, held.native, reply.decision);
        return { ok: true };
      }
      if (outcome !== 'not-found') return chatV2Error('approval-refused', 'answer-uncertain');
      void this.deps.approvals()?.expireNative(live.record.paneId, held.native, 'answered-locally');
      return chatV2Error('approval-not-found', 'That request is no longer waiting.');
    } finally {
      held.answering = false;
    }
  }

  /**
   * Hand the conversation to the anchor shell's TUI (handoff.ts). Refused
   * while a turn runs or waits on the user: stop it first. On success the
   * record is the `handed-off` tombstone; a refusal after the driver stopped
   * leaves it `stopped`, and the next send restarts it.
   */
  private async toTerminal(p: ChatV2ParamsByMethod['toTerminal']): Promise<Result<'toTerminal'>> {
    let live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    await live.drained;
    while (live.resting) { await live.resting; await live.drained; }
    live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    const handedOff = handedOffRefusal(live.record);
    if (handedOff) return handedOff;
    if (!CHATV2_AGENT_CAPS[live.record.agent].terminalHandoff) return chatV2Error('handoff-refused', 'Only a Claude chat can continue in the terminal.');
    const { session } = live.record;
    if (session.busy || sessionNeedsInput(session) || live.sending || live.starting || live.forceStopping) {
      return chatV2Error('handoff-refused', 'The agent is still working. Stop the turn first.');
    }
    const current = live;
    current.generation += 1;
    const driver = current.driver;
    const result = await handOffToTerminal({
      paneFree: this.deps.paneFree,
      writeToPane: this.deps.writeToPane,
      processIdentity: this.deps.processIdentity,
      ...(this.deps.processProbe ? { probe: this.deps.processProbe } : {}),
      promptRevision: (paneId) => this.promptRevision(paneId),
      shellKind: (paneId) => this.shellKind(paneId),
      persist: async (record) => {
        const previous = current.record;
        current.record = record;
        if (!(await this.persistNow(current))) {
          current.record = previous;
          throw new Error('save failed');
        }
      },
    }, {
      record: current.record,
      driver: driver ? {
        pid: driver.pid,
        stop: async () => {
          if (!(await this.stopDriver(current))) throw new Error('the driver did not stop');
        },
      } : null,
    });
    if (result.record) current.record = result.record;
    if (!result.ok) return { ok: false, error: result.error };
    // A visible boundary, and the push that carries the `handed-off` binding.
    this.stamp(current, { type: 'status', text: 'Continued in the terminal.' });
    void this.persistNow(current);
    return { ok: true };
  }

  /**
   * Terminal → chat (fromTerminal.ts holds the TUI half). The pane is
   * reserved in memory (no `create`, no launch or resume line typed in) and
   * its keyboard held from the first check to the driver's start. The record
   * is persisted only once the TUI is proved gone, and the driver re-checks
   * the pane after it spawned. A refusal after the stop leaves the pane's
   * resume binding, so the terminal's Resume reopens the conversation; a
   * record whose driver failed to start is dropped only once that process is
   * proved gone.
   */
  private async fromTerminal(p: ChatV2ParamsByMethod['fromTerminal']): Promise<Result<'fromTerminal'>> {
    // The terminal side is Claude's only (fromTerminal.ts).
    const held = this.byPane.get(p.paneId);
    if (held && !CHATV2_AGENT_CAPS[held.record.agent].terminalHandoff) return chatV2Error('handoff-refused', 'Only a Claude conversation moves between the terminal and a chat.');
    const terminal = this.deps.terminal;
    if (!terminal) return chatV2Error('unavailable', 'Continuing in chat is unavailable.');
    const pane = this.deps.sessionManager.getSession(p.paneId);
    if (!pane) return chatV2Error('pane-not-found', 'That pane is gone.');
    if (p.preview) {
      const existing = this.byPane.get(p.paneId);
      if (existing && existing.record.state !== 'handed-off') return chatV2Error('already-exists', 'This pane already has a chat.');
      if (this.reserved.has(p.paneId)) return chatV2Error('handoff-refused', 'This pane is already moving into a chat.');
      const env = await this.moveEnv(pane.meta.env, p.paneId);
      if (!env.ok) return env;
      const checked = await checkTerminal(this.fromTerminalDeps(terminal), p.paneId, { tombstone: !!existing, configDir: env.configDir });
      if (!checked.ok) return checked;
      return { ok: true, processes: describeProcesses(checked.tree?.descendants ?? []) };
    }
    if (!beginPaneMove(p.paneId)) return chatV2Error('handoff-refused', 'This pane is already moving between the terminal and a chat.');
    try {
      const releaseKeyboard = terminal.holdKeyboard(p.paneId);
      if (!releaseKeyboard) return chatV2Error('handoff-refused', 'Something is typing into this pane. Try again in a moment.');
      this.reserved.add(p.paneId);
      claimChatV2Pane(p.paneId);
      try {
        return await this.moveIntoChat(terminal, p.paneId);
      } finally {
        releaseKeyboard();
        this.reserved.delete(p.paneId);
        if (!this.byPane.has(p.paneId)) releaseChatV2Pane(p.paneId);
      }
    } finally {
      endPaneMove(p.paneId);
    }
  }

  private async moveIntoChat(terminal: ChatV2TerminalDeps, paneId: string): Promise<Result<'fromTerminal'>> {
    const pane = this.deps.sessionManager.getSession(paneId);
    if (!pane) return chatV2Error('pane-not-found', 'That pane is gone.');
    const existing = this.byPane.get(paneId) ?? null;
    if (existing && existing.record.state !== 'handed-off') return chatV2Error('already-exists', 'This pane already has a chat.');
    // Everything the driver can fail on without spawning, before the TUI is touched.
    const env = await this.moveEnv(pane.meta.env, paneId);
    if (!env.ok) return env;
    const deps = this.fromTerminalDeps(terminal);
    // 1. Check.
    const checked = await checkTerminal(deps, paneId, { tombstone: !!existing, configDir: env.configDir });
    if (!checked.ok) return checked;
    // 2-3. Stop and prove.
    const keyMark = pane.bridge.getKeyInputRevision();
    const released = await releaseTerminal(deps, paneId, checked);
    if (!released.ok) return released;
    // The keys typed so far went to the TUI wmux just stopped, not to the
    // shell: the prompt it leaves reads empty, so the chat can come back.
    if (released.stopped && this.deps.sessionManager.getSession(paneId) === pane) pane.bridge.rebaseShellKeyInput(keyMark);
    const stoppedFail = (message: string) => chatV2Error('handoff-refused', released.stopped ? `${STOPPED_PREFIX} ${message}` : message);
    if (this.disposed || this.deps.sessionManager.getSession(paneId) !== pane) return stoppedFail('The pane closed.');
    if ((this.byPane.get(paneId) ?? null) !== existing) return stoppedFail('The pane\u2019s chat changed meanwhile.');

    // 4. The record: a tombstone comes back for its own conversation; one the
    // terminal moved on from (`/clear`, another session) gives way to a new record.
    const { binding } = released;
    const revived = existing && existing.record.providerSessionId === binding.sessionId ? existing : null;
    const before = revived ? (JSON.parse(JSON.stringify(revived.record)) as ChatV2StoredRecord) : null;
    // After an undo the replaced tombstone (left untouched) is the pane's record again.
    const restore = (): void => { if (existing && !revived && !this.byPane.has(paneId)) this.byPane.set(paneId, existing); };
    let live: Live | null = null;
    try {
      live = revived ?? this.newLive(this.recordFromTerminal(paneId, binding));
      if (revived) this.revive(revived, binding);
      // A send or a close waits for the start below (`starting`).
      live.starting = true;
      this.byPane.set(paneId, live);
      if (!(await this.persistNow(live))) {
        live.starting = false;
        await this.undoMove(live, before);
        restore();
        return stoppedFail('The chat could not be saved.');
      }

      // 5. Start the driver: startDriver re-checks the pane before and after the spawn.
      const started = await this.startDriver(live);
      if (!started.ok) {
        const dropped = await this.dropFailedStart(live, before);
        if (dropped) restore();
        else if (existing && !revived) await this.retire(existing);
        const why = started.error.message;
        return stoppedFail(dropped ? why : `${why} Its process may still be running; the chat was kept so wmux can stop it.`);
      }
    } catch (error) {
      // Nothing above throws by design; if something does, the same rollback runs.
      this.deps.log('error', `[chatv2] move into chat on ${paneId}: ${String(error)}`);
      if (live && this.byPane.get(paneId) === live) {
        live.starting = false;
        if (await this.dropFailedStart(live, before).catch(() => false)) restore();
      }
      return stoppedFail('The chat could not start.');
    }
    if (existing && !revived) await this.retire(existing);
    this.stamp(live, { type: 'status', text: revived ? 'Back from the terminal. Turns made there are not shown here.' : 'Continued from the terminal.' });
    void this.persistNow(live);
    return { ok: true, binding: this.binding(live) };
  }

  /** A tombstone another record replaced: off the pane and out of the store. */
  private async retire(live: Live): Promise<void> {
    live.closed = true;
    this.clearStopTimer(live);
    live.batcher.dispose();
    if (live.persistTimer) clearTimeout(live.persistTimer);
    await live.saveChain;
    try {
      this.store.remove(live.record.chatSessionId);
    } catch (error) {
      this.deps.log('warn', `[chatv2] could not remove record ${live.record.chatSessionId}: ${String(error)}`);
    }
  }

  /** The driver env a move would start with (as startDriver builds it), and the Claude config dir it names. */
  private async moveEnv(paneEnv: Record<string, string>, paneId: string): Promise<{ ok: true; configDir: string } | { ok: false; error: ChatV2Error }> {
    let env: Record<string, string>;
    try {
      env = buildDriverEnv(paneId, paneEnv, process.env);
      env.PATH = (await agentExecEnv(env)).PATH ?? env.PATH;
    } catch (error) {
      return chatV2Error('driver-unavailable', error instanceof DriverEnvError ? error.message : 'The chat agent could not be prepared.');
    }
    const win = (this.deps.platform ?? process.platform) === 'win32';
    const isFile = (file: string) => !!this.fromTerminalFiles().stat(file);
    const found = this.deps.claudeOnPath || !win
      ? await (this.deps.claudeOnPath ?? ((p: string) => whichOnPath('claude', p)))(env.PATH ?? '').catch(() => undefined)
      : claudeForWindowsChat(env, isFile);
    if (!found) return chatV2Error('driver-unavailable', 'Claude Code is not installed where the chat can run it.');
    const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(env.HOME || os.homedir(), '.claude');
    return { ok: true, configDir };
  }

  private fromTerminalDeps(terminal: ChatV2TerminalDeps): FromTerminalDeps {
    return {
      ...terminal,
      ...this.fromTerminalFiles(),
      // A chat in another pane on the same conversation holds it as much as a TUI does.
      otherOwners: (paneId, sessionId) => [...terminal.otherOwners(paneId, sessionId), ...this.chatHolders(paneId, sessionId)],
      paneFree: this.deps.paneFree,
      shellKind: (paneId) => this.shellKind(paneId),
      platform: this.deps.platform ?? process.platform,
      ...(this.deps.moveTiming?.quietMs !== undefined ? { quietMs: this.deps.moveTiming.quietMs } : {}),
      ...(this.deps.moveTiming?.freeWaitMs !== undefined ? { freeWaitMs: this.deps.moveTiming.freeWaitMs } : {}),
    };
  }

  private fromTerminalFiles(): Pick<FromTerminalDeps, 'stat' | 'isDirectory' | 'realpath'> {
    return this.deps.fs ?? {
      stat: (file: string) => {
        try {
          const st = fs.statSync(file);
          return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino } : null;
        } catch {
          return null;
        }
      },
      isDirectory: (dir: string) => {
        try { return fs.statSync(dir).isDirectory(); } catch { return false; }
      },
      realpath: (p: string) => fs.realpathSync.native(p),
    };
  }

  /** A new record for the TUI's conversation: the same session id, its folder, its permission mode. */
  private recordFromTerminal(paneId: string, binding: ResumeBinding): ChatV2StoredRecord {
    const chatSessionId = randomUUID();
    // Only bypass carries over; any other mode (plan, acceptEdits) asks, never less.
    const mode = binding.permissionMode === 'bypassPermissions' ? 'bypass' : 'default';
    return {
      version: 1,
      paneId,
      chatSessionId,
      agent: 'claude',
      mode,
      model: '',
      state: 'active',
      providerSessionId: binding.sessionId,
      resumeExisting: true,
      seq: 0,
      session: newChatSession({ id: chatSessionId, harness: 'claude', cwd: binding.cwd, model: '', runtimeMode: mode }),
      bodies: {},
      sends: [],
      savedAt: this.deps.now(),
    };
  }

  /** Bring a `handed-off` tombstone back for the TUI's conversation, under a new epoch. */
  private revive(live: Live, binding: ResumeBinding): void {
    const mode = binding.permissionMode === 'bypassPermissions' ? 'bypass' : 'default';
    live.record.state = 'active';
    delete live.record.continuedIn;
    live.record.providerSessionId = binding.sessionId;
    live.record.resumeExisting = true;
    live.record.mode = mode;
    live.record.session = { ...live.record.session, cwd: binding.cwd, runtimeMode: mode };
    live.shadow = { ...live.shadow, cwd: binding.cwd, runtimeMode: mode };
    live.batchBase = live.record.session;
    delete live.record.process;
    live.error = undefined;
    live.failed = false;
    live.epoch = newEpoch();
  }

  /** Undo step 4 after nothing was started: drop the new record, or put the tombstone back. */
  private async undoMove(live: Live, before: ChatV2StoredRecord | null): Promise<void> {
    if (before) {
      // A new epoch: the attempt may have stamped events past the tombstone's seq.
      live.record = before;
      live.shadow = before.session;
      live.batchBase = before.session;
      live.epoch = newEpoch();
      live.error = undefined;
      live.failed = false;
      this.stamp(live, { type: 'status', text: 'The chat could not start. The conversation stays in the terminal.' });
      await this.persistNow(live);
      return;
    }
    live.closed = true;
    live.batcher.dispose();
    if (live.persistTimer) clearTimeout(live.persistTimer);
    await live.saveChain;
    if (this.byPane.get(live.record.paneId) === live) this.byPane.delete(live.record.paneId);
    this.releasePaneState(live.record.paneId);
    try {
      this.store.remove(live.record.chatSessionId);
    } catch (error) {
      this.deps.log('warn', `[chatv2] could not remove record ${live.record.chatSessionId}: ${String(error)}`);
    }
  }

  /**
   * After a failed start: undo the record only once the driver it spawned (if
   * any) is proved gone. Otherwise the record stays, stopped, with what the
   * sweep needs to stop that process later. True when undone.
   */
  private async dropFailedStart(live: Live, before: ChatV2StoredRecord | null): Promise<boolean> {
    const pid = live.lastPid;
    let gone = !live.unreaped && !live.driver;
    if (gone && pid !== undefined) {
      const probe = { processIdentity: this.deps.processIdentity, ...(this.deps.processProbe ? { probe: this.deps.processProbe } : {}) };
      gone = (await driverState(probe, pid, live.record).catch(() => 'unknown' as const)) === 'gone';
    }
    if (!gone) {
      if (pid !== undefined && !live.record.process) {
        const identity = await this.deps.processIdentity(pid).catch(() => null);
        if (identity?.startTime) live.record.process = { pid, startTime: identity.startTime, marker: live.lastMarker ?? live.record.providerSessionId };
      }
      await this.persistNow(live);
      return false;
    }
    await this.undoMove(live, before);
    return true;
  }

  /**
   * The anchor shell's input revision while it sits at an empty prompt (shell
   * integration seen, no command running), or null. cmd.exe has no prompt
   * integration, so it never reads as empty.
   */
  private promptRevision(paneId: string): number | null {
    const pane = this.deps.sessionManager.getSession(paneId);
    if (!pane || pane.promptLog.size === 0 || pane.promptLog.isCommandRunning()) return null;
    return pane.bridge.isEmptyShellPrompt() ? pane.bridge.getInputRevision() : null;
  }

  /**
   * The resume command's grammar for the pane's shell: PowerShell, or a POSIX
   * shell (zsh, bash, and any other non-Windows shell). Null for cmd.exe and
   * other Windows shells, and for WSL panes, whose `claude` and paths live in
   * the distro.
   */
  private shellKind(paneId: string): 'posix' | 'pwsh' | null {
    const pane = this.deps.sessionManager.getSession(paneId);
    if (!pane || pane.meta.wslTarget) return null;
    const shell = classifyShell(pane.meta.cmd ?? '');
    if (shell === 'pwsh') return 'pwsh';
    if (shell === 'bash' || shell === 'zsh') return 'posix';
    return (this.deps.platform ?? process.platform) === 'win32' ? null : 'posix';
  }

  private async close(p: ChatV2ParamsByMethod['close']): Promise<Result<'close'>> {
    const live = this.liveFor(p.paneId, p.chatSessionId);
    if (!live) return chatV2Error('session-not-found', 'No chat for this pane.');
    live.closed = true;
    live.generation += 1;
    if (!(await this.stopDriver(live))) {
      // Still running: keep the record (and the process identity the next
      // daemon start sweeps by) rather than forget a live agent.
      live.closed = false;
      // A replay meanwhile read it as closed: it still holds the pane.
      this.publishPaneState(live);
      return chatV2Error('driver-failed', 'The agent did not stop. Try again.');
    }
    await this.expireDecisions(live, 'session-start');
    this.clearStopTimer(live);
    live.batcher.flush();
    if (live.persistTimer) clearTimeout(live.persistTimer);
    live.batcher.dispose();
    await live.saveChain;
    this.byPane.delete(p.paneId);
    this.releasePaneState(p.paneId);
    releaseChatV2Pane(p.paneId);
    try {
      this.store.remove(live.record.chatSessionId);
    } catch (error) {
      this.deps.log('warn', `[chatv2] could not remove record ${live.record.chatSessionId}: ${String(error)}`);
    }
    return { ok: true };
  }

  // --- native answers (desktop and phone both land here) -----------------

  async answerNative(native: NativeDecisionRef, reply: NativeDecisionReply, paneId: string): Promise<NativeDecisionOutcome> {
    const live = this.byPane.get(paneId);
    if (!live || live.closed || native.via !== 'chat-v2' || native.adapter !== live.record.agent) return 'not-found';
    if (native.threadId !== live.record.chatSessionId || native.relayId !== live.epoch) return 'not-found';
    const held = [...live.decisions.values()].find((h) => h.native.requestId === native.requestId);
    const driver = live.driver;
    if (!held || held.failClosed || !driver) return 'not-found';
    if (held.desktopOnly && !(held.phoneMayDeny && reply.decision === 'deny')) return 'not-found';
    // The record answered is the card the driver raised last: a request raised
    // again (its diff changed) has a new revision and a new record.
    if (native.digest !== held.native.digest) return 'changed';
    // The desktop's own answer to such a card does not pass the registry's claim.
    if (held.answering) return 'unavailable';
    const { atDesktop, ...answer } = reply;
    if (answer.decision === 'approve' && !(await this.stillAsShown(live, held, atDesktop === true))) return 'changed';
    held.answering = held.desktopOnly;
    try {
      return await this.settleAnswer(live, held, driver, { ...answer, ...(held.revision !== undefined ? { revision: held.revision } : {}) });
    } finally {
      held.answering = false;
    }
  }

  /**
   * Whether the card still tells where its request leads: a link or a file may
   * have changed on disk since. If not, the request gets a new card. The
   * desktop's card tells only the links of a file edit, and a disk that does
   * not say in time does not hold its allow up.
   */
  private async stillAsShown(live: Live, held: HeldDecision, atDesktop: boolean): Promise<boolean> {
    const { asked, phone: shown } = held;
    if (asked.kind !== 'permission' || (!asked.files && (atDesktop || asked.folder === undefined))) return true;
    const driver = live.driver;
    const now = await phoneRequest(asked, live.record.session.cwd, this.deps.pathCheckMs);
    if (live.decisions.get(held.requestId) !== held || live.driver !== driver || !driver) return false;
    const same = atDesktop
      ? now.late || JSON.stringify(now.links) === JSON.stringify(shown?.links ?? [])
      : shown && !now.viewOnly && now.phoneText === shown.phoneText;
    if (same) return true;
    this.enqueue(live, { kind: 'decision', driver, decision: asked, again: held });
    return false;
  }

  /** Hand one reply to the driver; on `ok` / `not-found` the card settles in the transcript. */
  private async settleAnswer(live: Live, held: HeldDecision, driver: ChatV2Driver, reply: NativeDecisionReply): Promise<NativeDecisionOutcome> {
    const { requestId } = held;
    const outcome = await driver.answer(requestId, reply);
    if (outcome === 'ok' || outcome === 'not-found') {
      live.decisions.delete(requestId);
      const answered = reply.decision === 'approve'
        && (reply.answers ?? []).some((a) => a.keys.length > 0 || !!a.other?.trim());
      const event: HarnessEvent = held.kind === 'permission'
        ? { type: 'approval.resolved', requestId, decision: outcome === 'ok' ? (reply.decision === 'approve' ? 'allow' : 'deny') : 'cancelled' }
        : { type: 'question.resolved', requestId, decision: outcome === 'ok' ? (answered ? 'answered' : 'skipped') : 'cancelled' };
      this.enqueue(live, { kind: 'stamp', event });
    }
    return outcome;
  }

  // --- drivers ------------------------------------------------------------

  private newLive(record: ChatV2StoredRecord): Live {
    const live: Live = {
      record,
      shadow: record.session,
      epoch: newEpoch(),
      driver: null,
      starting: false,
      failed: false,
      stopping: false,
      sending: false,
      closed: false,
      decisions: new Map(),
      inbox: [],
      draining: false,
      drained: Promise.resolve(),
      exitPending: false,
      unreaped: false,
      generation: 0,
      saveChain: Promise.resolve(),
      savePending: null,
      batcher: new EventBatcher((events) => this.deliver(live, events)),
      batchBase: record.session,
      persistTimer: null,
      lastBindingKey: '',
      stopTimer: null,
      forceStopping: false,
      supersededDriver: null,
      driverTag: newEpoch(),
      activeAt: this.deps.now(),
      restTimer: null,
      resting: null,
      rested: false,
    };
    live.lastBindingKey = this.bindingKey(this.binding(live));
    return live;
  }

  /** Spawn the record's driver after re-checking the pane. A conversation with a turn resumes. */
  /** `options`: model and effort to start with instead of the record's (a `configure` not yet recorded). */
  private async startDriver(live: Live, options?: { model: string; effort: string }): Promise<{ ok: true } | { ok: false; error: ChatV2Error }> {
    const { record } = live;
    const pane = this.deps.sessionManager.getSession(record.paneId);
    if (!pane) return chatV2Error('pane-not-found', 'That pane is gone.');
    const handedOff = handedOffRefusal(record);
    if (handedOff) return handedOff;
    if (live.unreaped) return chatV2Error('driver-failed', 'The last agent process has not exited yet.');
    if (live.forceStopping) return chatV2Error('turn-running', 'The agent is being stopped.');
    // Only a pid this start spawns may decide a rollback (dropFailedStart).
    live.lastPid = undefined;
    live.lastMarker = undefined;
    const generation = ++live.generation;
    // A close or dispose that came in while this start was waiting wins.
    const superseded = (): boolean => live.closed || this.disposed || live.generation !== generation;
    live.starting = true;
    try {
      if (!(await this.paneOpen(record.paneId, live.rested))) {
        return chatV2Error('agent-running-in-pane', 'Something is running in this pane. Finish it first.');
      }
      if (superseded()) return chatV2Error('session-not-found', 'The chat was closed.');
      const resume = record.resumeExisting === true || record.session.blocks.some((b) => b.role === 'user');
      // Before the spawn, so a second app-server never even loads a thread a
      // terminal Codex has open; secondWriter checks again after it.
      if (resume && this.codexThreadHeld(record)) return chatV2Error('agent-running-in-pane', CODEX_THREAD_HELD);
      const fail = (message: string): { ok: false; error: ChatV2Error } => {
        this.deps.log('warn', `[chatv2] ${record.agent} driver failed to start on ${record.paneId}: ${message}`);
        live.failed = true;
        live.error = { code: 'driver-unavailable', message: message || 'The agent could not start.' };
        live.starting = false;
        if (record.seq > 0) this.stamp(live, { type: 'session.error', message: live.error.message });
        return { ok: false, error: { ...live.error } };
      };
      let env: Record<string, string>;
      try {
        env = buildDriverEnv(record.paneId, pane.meta.env, process.env);
        // The pane env has the PATH the app was launched with (launchd's, from
        // Finder or the Dock); the agent needs the login shell's.
        env.PATH = (await agentExecEnv(env)).PATH ?? env.PATH;
      } catch (error) {
        return fail(error instanceof DriverEnvError ? error.message : String(error));
      }
      if (superseded()) return chatV2Error('session-not-found', 'The chat was closed.');
      const driver = this.drivers(record.agent);
      if (!driver) return chatV2Error('driver-unavailable', `${record.agent} cannot run in chat.`);
      live.driver = driver;
      live.driverTag = newEpoch();
      try {
        await driver.start({
          cwd: record.session.cwd,
          env,
          mode: record.mode,
          model: options?.model ?? record.model,
          effort: options?.effort ?? record.session.modelSettings.effort ?? '',
          providerSession: { id: record.providerSessionId, mode: resume ? 'resume' : 'new' },
        }, {
          event: (event) => this.enqueue(live, { kind: 'event', driver, event }),
          decision: (decision) => this.enqueue(live, { kind: 'decision', driver, decision }),
          decisionGone: (requestId) => this.enqueue(live, { kind: 'gone', requestId }),
          exited: () => this.enqueue(live, { kind: 'exited', driver }),
        });
      } catch (error) {
        live.lastPid = driver.pid;
        live.lastMarker = driver.marker;
        if (live.driver === driver) live.driver = null;
        return fail(error instanceof Error ? error.message : String(error));
      }
      live.lastPid = driver.pid;
      live.lastMarker = driver.marker;
      if (live.driver !== driver) {
        // Stopped (close, dispose) or exited while starting: make sure nothing is left running.
        await driver.stop().catch(() => undefined);
        return chatV2Error('driver-failed', 'The agent exited during startup.');
      }
      const pid = driver.pid;
      if (pid !== undefined) {
        const identity = await this.deps.processIdentity(pid).catch(() => null);
        // Without a start time the sweep could never prove it is the same process.
        if (identity?.startTime) record.process = { pid, startTime: identity.startTime, marker: driver.marker ?? record.providerSessionId };
      }
      if (superseded()) {
        live.stopping = true;
        await this.stopDriver(live);
        return chatV2Error('session-not-found', 'The chat was closed.');
      }
      // The pane was free before the spawn, but the awaits since (the login
      // shell's PATH, the spawn itself) leave a gap: a `claude` typed into the
      // shell meanwhile would be a second writer. Checked again now.
      const crowded = await this.secondWriter(record, resume, pid, live.rested);
      if (crowded) {
        await this.stopDriver(live);
        return { ok: false, error: { ...fail(crowded).error, code: 'agent-running-in-pane' } };
      }
      live.failed = false;
      live.error = undefined;
      live.rested = false;
      live.activeAt = this.deps.now();
      this.armRestTimer(live);
      return { ok: true };
    } finally {
      live.starting = false;
      if (!live.closed && !this.disposed) void this.persistNow(live);
    }
  }

  /**
   * Why the driver just spawned for `record` is not the conversation's only
   * writer, or null: something runs in the pane's shell, or (on a resume)
   * another process carries the session id in its argv.
   */
  private async secondWriter(record: ChatV2StoredRecord, resume: boolean, pid: number | undefined, rested: boolean): Promise<string | null> {
    if (!(await this.paneOpen(record.paneId, rested).catch(() => false))) {
      return 'Something started in this pane while the chat was starting. The chat was stopped.';
    }
    const holder = resume ? await this.otherHolder(record, pid) : null;
    return holder && `${holder} The chat was stopped.`;
  }

  /** What else holds the record's conversation, or may hold it (a process that cannot be read); null when nothing does. */
  private async otherHolder(record: ChatV2StoredRecord, pid: number | undefined): Promise<string | null> {
    const chats = this.chatHolders(record.paneId, record.providerSessionId);
    if (chats.length) return 'This conversation is open in a chat in another pane.';
    if (this.codexThreadHeld(record)) return CODEX_THREAD_HELD;
    const scan = this.deps.terminal?.processesWithArg;
    if (!scan) return null;
    let others;
    try {
      others = (await scan(record.providerSessionId)).filter((e) => e.pid !== pid && e.ppid !== pid);
    } catch {
      return 'Could not confirm that the chat is the conversation’s only process.';
    }
    return others.length ? holdersRefusal(others) : null;
  }

  /**
   * The pane has room for this chat's agent: it runs nothing or, for a chat
   * whose own agent the host stopped for being idle (`rested`), nothing that
   * is an agent. What a person starts in the shell runs beside a loaded chat,
   * so it must not hold one that was only unloaded.
   */
  private async paneOpen(paneId: string, rested: boolean): Promise<boolean> {
    if (await this.deps.paneFree(paneId)) return true;
    return rested && !!this.deps.paneRunsAgent && !(await this.deps.paneRunsAgent(paneId).catch(() => true));
  }

  // --- idle rest ------------------------------------------------------------

  /** Look at the chat again once it could have been idle for the whole window. */
  private armRestTimer(live: Live, wait = this.idleRestMs): void {
    this.clearRestTimer(live);
    if (!live.driver || live.closed || this.disposed) return;
    live.restTimer = setTimeout(() => {
      live.restTimer = null;
      const left = this.idleRestMs - (this.deps.now() - live.activeAt);
      if (left > 0) { this.armRestTimer(live, Math.min(left, this.idleRestMs)); return; }
      void this.track(this.restIfIdle(live))
        .catch((error) => this.deps.log('warn', `[chatv2] resting ${live.record.paneId} failed: ${String(error)}`))
        // Kept, for whatever reason: looked at again after another window.
        .finally(() => { if (live.driver && !live.restTimer) this.armRestTimer(live); });
    }, wait);
    live.restTimer.unref?.();
  }

  private clearRestTimer(live: Live): void {
    if (live.restTimer) clearTimeout(live.restTimer);
    live.restTimer = null;
  }

  /** Nothing runs in the chat, waits on the person, or is being changed. */
  private quiet(live: Live): boolean {
    const { record } = live;
    return !!live.driver && record.state === 'active' && !live.closed && !this.disposed
      && !record.session.busy && !sessionNeedsInput(record.session) && live.decisions.size === 0
      && !live.sending && !live.starting && !live.stopping && !live.forceStopping && !live.unreaped && !live.exitPending
      && !live.draining && live.inbox.length === 0
      && !this.reserved.has(record.paneId) && !isPaneMoving(record.paneId) && !!this.deps.sessionManager.getSession(record.paneId);
  }

  /**
   * Stop the driver of a chat nobody has used for the idle window, as the
   * chat after a daemon restart is: a record with no process, which the next
   * message resumes. Kept when anything runs or waits in it, when the driver
   * cannot say the conversation is safe to stop (canRest), or when the next
   * message could not start it again in this pane.
   */
  private async restIfIdle(live: Live): Promise<void> {
    const { driver, activeAt, record } = live;
    if (!driver?.canRest || !this.quiet(live)) return;
    const spoken = record.resumeExisting === true || record.session.blocks.some((b) => b.role === 'user');
    if (!(await this.paneOpen(record.paneId, true))) return;
    if (!(await driver.canRest(spoken))) return;
    // What the next message's start would refuse (secondWriter).
    if (spoken && await this.otherHolder(record, driver.pid)) return;
    // Used meanwhile (a send, a change, an event): not idle after all.
    if (live.driver !== driver || live.activeAt !== activeAt || !this.quiet(live)) return;
    this.deps.log('info', `[chatv2] stopping the idle ${record.agent} of ${record.paneId}; the next message resumes it`);
    const rest = (async () => {
      if (!(await this.stopDriver(live))) return;
      live.rested = true;
      // No message yet, so no conversation to resume: the next start opens a new
      // one, under an id the stopped agent has not already used.
      if (!spoken) record.providerSessionId = randomUUID();
      await live.drained;
      if (!live.closed) await this.persistNow(live);
    })();
    live.resting = rest;
    try {
      await rest;
    } finally {
      if (live.resting === rest) live.resting = null;
    }
  }

  /** A Codex record's thread is held by a terminal Codex, which talks to the shared app-server (its argv names no thread). */
  private codexThreadHeld(record: ChatV2StoredRecord): boolean {
    return CHATV2_AGENT_CAPS[record.agent].sharedServerThreads && (this.deps.codexThreadOwners?.(record.providerSessionId) ?? []).length > 0;
  }

  /** Stop the driver and wait until it is reaped. False: it did not exit, and it is kept. */
  private async stopDriver(live: Live): Promise<boolean> {
    const driver = live.driver;
    if (!driver) return !live.unreaped;
    live.stopping = true;
    try {
      await driver.stop();
    } catch (error) {
      this.deps.log('warn', `[chatv2] stopping the driver of ${live.record.paneId} failed: ${String(error)}`);
      // Kept, with its process identity, until its exit is seen.
      if (live.driver === driver) live.unreaped = true;
      return false;
    }
    if (live.driver === driver) this.onDriverGone(live, driver, null);
    return true;
  }

  /** The driver's process is gone (exit or stop). */
  private onDriverGone(live: Live, driver: ChatV2Driver, code: number | null | undefined): void {
    if (live.supersededDriver === driver) live.supersededDriver = null;
    if (live.driver !== driver) return;
    live.driver = null;
    live.exitPending = false;
    live.unreaped = false;
    delete live.record.process;
    if (!live.stopping) {
      live.error = { code: 'driver-failed', message: code === null || code === undefined ? 'The agent stopped.' : `The agent exited (code ${code}).` };
    }
    live.stopping = false;
    this.clearRestTimer(live);
    this.publishPaneState(live);
    void this.track(this.expireDecisions(live, 'pane-gone'));
  }

  /** Keep `work` for dispose() to wait for until it settles; its result and error stay the caller's. */
  private track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined);
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
    return work;
  }

  // --- intake: driver output in order, decisions recorded before their events

  private enqueue(live: Live, item: InboxItem): void {
    if (live.closed && item.kind !== 'exited') return;
    // The turn already ended as interrupted: nothing the dying agent says may reopen it.
    if (live.supersededDriver && (item.kind === 'decision' || item.kind === 'event') && item.driver === live.supersededDriver
      && !(item.kind === 'event' && item.event.type === 'session.ended')) {
      if (item.kind === 'decision') void item.driver.answer(item.decision.requestId, { decision: 'deny', formKind: item.decision.kind }).catch(() => 'unavailable');
      return;
    }
    if ((item.kind === 'exited' || (item.kind === 'event' && item.event.type === 'session.ended')) && item.driver === live.driver) {
      live.exitPending = true;
    }
    live.inbox.push(item);
    if (!live.draining) live.drained = this.drain(live);
  }

  private async drain(live: Live): Promise<void> {
    live.draining = true;
    try {
      for (let item = live.inbox.shift(); item; item = live.inbox.shift()) {
        try {
          if (item.kind === 'decision') {
            const { again } = item;
            if (again && live.decisions.get(item.decision.requestId) !== again) continue;
            await this.recordDecision(live, item.driver, item.decision);
            const held = live.decisions.get(item.decision.requestId);
            if (!again?.event || !held) continue;
            held.event = again.event;
            // The desktop's card carries the links too: it is raised again with them.
            if (held.digest !== again.digest || held.failClosed) this.take(live, { kind: 'event', driver: item.driver, event: again.event });
          }
          else this.take(live, item);
        } catch (error) {
          this.deps.log('error', `[chatv2] ${live.record.paneId}: ${String(error)}`);
        }
      }
    } finally {
      live.draining = false;
    }
  }

  private take(live: Live, item: Exclude<InboxItem, { kind: 'decision' }>): void {
    switch (item.kind) {
      case 'stamp':
        this.stamp(live, item.event);
        return;
      case 'gone': {
        const held = live.decisions.get(item.requestId);
        if (!held) return;
        live.decisions.delete(item.requestId);
        if (held.registryId) void this.deps.approvals()?.expireNative(live.record.paneId, held.native, 'answered-locally');
        this.stamp(live, held.kind === 'permission'
          ? { type: 'approval.resolved', requestId: item.requestId, decision: 'cancelled' }
          : { type: 'question.resolved', requestId: item.requestId, decision: 'cancelled' });
        return;
      }
      case 'exited':
        this.onDriverGone(live, item.driver, null);
        void this.persistNow(live);
        return;
      case 'event': {
        if (live.closed) return;
        const { event } = item;
        // The binding pushed with these already says `idle` / `stopped`.
        if (event.type === 'session.ended') this.onDriverGone(live, item.driver, event.code);
        // Claude can move the conversation to a new id; resume follows it. The
        // sweep keeps matching the id the process was started with (`marker`).
        if (event.type === 'session.providerBound' && item.driver === live.driver
          && event.providerSessionId !== live.record.providerSessionId) {
          if (CHATV2_PROVIDER_SESSION_ID.test(event.providerSessionId)) {
            live.record.providerSessionId = event.providerSessionId;
            void this.persistNow(live);
          } else {
            this.deps.log('warn', `[chatv2] ignored an unexpected session id on ${live.record.paneId}`);
          }
        }
        if (event.type === 'session.started' && item.driver === live.driver) {
          live.starting = false;
          live.failed = false;
          live.error = undefined;
        }
        const asked = event.type === 'approval.requested' || event.type === 'question.asked';
        const held = asked ? live.decisions.get(event.requestId) : undefined;
        let stamped: HarnessEvent = event;
        if (held && event.type === 'approval.requested') {
          held.event = event;
          if (event.request && held.request) stamped = { ...event, request: held.request };
        }
        // A card denied at once goes out in one push with its cancel, so no
        // client ever shows it as waiting.
        this.stamp(live, stamped, !!held?.failClosed);
        if (asked) {
          if (held?.failClosed) {
            live.decisions.delete(event.requestId);
            this.stamp(live, event.type === 'approval.requested'
              ? { type: 'approval.resolved', requestId: event.requestId, decision: 'cancelled' }
              : { type: 'question.resolved', requestId: event.requestId, decision: 'cancelled' });
          }
        }
        if (event.type === 'turn.ended') void this.track(this.expireDecisions(live, 'turn-ended'));
      }
    }
  }

  /**
   * Record one driver decision in the ApprovalRegistry before its transcript
   * event is stamped. Fails closed: no registry, no record, or a record on the
   * `none` channel is denied at once and settles as `cancelled`.
   */
  private async recordDecision(live: Live, driver: ChatV2Driver, decision: ChatV2DriverDecision): Promise<void> {
    const { record } = live;
    const revision = decision.kind === 'permission' ? decision.revision : undefined;
    const native: NativeDecisionRef = {
      adapter: record.agent,
      via: 'chat-v2',
      requestId: `${live.driverTag}.${decision.requestId}`,
      threadId: record.chatSessionId,
      relayId: live.epoch,
      // Part of the record's fingerprint: a card raised again is a new record.
      ...(revision !== undefined ? { digest: revision } : {}),
    };
    let recorded!: () => void;
    const held: HeldDecision = {
      kind: decision.kind,
      requestId: decision.requestId,
      ...(revision !== undefined ? { revision } : {}),
      ...(decision.kind === 'permission' ? { digest: decision.request.digest, cut: decision.request.bytes > CHATV2_APPROVAL_REQUEST_BYTES } : {}),
      native,
      registryId: null,
      failClosed: false,
      desktopOnly: false,
      phoneMayDeny: false,
      asked: decision,
      notedAt: this.deps.now(),
      answering: false,
      recorded: new Promise<void>((resolve) => { recorded = resolve; }),
    };
    live.decisions.set(decision.requestId, held);
    try {
      await this.noteDecision(live, driver, decision, held);
    } finally {
      recorded();
    }
  }

  private async noteDecision(live: Live, driver: ChatV2Driver, decision: ChatV2DriverDecision, held: HeldDecision): Promise<void> {
    const { record } = live;
    const { native } = held;
    const registry = this.deps.approvals();
    let id: string | null = null;
    const phone = registry && !live.closed && decision.kind === 'permission'
      ? await phoneRequest(decision, record.session.cwd, this.deps.pathCheckMs) : undefined;
    held.phone = phone;
    if (phone && decision.kind === 'permission') {
      held.request = withLinks(decision.request, phone.links, phone.late);
      held.digest = held.request.digest;
    }
    if (registry && !live.closed) {
      const workspaceId = this.deps.sessionManager.getSession(record.paneId)?.meta.env.WMUX_WORKSPACE_ID;
      try {
        id = await registry.noteNativeDecision({
          sessionId: record.paneId,
          agent: record.agent,
          ...(workspaceId ? { workspaceId } : {}),
          native,
          ...(decision.kind === 'permission'
            ? {
                // Deny is labelled by what it sends (Codex `cancel` also stops the turn).
                form: { v: 1, kind: 'permission', actions: decision.denyLabel ? [PERMISSION_ACTIONS[0], { ...PERMISSION_ACTIONS[1], label: decision.denyLabel }] : PERMISSION_ACTIONS },
                question: decision.question,
                toolName: decision.toolName,
                ...phone,
                critical: decision.critical || phone?.critical === true,
              }
            : { form: { v: 1, kind: 'questions', questions: decision.questions, actions: QUESTION_ACTIONS } }),
        });
      } catch (error) {
        this.deps.log('warn', `[chatv2] recording a decision on ${record.paneId} failed: ${String(error)}`);
        id = null;
      }
    }
    const channel = id && registry ? registry.nativeDecisionChannel(id) : null;
    held.registryId = id;
    held.notedAt = this.deps.now();
    if (id && channel === 'none') {
      // The phone shows the card, the desktop answers it.
      held.desktopOnly = true;
      held.phoneMayDeny = phone?.viewOnly === true;
    } else if (!id || channel !== 'native-rpc') {
      held.failClosed = true;
      if (id && registry) void registry.expireNative(record.paneId, native, 'answered-locally').catch(() => undefined);
      this.deps.log('info', `[chatv2] denied ${decision.kind} ${decision.requestId} on ${record.paneId}: no answer channel`);
      // In the background: the inbox moves on (the card and its cancel) while the reply is written.
      void driver.answer(decision.requestId, { decision: 'deny', formKind: decision.kind }).catch(() => 'unavailable');
    }
    void this.persistNow(live);
  }

  private async expireDecisions(live: Live, reason: 'turn-ended' | 'pane-gone' | 'session-start'): Promise<void> {
    if (!live.decisions.size) return;
    const held = [...live.decisions.values()];
    live.decisions.clear();
    const registry = this.deps.approvals();
    if (!registry) return;
    for (const decision of held) {
      if (decision.registryId) await registry.expireNative(live.record.paneId, decision.native, reason).catch(() => undefined);
    }
  }

  // --- stamping, fold, pushes, persistence -------------------------------

  /** Stamp, fold (capped and uncapped) and queue one driver or host event. */
  private stamp(live: Live, event: HarnessEvent, hold = false): void {
    const { record } = live;
    live.activeAt = this.deps.now();
    for (const piece of boundEvent(event)) {
      const full = piece === event || event.type === 'message.delta' || event.type === 'reasoning.delta' ? piece : event;
      const at = this.deps.now();
      const bytes = utf8Bytes(JSON.stringify(piece)) + 32;
      live.batcher.admit(bytes);
      if (live.batcher.empty) live.batchBase = record.session;
      record.seq += 1;
      const stamped: StampedHarnessEvent = { seq: record.seq, at, event: piece };
      live.shadow = applyHarnessEvent(live.shadow, { seq: record.seq, at, event: full }, { uncapped: true });
      record.session = applyHarnessEvent(record.session, stamped);
      live.batcher.push(stamped, bytes, hold);
    }
    switch (event.type) {
      case 'turn.ended':
      case 'session.ended':
        this.clearStopTimer(live);
        // Harvest now, while the shadow still holds the full values; the
        // write itself is queued.
        this.harvestBodies(live);
        void this.persistNow(live);
        live.shadow = record.session;
        return;
      case 'approval.requested':
      case 'approval.resolved':
      case 'question.asked':
      case 'question.resolved':
        void this.persistNow(live);
        return;
      default:
        this.schedulePersist(live);
    }
  }

  private deliver(live: Live, events: StampedHarnessEvent[]): void {
    const { record } = live;
    const binding = this.binding(live);
    const key = this.bindingKey(binding);
    const changed = key !== live.lastBindingKey;
    live.lastBindingKey = key;
    const blocks = record.session.blocks;
    const push: ChatV2EventsPush = {
      paneId: record.paneId,
      chatSessionId: record.chatSessionId,
      epoch: live.epoch,
      events,
      blockCount: blocks.length,
      lastBlockId: blocks.length ? blocks[blocks.length - 1].id : null,
      touchedFrom: blockChangeFrom(live.batchBase, record.session),
      ...(changed ? { binding } : {}),
    };
    live.batchBase = record.session;
    for (const clientId of [...(this.subscribers.get(record.paneId) ?? [])]) {
      // Backpressure: a socket that cannot take a push is gone or too far
      // behind. Drop every subscription it holds and close it, so main
      // reconnects and re-subscribes instead of waiting on a silent socket.
      if (!this.deps.sendTo(clientId, { type: CHATV2_DAEMON_EVENT, sessionId: record.paneId, data: push })) {
        this.clientGone(clientId);
        this.deps.dropClient?.(clientId);
      }
    }
    for (const listener of this.pushListeners) {
      try {
        listener(push);
      } catch (error) {
        this.deps.log('warn', `[chatv2] push listener failed: ${String(error)}`);
      }
    }
    this.publishPaneState(live);
  }

  private schedulePersist(live: Live): void {
    if (live.persistTimer || live.closed) return;
    live.persistTimer = setTimeout(() => {
      live.persistTimer = null;
      void this.persistNow(live);
    }, CHATV2_PERSIST_DEBOUNCE_MS);
    live.persistTimer.unref?.();
  }

  /**
   * Queue a save of the record. Saves run one at a time; a persist while one
   * is queued joins it (it writes the latest state). Resolves false when the
   * write failed.
   */
  private persistNow(live: Live): Promise<boolean> {
    // A driver starting or exiting changes the status without a push; a save follows each such change.
    // Events still queued for a push (a held fail-closed request and its cancellation) publish with it.
    if (live.batcher.empty) this.publishPaneState(live);
    if (live.persistTimer) {
      clearTimeout(live.persistTimer);
      live.persistTimer = null;
    }
    if (live.closed) return Promise.resolve(true);
    if (live.savePending) return live.savePending;
    const run = live.saveChain.then(async () => {
      live.savePending = null;
      if (live.closed) return true;
      this.harvestBodies(live);
      live.record.savedAt = this.deps.now();
      try {
        await this.store.save(savedRecord(live.record));
        return true;
      } catch (error) {
        this.deps.log('error', `[chatv2] could not save ${live.record.chatSessionId}: ${String(error)}`);
        return false;
      }
    });
    live.savePending = run;
    live.saveChain = run.then(() => undefined);
    return run;
  }

  /**
   * Copy the full value of every capped field from the shadow into `bodies`,
   * oldest dropped past the cap. A shadow block that is itself capped (rebased
   * at a turn end) holds no more than the inline text, so the value already
   * harvested for it is kept.
   */
  private harvestBodies(live: Live): void {
    const { record } = live;
    const overflowing = record.session.blocks.filter((b) => b.overflow);
    if (!overflowing.length) return;
    const shadow = new Map(live.shadow.blocks.map((b) => [b.id, b] as const));
    for (const block of overflowing) {
      const full = shadow.get(block.id);
      for (const field of ['text', 'detail', 'output'] as const) {
        if (!block.overflow?.[field] || !full || full.overflow?.[field]) continue;
        const value = fieldOf(full, field);
        if (value !== undefined) record.bodies[`${block.id}:${field}`] = value;
      }
    }
    let total = 0;
    for (const value of Object.values(record.bodies)) total += Buffer.byteLength(value);
    for (const key of Object.keys(record.bodies)) {
      if (total <= CHATV2_BODY_STORE_MAX_BYTES) break;
      total -= Buffer.byteLength(record.bodies[key]);
      delete record.bodies[key];
    }
  }
}
