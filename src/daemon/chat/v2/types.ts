/**
 * Chat v2 daemon contract: the driver interface each agent implements, the
 * host the daemon wires into its RPC table, approval registry and phone
 * routes, and the persisted record. See src/shared/chatv2/ipc.ts for the
 * wire contract and its rules.
 *
 * Layering:
 *   index.ts ──(ChatV2HostDeps)──▶ ChatV2Host ──▶ one ChatV2Driver per record
 *   - The host owns records (one per anchor pane), seq/epoch stamping, the
 *     authoritative fold and its uncapped shadow, persistence, batching,
 *     subscriptions, the send ledger and the ApprovalRegistry bridge.
 *   - A driver owns exactly one agent process and translates its protocol to
 *     HarnessEvents and back. It never touches the registry, the store or a
 *     socket.
 */
import type { PhoneFileEdit } from './phoneRequest';
import type { DaemonEvent } from '../../../shared/rpc';
import type { HarnessEvent } from '../../../shared/chatv2/harnessEvents';
import {
  CHATV2_PUSH_EVENT,
  type ChatV2Agent,
  type ChatV2Binding,
  type ChatV2EventsPush,
  type ChatV2Method,
  type ChatV2ParamsByMethod,
  type ChatV2ResultByMethod,
  type ChatV2RunMode,
  type ChatV2Status,
} from '../../../shared/chatv2/ipc';
import type { FormQuestion } from '../../../shared/chatv2/questions';
import type { ApprovalRequest, HarnessId, Session } from '../../../shared/chatv2/session';
import type { ApprovalRegistry } from '../../approvals/ApprovalRegistry';
import type { NativeDecisionOutcome, NativeDecisionRef, NativeDecisionReply } from '../../approvals/types';
import type { DaemonSessionManager } from '../../DaemonSessionManager';
import type { ProcessTreeEntry } from '../../AgentProcessTracker';
import type { AgentStopResult } from '../../agentStop';
import type { ResumeBinding } from '../../../shared/agentResume';
import type { ChatSkillCatalog } from '../../../shared/transcript/chatSkills';
import type { ChatPaneEdge, ChatPaneState } from '../../../shared/chatv2/paneState';

/** The push's DaemonEvent type, checked against the union in shared/rpc.ts. */
export const CHATV2_DAEMON_EVENT: DaemonEvent['type'] = CHATV2_PUSH_EVENT;

// --- driver -------------------------------------------------------------

export interface ChatV2DriverStart {
  /** The anchor pane's cwd when the record was created. */
  cwd: string;
  /**
   * Final child env, already built by the host (`buildDriverEnv`): the pane's
   * own env without wmux internals and agent-nesting markers, PATH widened
   * to the login shell's, then `WMUX_PTY_ID` = the anchor pane id and
   * `WMUX_GATE=0` (no PreToolUse gate card next to the stream approval). A
   * driver adds nothing to it.
   */
  env: Record<string, string>;
  mode: ChatV2RunMode;
  /** '' = the agent's default. Otherwise `CHATV2_MODEL`, passed as one `--model=<id>` argument. */
  model: string;
  /** '' = the agent's default. Otherwise one of `CHATV2_AGENT_CAPS[agent].efforts`. */
  effort?: string;
  /**
   * The agent conversation id (`CHATV2_PROVIDER_SESSION_ID`). `new`: start a
   * conversation with this id (Claude `--session-id`); `resume`: continue it
   * (Claude `--resume`). Either way it appears in the agent's argv, which is
   * the marker the orphan sweep matches, unless the driver names another (`marker`).
   */
  providerSession: { id: string; mode: 'new' | 'resume' };
}

/**
 * A user turn as the driver sends it, attachments already checked by the host:
 * an `image` is a staged copy the driver reads and sends; a `file` is a path
 * the driver names to the agent and never reads.
 */
export interface ChatV2DriverTurn {
  text: string;
  attachments: Array<{ path: string; mimeType: string; kind?: 'image' | 'file' }>;
}

/**
 * A decision the agent is blocked on. The host records it with
 * `ApprovalRegistry.noteNativeDecision({ sessionId: paneId, agent,
 * native: { adapter: agent, via: 'chat-v2', requestId: <driver tag>.<requestId>,
 * threadId: chatSessionId, relayId: epoch, digest: revision }, form, question,
 * toolName, summary })` before it stamps the
 * matching transcript event, using the same form shapes as the OpenCode
 * adapter:
 *   permission → `{ v: 1, kind: 'permission', actions: [{ id: 'approve',
 *                label: 'Allow once' }, { id: 'deny', label: 'Reject' }] }`
 *   questions  → `{ v: 1, kind: 'questions', questions,
 *                actions: [{ id: 'submit', label: 'Submit' }, { id: 'deny',
 *                label: 'Dismiss' }] }`
 * Fail-closed: if that returns null, or the record is on the `none` channel,
 * the host immediately calls `driver.answer(requestId, { decision: 'deny', … })`
 * and stamps `approval.resolved` / `question.resolved` with `cancelled`.
 * The driver emits `approval.requested` (with the gated tool's `callId`) or
 * `question.asked` with the same `requestId`.
 *
 * A permission decision raised again with the same `requestId` means what the
 * agent asks has changed (a diff that arrived or moved after the card): the
 * host records it again under the same native key, so the card is replaced
 * and an answer to the old one is refused.
 *
 * A permission decision that carries a `revision` is answered with it: the
 * host keeps the revision of the card it shows and passes it back as
 * `NativeDecisionReply.revision`. The driver refuses (`changed`) an approve
 * whose revision is not the latest raised, so an approve in flight never
 * lands on a changed request.
 */
export type ChatV2DriverDecision =
  | {
      kind: 'permission';
      requestId: string;
      /** The card's question line, e.g. `Allow Bash?`. */
      question: string;
      toolName: string;
      /** One line for the card and the phone (command, path, …). */
      summary: string;
      /** The Deny button's label when denying does more than skip the call (Codex `cancel` also stops the turn). */
      denyLabel?: string;
      /** This card's revision, to be passed back with its answer (see above). */
      revision?: string;
      /** The same `request` the event carries: an allow must name its digest when it names one. */
      request: ApprovalRequest;
      /**
       * The agent's own file tools: a phone is shown each file's name and size
       * (`phoneRequest.ts`), then the `rest` of the request line by line,
       * instead of `request.text`.
       */
      files?: { edits: PhoneFileEdit[]; rest: string[] };
      /** The folder the request runs in, when it names one: outside the chat's, a phone can only deny it. */
      folder?: string;
      /** More is asked than a phone should decide on (no command, more permissions, a whole folder): it can only deny. */
      phonePartial?: boolean;
      /** The whole request names a destructive action (`summary` is a cut line of it). */
      critical: boolean;
    }
  | {
      kind: 'questions';
      requestId: string;
      /** `formQuestions(question.asked questions)`: ids q0…, keys = option ids. */
      questions: FormQuestion[];
    };

export interface ChatV2DriverSink {
  event(event: HarnessEvent): void;
  decision(decision: ChatV2DriverDecision): void;
  /** The agent dropped a pending request on its own (answered elsewhere, turn ended). */
  decisionGone(requestId: string): void;
  /** The process exited; called once, after `session.ended`. */
  exited(info: { code: number | null; signal: string | null }): void;
}

export interface ChatV2Driver {
  readonly agent: HarnessId;
  /** The agent process pid once spawned. */
  readonly pid: number | undefined;
  /** What the orphan sweep matches in the agent's command line, when it is not the provider session id. */
  readonly marker?: string;
  /** Spawn and initialize. Rejects when the CLI is missing or fails its startup probe. */
  start(spec: ChatV2DriverStart, sink: ChatV2DriverSink): Promise<void>;
  /**
   * Null when the agent can take a turn now; otherwise resolves once it can,
   * and rejects when `interrupt()` stops the wait. The host waits for it
   * before `send`, with the turn saved as not delivered.
   */
  ready?(): Promise<void> | null;
  /** Hand a user turn to the agent. Resolves once written, not when the turn ends. */
  send(turn: ChatV2DriverTurn): Promise<void>;
  /** Ask the agent to stop the open turn. False when there was nothing to stop. */
  interrupt(): Promise<boolean>;
  /**
   * Reply to one pending request. Idempotent per `requestId`: the first call
   * writes the reply, later calls return `not-found` without writing.
   * Questions: `reply.answers` → `replyFromAnswers` (questions.ts).
   */
  answer(requestId: string, reply: NativeDecisionReply): Promise<NativeDecisionOutcome>;
  /** Stop the process tree (`agentProcess.ts` tree kill, never a bare `child.kill`) and wait until it is reaped. */
  stop(): Promise<void>;
  /**
   * Apply a model and effort ('' = the agent's default) to the running agent
   * between turns. `live`: the agent confirmed it. `restart` (or absent): the
   * host restarts the agent on the same conversation with the new options.
   * `refused`: the agent does not take them; nothing changes.
   */
  configure?(change: { model: string; effort: string }): Promise<'live' | 'restart' | 'refused'>;
  /** The model and effort the agent runs with now, as far as the driver knows ('' = its default). */
  settings?(): { model: string; effort: string };
  /**
   * Whether this process may be stopped now and its conversation continued
   * later by a `resume` start with nothing lost: nothing runs or is scheduled
   * in it, it holds no state a new process would start without, and the agent
   * has saved the conversation where a resume reads it. `spoken` false: the
   * chat has no message yet, so there is nothing to save. Anything unsure is
   * false. Absent: the process is never stopped for being idle.
   */
  canRest?(spoken: boolean): Promise<boolean>;
}

export type ChatV2DriverFactory = (agent: HarnessId) => ChatV2Driver | null;

// --- persisted record ---------------------------------------------------

/** What the orphan sweep compares before it kills anything. */
export interface ChatV2ProcessIdentity {
  pid: number;
  /** As `getProcessStartTime` reports it; compared with `sameProcessStartTime`. */
  startTime: string;
  /** Must appear in the process command line: the provider session id, or the driver's own `marker`. */
  marker: string;
}

/** `chat-sessions/v2/<chatSessionId>.json`, written atomically (temp + rename), mode 0600. */
export interface ChatV2StoredRecord {
  version: 1;
  paneId: string;
  chatSessionId: string;
  agent: ChatV2Agent;
  mode: ChatV2RunMode;
  model: string;
  /** `active` or the `handed-off` tombstone. */
  state: 'active' | 'handed-off';
  /**
   * Set on a tombstone the chat became because a terminal agent in another
   * pane took the conversation (`terminalHolds`), with that pane's id when the
   * binding came from the pane itself.
   */
  continuedIn?: { paneId?: string };
  providerSessionId: string;
  /**
   * The conversation already exists in the agent (it came from the terminal),
   * so the driver resumes it even before this record holds a user turn.
   */
  resumeExisting?: true;
  /** The last seq folded into `session`. */
  seq: number;
  /** The capped, authoritative folded session. */
  session: Session;
  /** Full values the caps cut, by `<blockId>:<field>`; oldest dropped beyond CHATV2_BODY_STORE_MAX_BYTES. */
  bodies: Record<string, string>;
  /**
   * Last CHATV2_SEND_LEDGER_MAX sends, oldest first. `digest` = sha256 of text
   * + attachment paths. `held`: waits for the agent (`ChatV2Driver.ready`),
   * which has not been given it.
   */
  sends: Array<{ clientMessageId: string; digest: string; seq: number; held?: true }>;
  /** The driver process while one runs; cleared once it is reaped. */
  process?: ChatV2ProcessIdentity;
  savedAt: number;
}

// --- terminal side of fromTerminal ---------------------------------------

/** What `fromTerminal` needs from the rest of the daemon about the pane's TUI (index.ts). */
export interface ChatV2TerminalDeps {
  /**
   * Take the pane's keyboard (the chat bridge's send lock, which sends, Stop,
   * Rewind and launches hold): the release, or null while one of them holds it.
   */
  holdKeyboard: (paneId: string) => (() => void) | null;
  /** The pane's resume binding (its Claude conversation). */
  binding: (paneId: string) => ResumeBinding | undefined;
  /** Why this pane cannot move (a command pane, WSL), or null. */
  unsupported: (paneId: string) => string | null;
  /** The live agent's slug, or undefined when none runs. */
  liveAgent: (paneId: string) => string | undefined;
  /** Why the TUI is not at rest (turn, approval, dialog or draft on screen, teammates at work), or null. */
  notAtRest: (paneId: string) => Promise<string | null>;
  /** Right before the first signal: the turn is still closed and nothing waits on the user. */
  stillIdle: (paneId: string) => boolean;
  /** The tracked Claude and every process below it, or null when no tracked Claude runs. Throws when unreadable. */
  tree: (paneId: string) => Promise<{ root: ProcessTreeEntry; descendants: ProcessTreeEntry[] } | null>;
  /** Stop the tracked Claude's tree (agentStop.ts). */
  stop: (paneId: string, stillIdle: () => boolean) => Promise<AgentStopResult>;
  /** Live processes whose command line carries `marker`, from a fresh table. Throws when unreadable. */
  processesWithArg: (marker: string) => Promise<ProcessTreeEntry[]>;
  /** Other panes bound to this conversation whose agent is live. */
  otherOwners: (paneId: string, sessionId: string) => string[];
}

// --- host ---------------------------------------------------------------

/** What index.ts supplies. Everything a host needs from the rest of the daemon. */
export interface ChatV2HostDeps {
  /** The wmux data dir: records under `chat-sessions/v2/`, staged images under `CHATV2_ATTACHMENT_DIR`. */
  wmuxDir: string;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  now: () => number;
  /** How long the disk gets to say where the paths of a request lead (default PATH_CHECK_MS). */
  pathCheckMs?: number;
  sessionManager: Pick<DaemonSessionManager, 'getSession'>;
  /** Null until the registry exists; a host without it offers no approvals. */
  approvals: () => ApprovalRegistry | null;
  /**
   * The single-writer check: true only when no agent process is tracked alive
   * in the pane AND its anchor shell is idle with no child processes.
   */
  paneFree: (paneId: string) => Promise<boolean>;
  /**
   * An agent runs in the pane, or one may be starting, or it cannot be told.
   * Asked only when the pane is not free, for a chat whose idle agent the host
   * itself stopped: a dev server started in its shell is no second writer.
   * Absent: a busy pane always holds the chat.
   */
  paneRunsAgent?: (paneId: string) => Promise<boolean>;
  /** Type into the anchor shell (toTerminal's resume command). */
  writeToPane: (paneId: string, data: string) => boolean;
  /**
   * Unicast a DaemonEvent to one pipe client. False = the socket is gone or
   * too far behind: the host drops its subscriptions and calls `dropClient`.
   */
  sendTo: (clientId: string, event: DaemonEvent) => boolean;
  /**
   * Close a client socket that could not take a push, so main reconnects and
   * re-subscribes instead of waiting on pushes that will never come.
   */
  dropClient?: (clientId: string) => void;
  /** Start time and command line of a live pid, or null when it is gone. */
  processIdentity: (pid: number) => Promise<{ startTime: string; commandLine: string } | null>;
  /** Tree kill. Call only after `processIdentity` matched a `ChatV2ProcessIdentity`. */
  killTree: (pid: number) => Promise<void>;
  /** Defaults to the built-in drivers. Tests pass fakes. */
  drivers?: ChatV2DriverFactory;
  /** Defaults to `loadChatSkills`. Tests pass fakes. */
  loadSkills?: (agent: string, cwd: string, env: Record<string, string | undefined>) => Promise<ChatSkillCatalog>;
  /** Where a new driver runs (default: `driverCwd` in cwd.ts). Tests pass fakes. */
  driverCwd?: (meta: { spawnCwd?: string; pid?: number }) => Promise<string | undefined>;
  /**
   * Whether a pid exists, for the handoff's exit proof: `gone` only on proof
   * (ESRCH). Defaults to signal 0. Tests pass fakes.
   */
  processProbe?: (pid: number) => 'gone' | 'exists' | 'unknown';
  /** The TUI side of `fromTerminal`; without it the move is unavailable. */
  terminal?: ChatV2TerminalDeps;
  /** Where `claude` is on a PATH, or undefined (the driver's own lookup). Tests pass fakes. */
  claudeOnPath?: (pathEnv: string) => Promise<string | undefined>;
  /** Defaults to `process.platform`. Tests pass fakes. */
  platform?: NodeJS.Platform;
  /** Defaults to the file system. Tests pass fakes. */
  fs?: {
    stat: (file: string) => { size: number; mtimeMs: number; ino: number } | null;
    isDirectory: (dir: string) => boolean;
    realpath: (p: string) => string;
  };
  /**
   * The conversations terminal agents hold right now, checked with
   * `terminalHolds` once the records are loaded: a binding learned before
   * then found no chat to yield.
   */
  terminalBindings?: () => Array<{ paneId: string; agent: string; sessionId: string; paneExact: boolean }>;
  /** Panes whose terminal Codex holds thread `threadId` on the shared app-server. */
  codexThreadOwners?: (threadId: string) => string[];
  /** How long an idle chat keeps its agent process (default CHATV2_IDLE_REST_MS). Tests shorten it. */
  idleRestMs?: number;
  /** fromTerminal's waits (transcript quiet, pane free). Tests shorten them. */
  moveTiming?: { quietMs?: number; freeWaitMs?: number };
}

export interface ChatV2Host {
  /** #3275 — each pane's chat state as it changes (and while a turn runs); see host.ts onPaneState. */
  onPaneState(listener: (state: ChatPaneState, edge: ChatPaneEdge) => void): () => void;
  /** #3275 — every pane a live chat holds, with its state, once the records are loaded. */
  paneStates(): Promise<ChatPaneState[]>;
  /** Run one first-party RPC. Params are already validated by `parseChatV2Params`. */
  call<M extends ChatV2Method>(method: M, params: ChatV2ParamsByMethod[M], clientId: string): Promise<ChatV2ResultByMethod[M]>;
  /** The ApprovalRegistry's `answerNative` entry for `via: 'chat-v2'` records (phone and desktop answers both land here). */
  answerNative(native: NativeDecisionRef, reply: NativeDecisionReply, paneId: string): Promise<NativeDecisionOutcome>;
  /** A pipe client went away: drop its subscriptions. */
  clientGone(clientId: string): void;
  /** Synchronous read for the phone `/turns` route and agent-status overlays. */
  bindingForPane(paneId: string): ChatV2Binding | null;
  /** The folded session (full, read-only) for the phone projection. */
  sessionForPane(paneId: string): Readonly<Session> | null;
  /** Status for agent-status overlays; null = no record. */
  statusForPane(paneId: string): ChatV2Status | null;
  /**
   * Chat v2 owns the pane: an active (not handed-off) record, or a move into
   * chat holds it. Nothing may type an agent launch or resume line into it.
   */
  ownsPane(paneId: string): boolean;
  /** The provider session ids of every active (not handed-off) record: a launch line naming one is refused. */
  activeSessionIds(): string[];
  /** The panes `activeSessionIds` is about. */
  activePaneIds(): string[];
  /**
   * The terminal agent (`agent`) in pane `paneId` is bound to conversation
   * `sessionId`. What a person runs in a terminal wins: every active chat in
   * another pane on that conversation yields, its driver stopped and its
   * record the `handed-off` tombstone, naming `paneId` only when `paneExact`
   * (the binding came from that pane itself, not a hook routed to it by its
   * folder). Never refuses and never throws; the chat's own pane (its
   * driver's hooks carry it) is ignored.
   */
  terminalHolds(paneId: string, agent: string, sessionId: string, paneExact: boolean): void;
  /** In-process listener for every push (phone nudges). Returns an unsubscribe. */
  onPush(listener: (push: ChatV2EventsPush) => void): () => void;
  /** Load records, sweep orphan drivers (identity-matched only), expire their approvals. */
  start(): Promise<void>;
  /** Stop every driver (tree kill) and flush the store. Resolves within CHATV2_DISPOSE_TIMEOUT_MS. */
  dispose(): Promise<void>;
}
