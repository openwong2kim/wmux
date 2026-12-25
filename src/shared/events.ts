// === wmux Event Bus types ===
//
// Lightweight event surface for external tooling (Claude Code, third-party MCPs)
// that want to react to pane/process lifecycle without polling the full state.
// Events are pull-only via `events.poll(cursor)` — pull cursor is the seq number
// of the last seen event; the bus returns events with `seq > cursor`.
//
// The ring is in-memory only and lives for the lifetime of the main process.
// Daemon restarts clear the ring; clients that drift past the ring window get
// a `resync: true` flag and should reconcile via `pane.list`. Each main-process
// run also gets a `bootId` (UUIDv4) so clients can distinguish "we drifted
// past the window" from "the daemon restarted under us" — the latter
// invalidates the entire seq space, not just the events you missed.
//
// Workspace scoping: each event carries a `workspaceId`; `events.poll` filters
// by the caller's claimed workspace by default so workspaces stay isolated.
//
// === Ordering caveat ===
//
// `seq` is monotonic in **arrival order**, not in **causal order**. Two
// independent producers (PTYBridge emits in-process from main; paneSlice
// publishes through preload IPC) write to the bus on different paths. Within
// one producer the order is preserved, but across producers a same-tick
// `pane.created` (renderer-published) and `process.started` (main-published)
// can land in the bus in either order. Clients must not assume seq order
// implies causal order across producer boundaries.

import type { PaneMetadata, WorkspaceMetadata, TaskState } from './types';

/**
 * Canonical agent slug for the `agent.lifecycle` event payload.
 *
 * Re-exported from `./agentIdentity`, which owns the one table every consumer
 * derives from. This alias stays because a large number of modules already
 * import `AgentSlug` from here and the indirection costs nothing.
 */
export type { AgentSlug } from './agentIdentity';

import type { AgentSlug } from './agentIdentity';

export type WmuxEventType =
  | 'pane.created'
  | 'pane.closed'
  | 'pane.focused'
  // #977 — a pane leaving / re-entering the layout without being destroyed.
  // NOT reported as pane.closed: an external poller would read that as "the
  // pane is gone" and drop a session that is still running. And not folded into
  // pane.metadata.changed either — a structural transition disguised as a
  // metadata edit is a lie that costs the next reader an afternoon.
  | 'pane.stashed'
  | 'pane.unstashed'
  // #3547 — a tab (surface) moved to another pane, keeping its PTY / browser
  // session. Emitted alongside pane.created / pane.closed for a leaf the move
  // created or emptied, so the pane.list + events.poll recovery path stays
  // complete: a tab leaving one pane for another is never unexplained.
  | 'surface.moved'
  | 'pane.metadata.changed'
  | 'workspace.metadata.changed'
  | 'process.started'
  | 'process.exited'
  | 'agent.lifecycle'
  | 'notification.received'
  // X8 pane supervision. Tee'd from the daemon's session:restarted /
  // supervision:changed events (DaemonNotificationRouter) so orchestrator
  // clients can observe a supervised pane's restart/stop lifecycle without
  // polling. Like the other daemon-sourced tees they are dropped when the
  // owning workspace can't be resolved (scope-less events would leak across
  // workspace isolation).
  | 'pane.restarted'
  | 'pane.supervision'
  // A2A (agent-to-agent) task lifecycle tee. See A2aTaskEvent below — a
  // dual-party event (from/to) where the base workspaceId always equals `from`.
  | 'a2a.task'
  // Cross-host A2A: another PC's Moa sent this PC's Moa a task, a reply or a
  // state change. Main-only (never published by the renderer); scoped to the
  // HQ workspace alone. See A2aReceivedEvent.
  | 'a2a.received'
  // A2A channels (per-recipient scoped). A channel post may have N recipients
  // in M workspaces (vs. a2a.task's fixed 2 workspaces). The event is fanned
  // out to every workspace in `recipientWorkspaceIds` plus the sender, with
  // the post-scoping done in `events.poll` (parallel to a2a.task's dual-party
  // filter) — see `src/main/pipe/handlers/events.rpc.ts`.
  | 'channel.message'
  // A2A channels catalog/membership lifecycle (A1). Signals that a channel's
  // catalog row or member set changed (create/archive/join/leave/kick/invite)
  // so other renderers re-sync instead of going silently stale. Same
  // per-recipient scoping as channel.message — fanned to every member ws plus
  // any ws this change removed (so a kicked/left member also drops its mirror).
  // Public-channel creation may instead use the `'*'` sentinel in
  // `recipientWorkspaceIds` to broadcast discoverability to EVERY workspace.
  | 'channel.catalog'
  // Channels v2 wake worker: the mention-nudge budget for one (channel,
  // member) episode is exhausted — the worker stops re-nudging and hands the
  // episode to HUMANS. Tee'd from the daemon broadcast so orchestrator
  // clients can observe stranded mentions; the primary human surface is the
  // in-app toast + OS notification (DaemonNotificationRouter). Scoped to the
  // affected member's workspace (base workspaceId).
  | 'channel.nudgeExhausted'
  // AO-style CI feedback routing (owner decision 2026-07-18). Edge-triggered by
  // the main-process metadata poll when a pane's PR checks flip to FAILING
  // (passing/pending → failing). Scoped to the owning workspace (base
  // workspaceId), dropped when the workspace can't be resolved — same isolation
  // rule as agent.lifecycle. The deck's event-push coalescer wakes the owning
  // orchestrator so it can drive the pane to a fix (gated by continueInstruction).
  | 'pr.ci'
  // AO-style review-feedback routing, slice 2. Fired once per batch of NEW
  // review comments on a pane's PR (watermark on comment createdAt; the first
  // observation arms silently so old history never wakes anyone). Same scoping
  // and drop rule as pr.ci.
  | 'pr.review'
  // Slice 3: a pane's PR became CONFLICTING (merge conflict against its base).
  // Edge-triggered per episode (fires once, re-arms when the conflict clears),
  // riding PrReviewRouter's throttled list read. Same scoping/drop rule.
  | 'pr.conflict';

export const WMUX_EVENT_TYPES: readonly WmuxEventType[] = [
  'pane.created',
  'pane.closed',
  'pane.focused',
  'pane.stashed',
  'pane.unstashed',
  'surface.moved',
  'pane.metadata.changed',
  'workspace.metadata.changed',
  'process.started',
  'process.exited',
  'agent.lifecycle',
  'notification.received',
  'pane.restarted',
  'pane.supervision',
  'a2a.task',
  'a2a.received',
  'channel.message',
  'channel.catalog',
  'channel.nudgeExhausted',
  'pr.ci',
  'pr.review',
  'pr.conflict',
] as const;

export interface WmuxEventBase {
  seq: number;          // monotonic; cursor for poll
  ts: number;           // ms epoch
  workspaceId: string;
  type: WmuxEventType;
}

export interface PaneCreatedEvent extends WmuxEventBase {
  type: 'pane.created';
  paneId: string;
  parentBranchId?: string;
}

export interface PaneClosedEvent extends WmuxEventBase {
  type: 'pane.closed';
  paneId: string;
}

export interface PaneFocusedEvent extends WmuxEventBase {
  type: 'pane.focused';
  paneId: string;
  previousPaneId?: string;
}

export interface PaneStashedEvent extends WmuxEventBase {
  type: 'pane.stashed';
  paneId: string;
}

export interface PaneUnstashedEvent extends WmuxEventBase {
  type: 'pane.unstashed';
  paneId: string;
}

export interface SurfaceMovedEvent extends WmuxEventBase {
  type: 'surface.moved';
  surfaceId: string;
  /** The PTY the tab carries ('' for a browser/board tab). Unchanged by the move. */
  ptyId: string;
  fromPaneId: string;
  toPaneId: string;
  /** The source pane lost its last tab and was removed (a `pane.closed` follows). */
  sourcePaneClosed: boolean;
}

export interface PaneMetadataChangedEvent extends WmuxEventBase {
  type: 'pane.metadata.changed';
  paneId: string;
  metadata: PaneMetadata;
  /**
   * Monotonic version assigned by MetadataStore (v2.9.0+). Present when
   * emitted by the main-process MetadataStore; absent when emitted from
   * legacy renderer paths (publisher.ts) that pre-date the store.
   * Subscribers SHOULD ignore events with `version` ≤ a previously seen
   * value for the same `paneId` (idempotence — see PROTOCOL.md §1.3,
   * race #2).
   */
  version?: number;
}

/**
 * Fires when WorkspaceMetadata mutates (cwd, gitBranch, listeningPorts,
 * status, progress, agentName, agentStatus, lastNotification). The full
 * post-mutation metadata snapshot is included so clients don't need to
 * re-query. `patch` carries the keys that the caller actually wrote, so
 * dashboards can distinguish "user set status" from "shell hook updated cwd".
 */
export interface WorkspaceMetadataChangedEvent extends WmuxEventBase {
  type: 'workspace.metadata.changed';
  metadata: WorkspaceMetadata;
  patch: Partial<WorkspaceMetadata>;
}

export interface ProcessStartedEvent extends WmuxEventBase {
  type: 'process.started';
  ptyId: string;
  pid?: number;
  shell: string;
}

export interface ProcessExitedEvent extends WmuxEventBase {
  type: 'process.exited';
  ptyId: string;
  exitCode: number | null;
  signal?: string;
}

/**
 * Fires when an inner agent (Claude Code, etc.) finishes a turn, surfaces a
 * y/N approval prompt, or a generic shell command completes under OSC 133
 * shell integration. Three sources stream so callers can compare and pick:
 *
 *   - `source:'hook'`      — Claude Code hook bridge. Deterministic, sub-200ms.
 *                             Carries `agent` (the hook plugin knows who fired).
 *   - `source:'detector'`  — Regex-based AgentDetector. Heuristic, ~1-2s lag.
 *                             Carries `agent` (regex gates identify the agent).
 *   - `source:'osc133'`    — Shell integration OSC 133 D marker. Latency-zero,
 *                             shell-agnostic (any CLI: npm, pytest, make...).
 *                             `agent` may be `null` when no agent context is
 *                             known; `exitCode` is set when the marker carried
 *                             one (`OSC 133;D;<n>`).
 *
 * The dedup ledger inside HookSignalRouter decides whether a fan-out
 * notification fires (`decision`); the event itself is emitted regardless so
 * external consumers (orchestrator clients) see all three signals for
 * forensic / replay purposes. OSC 133 events are not dedup-gated — they
 * represent shell command lifecycle, not agent turn boundaries — and always
 * carry `decision:'emit'`.
 *
 * Intentionally omitted: `agent.activity` (per-tool-call) and
 * `agent.session_start`. activity events can fire 5-30 times per turn per
 * pane; including them would overrun the 1024 ring on any multi-pane
 * workflow. Consumers who need activity granularity should subscribe to
 * SIGNAL_HEALTH_UPDATE in-renderer instead.
 *
 * Carries `ptyId` only, not `paneId`. Resolving paneId from ptyId requires
 * a renderer-side workspace.list round-trip; orchestrators that know which
 * ptyId they spawned can filter directly. If a caller needs paneId they
 * can pull it from `pane.list` once and cache.
 */
export interface AgentLifecycleEvent extends WmuxEventBase {
  type: 'agent.lifecycle';
  ptyId: string;
  /**
   * 'agent.stop'           — turn finished, ready for next user input.
   * 'agent.subagent_stop'  — nested subagent (e.g. /team coordinator) returned.
   * 'agent.awaiting_input' — agent paused mid-turn for a y/N / approval prompt
   *                          and is blocked until the user responds. Emitted
   *                          by AgentDetector when a confirmation regex matches
   *                          on a previously-gated agent. Distinct from
   *                          'agent.stop' (which signals turn completion);
   *                          orchestrators that auto-approve trusted operations
   *                          can react to this kind to feed input back without
   *                          waiting for the turn to end.
   * 'agent.stop_failure'   — the turn ENDED on an API error (Claude Code's
   *                          `StopFailure`). A turn boundary like 'agent.stop',
   *                          but nothing finished: an orchestrator waiting on
   *                          this pane must be woken to retry or escalate, not
   *                          told the work is done. Never collapsed into
   *                          'agent.stop' — that would report a dead turn as a
   *                          normal completion.
   *
   * Other AgentSignalKind values are NOT emitted here — see the doc comment
   * above for rationale.
   */
  kind: 'agent.stop' | 'agent.subagent_stop' | 'agent.awaiting_input' | 'agent.stop_failure';
  /**
   * 'program' (experimental) — a turn end the agent itself reported, through
   * the agent self-report RPC or in-band OSC 7501. Only custom agents (Settings
   * › Roles & fan-out › Custom agents) produce it, as `kind:'agent.stop'` with
   * `decision:'emit'`, and only when the report closes an open turn
   * (DaemonPTYBridge's customTurnEnd stamp). Turn ends wmux infers for a
   * custom agent (title spinner, quiet output) are never published. Registry
   * agents' OSC 7501 settles stay `'detector'`.
   */
  source: 'hook' | 'detector' | 'osc133' | 'program';
  /**
   * Canonical agent slug. `null` when `source:'osc133'` and no agent context
   * is known for the PTY (e.g. plain shell command in a non-agent pane), and
   * always `null` for `source:'program'` (a custom agent has no slug; its
   * name is in `customAgent`). Hook and detector sources always carry a
   * non-null agent. Consumers that need a slug filter on `source`.
   */
  agent: AgentSlug | null;
  /**
   * `source:'program'` only: the custom agent's name, as the operator set it
   * in Settings → Agents. Absent for every other source.
   */
  customAgent?: string;
  /**
   * 'emit' = HookSignalRouter decided to fan out a notification.
   * 'dedup' = a same-pane same-kind signal already emitted within the
   * dedup window, so no notification fired. The lifecycle event itself
   * is published either way for observability; consumers that only want
   * "first-of-kind" signals filter on `decision === 'emit'`. OSC 133
   * events are always 'emit' (no dedup applies to shell command lifecycle).
   *
   * 'internal' = the CompletionAlarm rejected the candidate as NOT a real
   * turn end (subagent stop, leftover background work, turn-gate miss,
   * already announced, or a rebutted provisional window). No notification
   * fired and no ledger entry was written — the event is published as a
   * trace only. Consumers that filter on `decision === 'emit'` are
   * unaffected by construction.
   */
  decision: 'emit' | 'dedup' | 'internal';
  /**
   * Process exit code reported by the OSC 133 D marker, when present.
   * Only set for `source:'osc133'`; absent or `null` for hook/detector
   * sources (which signal agent-turn boundaries, not process exits).
   * `null` when the shell emitted `OSC 133;D` without an exit code suffix.
   */
  exitCode?: number | null;
  /**
   * What the pane said as it stopped. Set only for `kind:'agent.stop'` with
   * `source:'hook'` — the Stop hook is the only signal that hands us a
   * transcript path, so a detector-sourced stop still arrives contentless.
   *
   * Consumers use this to tell "finished its work" apart from "asked me
   * something and is blocked". Absent whenever the transcript is unreadable;
   * treat absence as "unknown", never as "no question".
   */
  lastMessage?: AgentLastMessage;
}

/**
 * The closing message of an agent turn, lifted from the agent's own transcript
 * rather than from the rendered terminal — screen text cannot distinguish a
 * printed proposal from a line pending in the input box.
 */
export interface AgentLastMessage {
  /** Tail of the message (≤600 chars), whitespace-collapsed. */
  text: string;
  /** The final line reads as a question aimed at the human. */
  endsWithQuestion: boolean;
}

/**
 * Fires when a terminal program emits a desktop-notification escape sequence
 * (OSC 9, OSC 777 `notify`, or kitty OSC 99). Parsed once in the process
 * that owns the PTY (daemon by default, main in local mode); both modes emit
 * the identical shape. Normative parsing/sanitization rules are frozen in
 * docs/internal/fable-window-schema-freeze.md §1.
 *
 * NOT dedup-gated: every sequence the program emits becomes an event.
 * Rate-limiting/suppression is a surface (toast/ring) policy, not a bus
 * policy. Like `agent.lifecycle`, the event is dropped when the owning
 * workspace can't be resolved (scope-less events would leak across
 * workspace isolation).
 */
export interface NotificationReceivedEvent extends WmuxEventBase {
  type: 'notification.received';
  ptyId: string;
  /** Which escape sequence produced this notification. */
  source: 'osc9' | 'osc777' | 'osc99';
  /** Sanitized title (≤256 chars), null when no separate title was carried. */
  title: string | null;
  /** Sanitized body (≤4096 chars). Always non-empty. */
  body: string;
}

/**
 * X8 — a supervised pane's process died and the daemon's PaneSupervisor
 * re-created it under the same id with a fresh PTY. Restarts are QUIET on the
 * UI surfaces (in-pane marker + badge, never a toast); this bus event is the
 * machine-readable equivalent for external observers. `restartCount` is the
 * cumulative count for this daemon lifetime (resets on daemon restart, like
 * the supervisor's volatile runtime). `exitCode` is the dead process's code,
 * or `null` for an external kill / signal-only exit.
 */
export interface PaneRestartedEvent extends WmuxEventBase {
  type: 'pane.restarted';
  ptyId: string;
  restartCount: number;
  exitCode: number | null;
}

/**
 * X8 — a supervised pane's sticky status flipped. `'stopped'` with
 * `reason:'guard-trip'` is the runaway-guard firing (auto-restart disabled);
 * `'armed'`/`'stopped'` with `reason:'rearm'`/`'manual-stop'` are the user's
 * own pane-menu actions. The renderer-facing surface only ever raises a toast
 * on `guard-trip`; this event is emitted for every flip for observability.
 */
export interface PaneSupervisionEvent extends WmuxEventBase {
  type: 'pane.supervision';
  ptyId: string;
  status: 'armed' | 'stopped';
  reason: 'guard-trip' | 'rearm' | 'manual-stop';
}

/**
 * A2A (agent-to-agent) task lifecycle, tee'd from the renderer task store onto
 * the bus so receivers can be notified WITHOUT a terminal paste and senders get
 * a delivery/status receipt. Involves TWO workspaces — `from` (sender) and `to`
 * (receiver). SCOPING INVARIANT: the base `workspaceId` is ALWAYS set === `from`,
 * so any consumer that ignores a2a.task still scopes to the sender and NEVER a
 * third party. `events.poll` adds `to` as a second matchable key for a2a.task
 * ONLY (see events.rpc.ts dual-party filter). `messagePreview` is omitted by
 * default — the event is a pointer; the party fetches the body via a2a_task_query.
 */
export interface A2aTaskEvent extends WmuxEventBase {
  type: 'a2a.task';
  taskId: string;
  /** Sender workspaceId. REQUIRED non-empty. ALSO equals the base workspaceId. */
  from: string;
  /** Receiver workspaceId. REQUIRED non-empty. */
  to: string;
  kind: 'created' | 'updated' | 'cancelled';
  state: TaskState;
  /**
   * Optional preview (≤200 chars). Omitted by default (pointer-only).
   *
   * SANITIZATION CAVEAT: this field is LENGTH-bounded only — it is NOT
   * content-sanitized for control/escape sequences. It is safe on the bus
   * today because it reaches ONLY the two scoped parties (the dual-party
   * `from`/`to` filter in events.rpc.ts) and is omitted by default. But any UI
   * that ever surfaces it (a toast, a Fleet View row, etc.) MUST sanitize it
   * first — do NOT render it raw.
   */
  messagePreview?: string;
  /**
   * 완료증거 검증 아이템 수(§6.M). completed/failed 전이에만 실림, 0=unverified 완료.
   * pointer-only 원칙 유지 — 값 자체가 등급이라 body가 아님.
   */
  verifiedItemCount?: number;
}

/**
 * Cross-host A2A: work for this PC's Moa arrived from another PC's Moa over a
 * brain link. Emitted by main's RemoteA2aBridge only — a brain owns no pane, so
 * this event (waking Moa through the commander coalescer) IS the delivery.
 * Pointer-only: Moa reads the task with a2a_task_query. The base `workspaceId`
 * is the HQ workspace (=== `to`), the only party that may see it.
 */
export interface A2aReceivedEvent extends WmuxEventBase {
  type: 'a2a.received';
  taskId: string;
  /** The sender's alias, `<PC>/Moa`. Display only. */
  from: string;
  /** This PC's HQ workspace. */
  to: string;
  /** What arrived: a new task, a reply on a task, or a state change the peer made. */
  item: 'task' | 'reply' | 'state';
  /** The task's state after the item (its own state for a new task). */
  state: TaskState;
  /** The sending PC's name. */
  host: string;
}

import type { ChannelMessage } from './channels';

/**
 * A2A channels: a message was posted in a channel. The base `workspaceId` is
 * always set `=== senderWorkspaceId` so a consumer that ignores channel.message
 * still scopes to the sender and never leaks to a third party; `events.poll`
 * then adds every `recipientWorkspaceId` as an additional matchable key for
 * this type only (see events.rpc.ts per-recipient filter). Unlike `a2a.task`
 * (which is fixed 2 workspaces), channels may have N recipients in M
 * workspaces — so this is a generalization, not a parallel of, the dual-party
 * pattern.
 *
 * `recipients` is the per-recipient delivery snapshot frozen at critical-
 * section entry inside `ChannelService.post` (plan KTD3). Each entry carries
 * `workspaceId` so the renderer can filter to its own delivery row.
 *
 * SANITIZATION CAVEAT: `message.text` and `message.memberName` flow through
 * `LocalPtyDelivery.defaultChannelMessage` / `defaultChannelNudge` (which
 * delegate to `sanitizeA2aName` and an inline strip) before they ever reach a
 * terminal. The event itself, however, is NOT pre-sanitized — any UI that
 * renders `message.text` directly (a panel that doesn't route through the
 * delivery formatter) MUST sanitize first.
 */
export interface ChannelMessageEvent extends WmuxEventBase {
  type: 'channel.message';
  channelId: string;
  /** Per-channel monotonic seq (see plan KTD2). */
  seq: number;
  /** Sender's workspaceId. Also equals the base `workspaceId`. */
  senderWorkspaceId: string;
  /** Every workspaceId the post targeted. Used by `events.poll` to fan out
   *  the event to all member workspaces (parallel to a2a.task's `to` key). */
  recipientWorkspaceIds: string[];
  /** The full posted message (sender, text, seq, postedAt, recipientSnapshot). */
  message: ChannelMessage;
}

/**
 * A2A channels catalog/membership lifecycle (A1). Unlike ChannelMessageEvent (a
 * posted message), this signals that a channel's CATALOG row or MEMBERSHIP
 * changed — create/archive/join/leave/kick/invite — so a renderer that already
 * mirrors the catalog re-syncs instead of going silently stale (the audit's
 * top structural gap: 6 of 7 mutations emitted nothing). It is a SIGNAL: the
 * receiver re-hydrates the channel by id; no authoritative row is embedded, so
 * the daemon stays the single source of truth and a kicked/left member that
 * re-fetches simply finds the channel gone and drops it. Scoped per-recipient
 * by `events.poll` exactly like channel.message.
 */
export interface ChannelCatalogEvent extends WmuxEventBase {
  type: 'channel.catalog';
  channelId: string;
  /** Workspace that performed the change; also equals the base `workspaceId`. */
  actorWorkspaceId: string;
  /** Every workspace that must re-sync this channel: the post-change member set
   *  PLUS any workspace removed by this change. Public-channel creation may
   *  instead carry the single `'*'` sentinel = "broadcast to every workspace"
   *  (discoverability). `events.poll` fans out accordingly. */
  recipientWorkspaceIds: string[];
  /** What changed — advisory; the receiver re-hydrates regardless. 'cursor' =
   *  a member's read cursor advanced (agent ack): the roster's "N behind"
   *  badges hydrate from the same catalog fetch, so a cursor move must
   *  re-sync it too (Codex re-review). */
  reason: 'created' | 'archived' | 'membership' | 'cursor';
}

/**
 * Channels v2 wake worker — the mention-nudge budget for one (channel,
 * member) episode ran out (backoff ladder exhausted, mentions still
 * unread). The worker will NOT re-nudge again until an ack resets the
 * episode; a human must look. Base `workspaceId` = the affected member's
 * workspace.
 */
export interface ChannelNudgeExhaustedEvent extends WmuxEventBase {
  type: 'channel.nudgeExhausted';
  channelId: string;
  channelName: string;
  memberId: string;
  unread: number;
  mentionUnread: number;
}

/**
 * AO-style CI feedback (owner decision 2026-07-18). Emitted ONCE per red
 * transition: the metadata poll (PrCiRouter) tracks the last-seen checks state
 * per pty and fires only on passing/pending → failing, never repeatedly while
 * the PR stays red. `checks` is always 'failing' (the event only exists for
 * that transition), and `cancelled` marks the one where a check was cancelled
 * and none failed, sent once per pane and head commit. A merged or closed PR
 * sends nothing. `prNumber`/`url` point the woken brain at the PR without a
 * poll. Scoped to the owning workspace (base workspaceId); dropped when it
 * can't be resolved (workspace isolation, same as agent.lifecycle).
 */
export interface PrCiEvent extends WmuxEventBase {
  type: 'pr.ci';
  ptyId: string;
  prNumber: number;
  url: string;
  checks: 'failing';
  cancelled?: true;
}

/**
 * AO-style review-feedback routing, slice 2 (owner decision 2026-07-18).
 * Fired once per BATCH of strictly-new review comments on a pane's PR —
 * conversation comments, review verdicts, and inline review comments alike
 * (everything GhPrService.prDetail normalizes). Watermarked on comment
 * `createdAt`, and the first observation of a PR arms silently, so checking
 * out a branch with existing review history never wakes anyone.
 *
 * SANITIZATION: `snippet` is control-stripped + capped at emit time
 * (sanitizeSnippet) but remains reviewer-authored text — any surface that
 * renders it MUST keep treating it as data, never as instructions.
 */
export interface PrReviewEvent extends WmuxEventBase {
  type: 'pr.review';
  ptyId: string;
  prNumber: number;
  url: string;
  /** Strictly-new comments in this batch. */
  count: number;
  /** Author + sanitized snippet of the latest comment in the batch. */
  author: string;
  snippet: string;
}

/**
 * Slice 3 — a pane's PR went CONFLICTING against its base. Edge-triggered per
 * episode by PrReviewRouter (fires once — including on first observation of an
 * already-conflicted PR — and re-arms when the conflict clears). Same
 * workspace scoping and unresolved-drop rule as pr.ci / pr.review.
 */
export interface PrConflictEvent extends WmuxEventBase {
  type: 'pr.conflict';
  ptyId: string;
  prNumber: number;
  url: string;
}

export type WmuxEvent =
  | PaneCreatedEvent
  | PaneClosedEvent
  | PaneFocusedEvent
  | PaneStashedEvent
  | PaneUnstashedEvent
  | SurfaceMovedEvent
  | PaneMetadataChangedEvent
  | WorkspaceMetadataChangedEvent
  | ProcessStartedEvent
  | ProcessExitedEvent
  | AgentLifecycleEvent
  | NotificationReceivedEvent
  | PaneRestartedEvent
  | PaneSupervisionEvent
  | A2aTaskEvent
  | A2aReceivedEvent
  | ChannelMessageEvent
  | ChannelCatalogEvent
  | ChannelNudgeExhaustedEvent
  | PrCiEvent
  | PrReviewEvent
  | PrConflictEvent;

export const RING_CAPACITY = 1024;
export const POLL_DEFAULT_MAX = 256;
