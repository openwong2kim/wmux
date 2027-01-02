// IPC Channel names
import { QUICK_LAUNCH_IPC } from './quickLaunchIpc';
export const IPC = {
  PTY_CREATE: 'pty:create',
  PTY_WRITE: 'pty:write',
  // Main → renderer: a pty:write for this id was dropped (no live session
  // pipe, or the local fallback has no such pty). Payload: (id).
  PTY_WRITE_DROPPED: 'pty:write-dropped',
  // Renderer → main: the renderer is done with this many chars of a pane's live
  // output. Payload: (id, chars); ('', 0) once when a page starts listening.
  // See main/ipc/handlers/rendererOutputFlow.ts.
  PTY_OUTPUT_ACK: 'pty:output-ack',
  // A whole launch line (a resume) typed into a pane: main applies the bot
  // worker merge guard first (main/agents/botWorkerMergeGuard.ts).
  PTY_WRITE_LAUNCH: 'pty:write-launch',
  PTY_RESIZE: 'pty:resize',
  // #766 visibility-based size ownership. Renderer → main fire-and-forget:
  // reports whether a pane is actually on screen (workspace + tab active AND
  // the window itself visible). Forwarded to the daemon so the phone resize
  // route can tell "attached and watched" from "attached but nobody looking".
  PTY_SET_VIEWER_VISIBILITY: 'pty:setViewerVisibility',
  PTY_DISPOSE: 'pty:dispose',
  PTY_CANCEL_CREATE: 'pty:cancel-create',
  PTY_DATA: 'pty:data',
  PTY_EXIT: 'pty:exit',
  PTY_LIST: 'pty:list',
  PTY_PROMOTE: 'pty:promote',
  PTY_HOLD: 'pty:hold',
  // TASK-6 — per-pane agent resource attribution for the Fleet View cockpit.
  // Renderer → main invoke: takes a list of ptyIds, resolves each to its shell
  // PID (via daemon.listSessions), takes ONE Win32_Process CIM snapshot, walks
  // each pane's descendant tree, and returns summed RAM + dominant image name.
  // Polled ONLY while Fleet View is visible (renderer-gated) — zero cost idle.
  PANE_RESOURCES: 'pane:resources',
  PTY_RECONNECT: 'pty:reconnect',
  // Renderer-only CRUD for prompts scheduled against one concrete agent PTY.
  // The main-process runner re-verifies the agent family before bracket-paste
  // delivery, waits while a turn/approval is active, and persists across app
  // restarts.
  SESSION_PROMPT_SCHEDULES_LIST: 'sessionPromptSchedules:list',
  SESSION_PROMPT_SCHEDULES_CREATE: 'sessionPromptSchedules:create',
  SESSION_PROMPT_SCHEDULES_UPDATE: 'sessionPromptSchedules:update',
  SESSION_PROMPT_SCHEDULES_DELETE: 'sessionPromptSchedules:delete',
  // Phase 3 PR-B — live-pipe re-flush. Re-runs the daemon SessionPipe flush on
  // the EXISTING connected socket (no teardown / re-auth), so a hidden pane can
  // be rehydrated from a headless snapshot without an input dead-zone. Distinct
  // from PTY_RECONNECT, which opens a fresh socket. Renderer degrades to
  // reconnect against legacy daemons (code:'legacy-daemon').
  PTY_RESYNC: 'pty:resync',
  // TASK-9 cold-park — read-only PLAIN-TEXT snapshot of a session's grid from
  // the daemon ring (ANSI stripped, rows + wrap flags). Used by the cross-pane
  // search / readScreen fallback when a workspace is cold-parked and has no
  // renderer xterm buffer, so parked panes are searched, never silently skipped.
  PTY_READ_TEXT: 'pty:readText',
  // X8 pane supervision. PTY_RESTARTED fires when the daemon's PaneSupervisor
  // re-created a session under the SAME id with a fresh PTY (a supervised
  // restart). Distinct from PTY_EXIT — the renderer must re-attach the
  // existing reconnect machinery, NOT run the died-path cleanup. Payload:
  // { ptyId, restartCount, exitCode }.
  PTY_RESTARTED: 'pty:restarted',
  // Main is re-flushing a pane the renderer did not ask about (its session
  // pipe fell behind, SessionPipe): arm for the replay as for its own resync.
  // Payload: ptyId. PTY_RESYNC_FAILED: that re-flush failed; payload: ptyId, code.
  PTY_RESYNC_STARTING: 'pty:resync-starting',
  PTY_RESYNC_FAILED: 'pty:resync-failed',
  // X8 — sticky supervision status flip (runaway-guard trip → 'stopped',
  // manual rearm/stop). Always forwarded for badge sync; main also raises an
  // OS toast on guard trips only. Payload: { ptyId, status, reason, restartCount }.
  SUPERVISION_CHANGED: 'supervision:changed',
  // The daemon's agent process-death edge (the tracker saw the pane's agent
  // exit with no successor). The renderer drops the pane's agent row on it
  // instead of waiting for its 15 s liveness poll. Payload: { ptyId, slug }.
  AGENT_PROCESS_EXIT: 'agent:processExit',
  // X8 — renderer → main invoke channels for the supervision control surface
  // (pane context menu rearm / stop). Renderer-only by design: only the user
  // re-arms a tripped guard, never an external MCP/CLI client. Forwarded to
  // the daemon's renderer-only daemon.superviseRearm / daemon.superviseStop.
  SUPERVISE_REARM: 'supervise:rearm',
  SUPERVISE_STOP: 'supervise:stop',
  // Fires once per attach, after the daemon SessionPipe's ring-buffer
  // flush completes. Payload: (sessionId, recoveredBytes). The renderer
  // uses recoveredBytes>0 as the signal to wipe its .txt-cache replay
  // before letting the live PTY output compose on a clean buffer.
  PTY_FLUSH_COMPLETE: 'pty:flush-complete',
  SHELL_LIST: 'shell:list',
  // #1103 — WSL distro names (`wsl --list --quiet`), for the default-terminal
  // distro picker. [] off Windows / on any enumeration failure.
  SHELL_WSL_DISTROS: 'shell:wsl-distros',
  FONTS_LIST: 'fonts:list',
  SESSION_SAVE: 'session:save',
  // A4 — non-blocking periodic autosave. Same payload/atomicity as SESSION_SAVE
  // (tmp+rename+.bak) but the main-side write is async so the 5s crash-safety
  // tick never blocks the main event loop. Event-driven ptyId-change saves and
  // all exit paths keep using the synchronous SESSION_SAVE / flushSync, so
  // reboot survival is unchanged.
  SESSION_SAVE_ASYNC: 'session:saveAsync',
  SESSION_LOAD: 'session:load',
  NOTIFICATION: 'notification:new',
  // E5 — dock/tray badge unread count. Renderer sends a count update whenever
  // the total unread changes; main applies it to the platform badge surface
  // (macOS dock, Windows tray tooltip).
  NOTIFICATION_BADGE_COUNT: 'notification:badge-count',
  // Windows taskbar: the overlay setting and whether any agent is running
  // (main/taskbarStatus.ts). The overlay count itself rides BADGE_COUNT.
  NOTIFICATION_TASKBAR_STATE: 'notification:taskbar-state',
  // X2 — OS toast click → jump to the originating pane. Main sends the
  // toast's {ptyId, workspaceId} context; renderer resolves and activates
  // the workspace/pane/surface (see useNotificationListener).
  NOTIFICATION_FOCUS: 'notification:focus',
  // Renderer-decided OS toast. The notification policy (single decision
  // point for every surface) emits an `osToast` action when the window is
  // unfocused; the listener relays it here and main shows it WITHOUT the
  // legacy any-window-focused suppression (ToastManager.showDirect).
  // Payload: { title, body, ptyId?, workspaceId? } — the toast click context.
  NOTIFICATION_OS_TOAST: 'notification:os-toast',
  // Renderer confirms its notification IPC listener is attached (fired once
  // per mount, from useNotificationListener's effect). dispatchNotification
  // consults main's mirror of this to decide whether webContents.send would
  // actually be received, or whether to fall back to a direct OS toast —
  // a live BrowserWindow does not imply a live listener (deferred initial
  // load, mid-reload crash recovery, or a renderer that hasn't mounted yet
  // all leave the window alive with nothing on the other end of send()).
  NOTIFICATION_LISTENER_READY: 'notification:listener-ready',
  CWD_CHANGED: 'notification:cwd-changed',
  /** J3 §3: initialCommand 재시도 소진(프롬프트 미발사) — payload: sessionId. */
  PTY_INITIAL_CMD_EXHAUSTED: 'notification:initial-cmd-exhausted',
  GIT_BRANCH_CHANGED: 'notification:git-branch-changed',
  TERMINAL_TITLE_CHANGED: 'terminal:title-changed',
  METADATA_UPDATE: 'metadata:update',
  METADATA_REQUEST: 'metadata:request',
  // P2 — one-shot renderer→main pull of all current pane labels (paneId → label)
  // to seed the volatile paneLabel mirror on mount (hydrate emits no events).
  METADATA_SNAPSHOT: 'metadata:snapshot',
  /** The failing required checks on the panes' PRs (Inbox to-dos): list, and main's "changed". */
  PR_CI_TODOS_LIST: 'metadata:prCiTodos:list',
  PR_CI_TODOS_CHANGED: 'metadata:prCiTodos:changed',
  /** A paused PR's to-do (fix-cycle cap, #1904): resume its nudges, or dismiss it. */
  PR_CI_TODO_RESUME: 'metadata:prCiTodos:resume',
  PR_CI_TODO_DISMISS: 'metadata:prCiTodos:dismiss',
  // P2 — renderer GUI pane rename → MetadataStore.set (the only non-MCP writer).
  METADATA_SET: 'metadata:set',
  // Renderer Fleet dropdown → set a pane's operator-assigned orchestrator role
  // (custom['orchestrator.role']) via MetadataStore.set (custom deep-merge).
  METADATA_SET_ROLE: 'metadata:set-role',
  // Phase 3: RPC bridge (Main ↔ Renderer)
  RPC_COMMAND: 'rpc:command',
  RPC_RESPONSE: 'rpc:response',
  // Renderer → main: invoke the pipe RpcRouter from a renderer-side caller
  // (used by the in-renderer `__wmuxEventsPoll` and `__wmuxChannelsRpc`
  // bridges installed in `useRpcBridge.ts`). The renderer is a trusted
  // first-party surface — no separate capability check happens here; the
  // router's own PermissionEnforcer applies per-method. Mirrors the
  // shape of the external pipe-client envelope: `{ method, params }`
  // in, the dispatch response out.
  RPC_INVOKE: 'rpc:invoke',
  // Renderer → main: mutate a channel (create/post/join/leave/archive) from the
  // first-party in-app channels UI (D5). Unlike RPC_INVOKE, this is a dedicated
  // renderer-only ipcMain.handle surface — NOT exposed on the pipe RpcRouter —
  // so a same-user pipe/MCP client cannot reach it (the same boundary
  // project-config relies on). The in-app composer/create UI has no senderPtyId,
  // so the pipe-facing a2a.channel.* handler would fail it closed; here the main
  // process trusts the renderer-supplied verifiedWorkspaceId (the human/CEO
  // workspace, sound by the Electron process boundary) and forwards to the
  // daemon, whose authz gates run against it. See channelLocal.handler.ts.
  CHANNEL_MUTATE_LOCAL: 'channels:mutate-local',
  // Renderer → main: paste a message into a pty and submit it, gated by the
  // raw-input approval guard `input.send` applies, re-checked before the Enter
  // (input.rpc.ts `gatedPasteSubmit`). Used for every non-operator delivery
  // (A2A, channel mention nudges). Renderer-only, not on the pipe.
  GATED_SUBMIT: 'pty:gated-submit',
  // J1 fan-out — renderer(다이얼로그) → main: 프롬프트 1개 → N 격리 태스크 스폰.
  // main의 FanOutService가 데몬 RPC(mission.start/update/invite)와 렌더러 spawn을
  // 조립한다. 렌더러 신뢰 신원(verifiedWorkspaceId)은 channelLocal과 동일 trust
  // basis(Electron 프로세스 경계). 파이프 미노출 — 같은 사용자 MCP 클라가 못 닿는다.
  FANOUT_START: 'fanout:start',
  FANOUT_WORKER_MODE_GET: 'fanout:workerMode:get',
  FANOUT_WORKER_MODE_SET: 'fanout:workerMode:set',
  FANOUT_REQUIRE_APPROVAL_GET: 'fanout:requireApproval:get',
  FANOUT_REQUIRE_APPROVAL_SET: 'fanout:requireApproval:set',
  FANOUT_LIVE_CAP_GET: 'fanout:liveTaskCap:get',
  FANOUT_LIVE_CAP_SET: 'fanout:liveTaskCap:set',
  FANOUT_HOURLY_CAP_GET: 'fanout:hourlyTaskCap:get',
  FANOUT_HOURLY_CAP_SET: 'fanout:hourlyTaskCap:set',
  // A2A task retention (#3068): days, or null for off.
  A2A_TASK_RETENTION_GET: 'a2a:taskRetention:get',
  A2A_TASK_RETENTION_SET: 'a2a:taskRetention:set',
  // The task supervisor workspace (#3068): Settings only.
  A2A_TASK_SUPERVISOR_GET: 'a2a:taskSupervisor:get',
  A2A_TASK_SUPERVISOR_SET: 'a2a:taskSupervisor:set',
  // A workspace closed: a grant naming it ends (revoke only; main window only).
  A2A_TASK_SUPERVISOR_WORKSPACE_CLOSED: 'a2a:taskSupervisor:workspaceClosed',
  // Its Inbox records (shared/a2aTaskSupervisor.ts TaskSupervisorInboxRecord): main window only.
  A2A_TASK_SUPERVISOR_RECORDS_LIST: 'a2a:taskSupervisor:records:list',
  A2A_TASK_SUPERVISOR_RECORDS_MARK: 'a2a:taskSupervisor:records:mark',
  A2A_TASK_SUPERVISOR_RECORD_ADDED: 'a2a:taskSupervisor:records:added',
  FANOUT_TASKS_PER_CALL_GET: 'fanout:tasksPerCall:get',
  FANOUT_TASKS_PER_CALL_SET: 'fanout:tasksPerCall:set',
  FANOUT_DEPTH_GET: 'fanout:depth:get',
  FANOUT_DEPTH_SET: 'fanout:depth:set',
  FANOUT_DEPTH_RESET_NOTICE_GET: 'fanout:depth:reset-notice:get',
  FANOUT_DEPTH_RESET_NOTICE_ACK: 'fanout:depth:reset-notice:ack',
  FANOUT_TRUST_AGY_FOLDERS_GET: 'fanout:trustAgyFolders:get',
  FANOUT_TRUST_AGY_FOLDERS_SET: 'fanout:trustAgyFolders:set',
  FANOUT_ACCOUNT_POOL_GET: 'fanout:accountPool:get',
  FANOUT_ACCOUNT_POOL_SET: 'fanout:accountPool:set',
  FANOUT_OWNER_ANSWERS_GET: 'fanout:ownerAnswers:get',
  FANOUT_OWNER_ANSWERS_SET: 'fanout:ownerAnswers:set',
  FANOUT_NESTED_CLOSE_GET: 'fanout:nestedClose:get',
  FANOUT_NESTED_CLOSE_SET: 'fanout:nestedClose:set',
  WORKER_FENCE_OFF_GET: 'workerFence:off:get',
  WORKER_FENCE_OFF_SET: 'workerFence:off:set',
  PANE_FENCE_SET: 'paneFence:set',
  FANOUT_AUDIT_RECENT: 'fanout:audit:recent',
  FANOUT_LINEAGE: 'fanout:lineage',
  FANOUT_PRESETS_GET: 'fanout:presets:get',
  FANOUT_PRESETS_SET: 'fanout:presets:set',
  FANOUT_CUSTOM_AGENTS_GET: 'fanout:customAgents:get',
  FANOUT_CUSTOM_AGENTS_SET: 'fanout:customAgents:set',
  /** Each listed custom agent's approval state (main's customAgentApprovals). */
  FANOUT_CUSTOM_AGENTS_APPROVALS: 'fanout:customAgents:approvals',
  /** Ask main to open its approval dialog for one agent; carries no decision. */
  FANOUT_CUSTOM_AGENTS_ASK_APPROVAL: 'fanout:customAgents:askApproval',
  // J3 태스크 수명주기 — renderer → main(파이프 미노출, channelLocal과 동일 trust).
  //  TASK_CLOSE: remove 성공→close 커밋 순서 오케스트레이션(TaskCloseService).
  //  TASK_CREATE_PR: gh 4중 게이트 1클릭 PR(TaskPrService).
  //  WORKTASK_SCAN: 전용 루트 디스크 정본 정리 스캔(WorktaskScanService).
  //  WORKTASK_REFIRE: 미발사 재발사 — prompt.md 실존 검사 후 원래 initialCommand
  //    (에이전트 기동+프롬프트 주입)를 정상 경로와 동일 sanitize로 재전송(§3·F2).
  TASK_CLOSE: 'task:close',
  TASK_CREATE_PR: 'task:create-pr',
  WORKTASK_SCAN: 'worktask:scan',
  WORKTASK_REFIRE: 'worktask:refire',
  // Read-only: how many panes were started inside the given task worktrees (close confirm).
  WORKTASK_COUNT_PANES: 'worktask:count-panes',
  // Phone worktrees (no task) in the cleanup list: remove by path, then
  // optionally delete their phone/<slug> branch.
  WORKTASK_REMOVE_PHONE: 'worktask:remove-phone',
  WORKTASK_DELETE_PHONE_BRANCH: 'worktask:delete-phone-branch',
  // Company seat worktrees nothing uses any more are removed by this sweep
  // (main company/seatCleanup.ts); `{ keep }` holds every folder a live,
  // stashed or archived pane is in.
  WORKTASK_SWEEP_COMPANY_SEATS: 'worktask:sweep-company-seats',
  // A company seat folder the cleanup list shows: remove it by path, then
  // optionally delete its company/<slug> branch.
  WORKTASK_REMOVE_COMPANY_SEAT: 'worktask:remove-company-seat',
  WORKTASK_DELETE_COMPANY_SEAT_BRANCH: 'worktask:delete-company-seat-branch',
  //   AGENT_MODELS_LIST (invoke) renderer → main: the models an agent CLI
  //                   reports (`agy models`, `codex debug models`, claude's
  //                   static list), cached in main. `{ agent, refresh? }` →
  //                   ModelCatalogResult. Never rejects for a missing CLI.
  AGENT_MODELS_LIST: 'agents:models:list',
  //   AGY_TRUST_FOLDER (invoke) renderer → main: list a fan-out task folder in
  //   agy's trustedWorkspaces before agy launches there (main/agents/agyTrust).
  AGY_TRUST_FOLDER: 'agents:agy:trust-folder',
  //   DECK_FANOUT_CALLER (send) main → renderer: a fan-out worker's turn
  //                   ended. Carries the task pointer and the requester's
  //                   pane/surface ids only (no PTY id, no worker text); the
  //                   renderer types one fixed line into that pane if it is
  //                   still there and idle.
  DECK_FANOUT_CALLER: 'deck:fanout-caller',
  //   DECK_FANOUT_CALLER_SESSION (invoke) renderer → main: the verified agent
  //                   incarnation in a PTY, so a pointer is bound to the
  //                   caller's session. Null when unverified or not daemon-backed.
  DECK_FANOUT_CALLER_SESSION: 'deck:fanout-caller:session',
  //   DECK_FANOUT_CALLER_SUBMIT (invoke) renderer → main: write the fixed
  //                   nudge line through the delivery gate and the daemon.
  DECK_FANOUT_CALLER_SUBMIT: 'deck:fanout-caller:submit',
  //   DECK_PR_OWNER (send) main → renderer: a PR event (CI failed, checks
  //                   passed, review comment, merge conflict). The renderer
  //                   finds the one agent pane whose checkout is that PR and
  //                   writes through DECK_FANOUT_CALLER_SUBMIT
  //                   (main/deck/prOwnerNotify.ts).
  DECK_PR_OWNER: 'deck:pr-owner',
  //   DECK_MOA_DECISIONS — every workspace's pending bot question, for Fleet's
  //   tickets and the phone sidebar ({ decisions: MoaPendingDecision[] }).
  //   DECK_MOA_CHANGED (send, main → renderer, no payload) says it moved.
  DECK_MOA_CHANGED: 'deck:moa:changed',
  DECK_MOA_DECISIONS: 'deck:moa:decisions',
  //   DECK_EXPIRED_DECISIONS — the pending decisions an earlier version raised
  //   that this startup removed, taken once for a one-time notice (a second
  //   call gets none) ({ decisions: ExpiredDecision[] }, main/deck/deckDecisionStore.ts).
  DECK_EXPIRED_DECISIONS: 'deck:expired-decisions',
  //   HOOKS_BRIDGE_* — the Claude Code hook bridge (wmux setup-hooks, in-app).
  //   STATUS reports whether the wmux hook entries are installed in
  //   ~/.claude/settings.json; INSTALL performs the same idempotent install as
  //   the CLI. Explicitly user-triggered from the install prompt — wmux never
  //   edits Claude settings behind the operator's back (owner decision
  //   2026-07-17). Renderer-only trust boundary.
  HOOKS_BRIDGE_STATUS: 'hooks:bridge:status',
  HOOKS_BRIDGE_INSTALL: 'hooks:bridge:install',
  //   UPDATE — #2404, the Settings card's Update button: adds the hooks a newer
  //   build expects to an existing install and rewrites only outdated wmux
  //   entries. User-clicked, like INSTALL.
  HOOKS_BRIDGE_UPDATE: 'hooks:bridge:update',
  // An account folder's own copy of Claude settings: the same Update, by id.
  HOOKS_BRIDGE_UPDATE_ACCOUNT: 'hooks:bridge:update-account',
  //   ALLOW_WORKER_TOOLS — the Settings button that adds the minimal fan-out
  //   worker tool list to permissions.allow. User-clicked, like INSTALL.
  HOOKS_BRIDGE_ALLOW_WORKER_TOOLS: 'hooks:bridge:allow-worker-tools',
  //   PROMPT_PREF_* — the durable "Don't ask again" for the install prompt.
  //   GET is read by the prompt before it decides to show; SET is written only
  //   by that explicit click, and cleared again from Settings. Refusing the
  //   install is an operator decision and must outlive the process that heard
  //   it — "Later" stays renderer-local and session-scoped.
  HOOKS_BRIDGE_PROMPT_PREF_GET: 'hooks:bridge:prompt-pref:get',
  HOOKS_BRIDGE_PROMPT_PREF_SET: 'hooks:bridge:prompt-pref:set',
  //   STATUSLINE_BRIDGE — mirrors HOOKS_BRIDGE for the per-account usage
  //   statusline (`wmux setup-statusline`). STATUS reports per-target install
  //   state; INSTALL performs the same idempotent install as the CLI. Same
  //   explicit-user-trigger constraint — never auto-run at boot.
  STATUSLINE_BRIDGE_STATUS: 'statusline:bridge:status',
  STATUSLINE_BRIDGE_INSTALL: 'statusline:bridge:install',
  //   WORKSPACE_MIRROR_PUSH (send) renderer → main: a fire-and-forget full
  //   snapshot of the workspace tree + per-pane agent status. Feeds the
  //   main-process WorkspaceMirror so routing / hook resolution can be served
  //   locally instead of via the `workspace.list` renderer round-trip (which a
  //   large-buffer flush storm starves). Snapshot-only — never read by the UI,
  //   never authoritative for focus. Full replacement (last write wins).
  WORKSPACE_MIRROR_PUSH: 'workspace:mirror:push',
  //   ACCOUNT_* (invoke) renderer → main: multi-account registry CRUD +
  //   per-workspace bindings. Renderer-only trust boundary (main owns
  //   accounts.json; the renderer never resolves spawn env). Onboarding
  //   provisions an isolated config dir (hybrid share) and reports credential
  //   status by polling; the renderer commits ACCOUNT_ADD once login lands.
  QUICK_COMMAND_LIST: 'quick-command:list',
  QUICK_COMMAND_REPLACE: 'quick-command:replace',
  ACCOUNT_LIST: 'account:list',
  ACCOUNT_ONBOARD_PREPARE: 'account:onboard:prepare',
  ACCOUNT_ADD: 'account:add',
  ACCOUNT_RENAME: 'account:rename',
  ACCOUNT_SET_GROUP: 'account:set-group',
  ACCOUNT_REMOVE: 'account:remove',
  ACCOUNT_SET_BINDING: 'account:set-binding',
  ACCOUNT_CREDENTIAL_STATUS: 'account:credential-status',
  // Account vault (main/account/accountVault.ts): names and metadata only;
  // values never cross to the renderer.
  ACCOUNT_VAULT_LIST: 'account:vault:list',
  ACCOUNT_VAULT_SAVE_CLIPBOARD: 'account:vault:save-clipboard',
  ACCOUNT_VAULT_GENERATE: 'account:vault:generate',
  ACCOUNT_VAULT_SET_INJECT: 'account:vault:set-inject',
  ACCOUNT_VAULT_DELETE: 'account:vault:delete',
  // A new Claude account from a `claude setup-token` token on the clipboard.
  ACCOUNT_ADD_WITH_TOKEN: 'account:add-with-token',
  // Continue a pane's Claude conversation on another account (invoke,
  // renderer → main → daemon `session.continueOnAccount`).
  ACCOUNT_CONTINUE_PANE: 'account:continue-pane',
  // M2 — per-account usage (hook-gated, opt-in). LIST pulls the current cache on
  // Settings mount; REFRESH (renderer → main) forces a manual probe for one
  // account (explicit user action, bypasses the opt-in/cooldown gates); UPDATE
  // (main → renderer) pushes a single account's entry when its cache changes.
  ACCOUNT_USAGE_LIST: 'account:usage:list',
  ACCOUNT_WSL_STATUS: 'account:wsl:status',
  ACCOUNT_USAGE_REFRESH: 'account:usage:refresh',
  ACCOUNT_USAGE_UPDATE: 'account:usage:update',
  // Idle rises (main/usage/idleRise.ts): LIST pulls every account's records;
  // UPDATE (main → renderer) says they changed; PANE_MOVED (renderer → main)
  // says a pane now runs on another account, so its account is unknown.
  IDLE_RISE_LIST: 'account:idle-rise:list',
  IDLE_RISE_UPDATE: 'account:idle-rise:update',
  IDLE_RISE_PANE_MOVED: 'account:idle-rise:pane-moved',
  // Machine health (main/health/machineHealth.ts): GET pulls the latest
  // sample; UPDATE (main → renderer) pushes a changed one; the spawn policy
  // (main/health/spawnGate.ts) is read and written by Settings only.
  MACHINE_HEALTH_GET: 'machine-health:get',
  MACHINE_HEALTH_UPDATE: 'machine-health:update',
  MACHINE_HEALTH_POLICY_GET: 'machine-health:policy:get',
  MACHINE_HEALTH_POLICY_SET: 'machine-health:policy:set',
  // Auto-pause of the pane tree freezing the machine: Settings only.
  MACHINE_HEALTH_AUTO_PAUSE_GET: 'machine-health:auto-pause:get',
  MACHINE_HEALTH_AUTO_PAUSE_SET: 'machine-health:auto-pause:set',
  // Paused pane trees (shared/paneTreeUsage): the renderer's boot list, main →
  // renderer push of one pane (`{ ptyId, paused: PaneTreePausedInfo | null }`),
  // and the owner's Pause / Resume / Stop, relayed to the daemon by main.
  PANE_TREE_PAUSED_LIST: 'pane-tree:paused:list',
  PANE_TREE_PAUSED_CHANGED: 'pane-tree:paused:changed',
  PANE_TREE_ACT: 'pane-tree:act',
  // Deliveries main holds for a busy pane (shared/heldDelivery): the
  // renderer's list of `HeldDeliveryCount`s, and main's push of the whole
  // list each time it changes.
  HELD_DELIVERIES_LIST: 'held-deliveries:list',
  HELD_DELIVERIES_CHANGED: 'held-deliveries:changed',
  // Quota-driven account choice for Claude and Codex launches (per vendor
  // switch + quota rows).
  ACCOUNT_ROTATION_GET: 'account:rotation:get',
  ACCOUNT_ROTATION_SET: 'account:rotation:set',
  // agy (Antigravity CLI) accounts. agy keeps one machine-wide sign-in, so
  // these swap the active account rather than bind one per workspace. LIST /
  // mutations are renderer → main invokes; CHANGED (main → renderer) is a
  // payload-free nudge to re-list.
  AGY_ACCOUNT_LIST: 'agy-account:list',
  AGY_ACCOUNT_ADD_CURRENT: 'agy-account:add-current',
  AGY_ACCOUNT_LOGIN_BEGIN: 'agy-account:login:begin',
  AGY_ACCOUNT_LOGIN_CANCEL: 'agy-account:login:cancel',
  AGY_ACCOUNT_ACTIVATE: 'agy-account:activate',
  AGY_ACCOUNT_RENAME: 'agy-account:rename',
  AGY_ACCOUNT_REMOVE: 'agy-account:remove',
  AGY_ACCOUNT_SET_AUTO_ROTATE: 'agy-account:set-auto-rotate',
  AGY_ACCOUNT_CHANGED: 'agy-account:changed',
  // Clipboard (main process bridge)
  CLIPBOARD_WRITE: 'clipboard:write',
  CLIPBOARD_READ: 'clipboard:read',
  CLIPBOARD_READ_IMAGE: 'clipboard:read-image',
  CLIPBOARD_HAS_IMAGE: 'clipboard:has-image',
  /** The remote-session client (`ssh`) in a pane's foreground, or null. */
  CLIPBOARD_PANE_REMOTE_SHELL: 'clipboard:pane-remote-shell',
  /** Write text that main takes back off the clipboard at its expiry or on quit. */
  CLIPBOARD_WRITE_EPHEMERAL: 'clipboard:write-ephemeral',
  /** Clear the ephemeral text unless it equals the still-valid value passed. */
  CLIPBOARD_KEEP_EPHEMERAL: 'clipboard:keep-ephemeral',
  SYSTEM_BUILTIN_DISPLAY: 'system:builtin-display',
  // Fired by main's powerMonitor 'resume' so the renderer can rebuild GPU
  // state that sleep may have invalidated (shared glyph atlas — see
  // terminal/atlasWakeRecovery.ts).
  SYSTEM_RESUMED: 'system:resumed',
  // Keep the computer awake (main/power/sleepPrevention.ts). Renderer → main:
  // the saved mode, and whether any local agent is working. Main → renderer:
  // the window the system slept through, for the missed-runs notice.
  POWER_SLEEP_MODE: 'power:sleep-mode',
  POWER_AGENTS_WORKING: 'power:agents-working',
  POWER_SLEPT: 'power:slept',
  /** Windows' "Animation effects" off, which Chromium's
   *  prefers-reduced-motion misses there (main/reducedMotion.ts). */
  SYSTEM_REDUCED_MOTION: 'system:reduced-motion',
  // Phase 4: Auto updater
  UPDATE_CHECK: 'update:check',
  UPDATE_AVAILABLE: 'update:available',
  UPDATE_NOT_AVAILABLE: 'update:not-available',
  UPDATE_ERROR: 'update:error',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_INSTALL: 'update:install',
  // #866 — the renderer PULLS a refused install's reason once it is mounted
  // and can actually show it. Main pushing on a timer raced the mount and
  // dropped the notice into a window with no listener; the take is what
  // clears the on-disk marker, so a notice nobody received survives to the
  // next boot instead of being consumed by the attempt.
  UPDATE_TAKE_REFUSED_INSTALL: 'update:take-refused-install',
  // #897 — read (do NOT clear) the update that is downloaded and waiting for
  // the user. Pulled by an always-mounted surface for the same reason the
  // refused-install notice is: the push fires once, into the Settings panel.
  UPDATE_GET_PENDING_INSTALL: 'update:get-pending-install',
  // Read what Settings › Updates must say even when no event reached it:
  // in-app updates are off for this instance (a data suffix), or the
  // published update failed verification and is not retried until it changes.
  /** Whether installing now can leave the running panes alone (Windows). */
  UPDATE_KEEPS_PANES: 'update:keeps-panes',
  UPDATE_GET_NOTICE: 'update:get-notice',
  // Settings sync (renderer → main)
  TOAST_ENABLED: 'settings:toast-enabled',
  // #516 — renderer mirrors the muted notification categories so the
  // no-renderer toast fallback in dispatchNotification can honor them.
  MUTED_NOTIFICATION_CATEGORIES: 'settings:muted-notification-categories',
  AUTO_UPDATE_ENABLED: 'settings:auto-update-enabled',
  // Settings › General "Block passwords and keys in commits, pushes and PRs",
  // mirrored to main, which runs those paths (main/git/secretGuardSetting.ts).
  SECRET_GUARD_ENABLED: 'settings:secret-guard-enabled',
  // Settings › Git safety "Show pull request status", mirrored to main
  // (main/metadata/prStatusSetting.ts), which runs `gh pr view`.
  PR_STATUS_ENABLED: 'settings:pr-status-enabled',
  PR_FIX_CYCLE_CAP: 'settings:pr-fix-cycle-cap',
  REVIEW_NUDGE_HOLD_MINUTES: 'settings:review-nudge-hold-minutes',
  // Settings › Language and updates "Spell check" (main/spellcheckSetting.ts).
  SPELLCHECK_ENABLED: 'settings:spellcheck-enabled',
  DAEMON_KEPT_OLDER: 'daemon:kept-older',
  DAEMON_RESTART_KEPT: 'daemon:restart-kept',
  TERMINAL_CORE_SETTINGS_GET: 'settings:terminal-core:get',
  LABS_SETTINGS_GET: 'settings:labs:get',
  LABS_SETTINGS_SET: 'settings:labs:set',
  PANE_CLOSE_SETTINGS_GET: 'settings:pane-close:get',
  PANE_CLOSE_SETTINGS_SET: 'settings:pane-close:set',
  LABS_WONGTTY_WASM: 'settings:labs:wongtty-wasm',
  // #1103 — the renderer's default-WSL-distro choice, pushed to main so
  // pty.create can inject `wsl.exe -d <distro>` at the shell-resolution
  // choke point without threading it through every create call.
  SETTINGS_DEFAULT_WSL_DISTRO: 'settings:default-wsl-distro',
  SETTINGS_DEFAULT_SHELL: 'settings:default-shell',
  // Phase 2.2 — MCP plugin permission approval (main → renderer subscribe,
  // renderer → main response). Emitted when the enforcer rejects an
  // unconfirmed plugin in enforce mode and the ApprovalQueue mints a
  // prompt. The renderer's PermissionApprovalDialog renders the prompt
  // and sends the user's decision back over PERMISSION_PROMPT_RESOLVE.
  PERMISSION_PROMPT_OPEN: 'permission:prompt-open',
  PERMISSION_PROMPT_RESOLVE: 'permission:prompt-resolve',
  // Main → renderer push fired from INSIDE ApprovalQueue.resolvePrompt AND
  // cancelPrompt the moment a prompt leaves the queue (resolved by the modal,
  // the pluginHost deadlock-break, or a coalesced sibling). Lets the renderer
  // approval-inbox remove the row. Payload: { promptId }.
  PERMISSION_PROMPT_CLOSED: 'permission:prompt-closed',
  // browser_request_help — the agent hands one browser step to the human.
  // Deliberately modelled on the permission-prompt trio above rather than the
  // RPC_COMMAND path: an agent-authored prompt string is untrusted text with a
  // Done/Cancel answer, so the channel that carries it stays structurally
  // incapable of reaching anything else. Payloads: BrowserHelpRequestInfo on
  // OPEN, `{ requestId, outcome }` on RESOLVE, `{ requestId }` on CLOSED.
  // Timeouts are main's (HelpRequests holds the deadline), never the renderer's.
  BROWSER_HELP_OPEN: 'browser:help-open',
  BROWSER_HELP_RESOLVE: 'browser:help-resolve',
  BROWSER_HELP_CLOSED: 'browser:help-closed',
  /** main → renderer: an unbound workspace's browser call used the shared default Chrome profile. */
  CHROME_PROFILE_FALLBACK: 'browser:chrome-profile-fallback',
  // #898 — main → renderer push, once at startup, when a Claude Code plugin
  // install is found whose bridge still forces a permission prompt. wmux
  // refreshes its OWN copy of the bridge but never the plugin's, so this tells
  // the user to run the plugin update. Payload: StalePluginGate[].
  PLUGIN_GATE_STALE: 'plugin:gate-stale',
  // renderer → main invoke, on mount: true exactly once per portable data dir
  // when this macOS copy runs outside Applications and so uses separate data.
  PORTABLE_DATA_NOTICE_CLAIM: 'app:portable-data-notice-claim',
  // LanLink PR-2 — main → renderer push of a materialized read-only REMOTE
  // inbox item (origin:'remote', off-machine peer). RemoteInboxBridge sends it
  // after a daemon.inbox.poll; the renderer's useRemoteInboxBridge projects it
  // into the remoteInbox slice. Deliberately a DEDICATED channel (like
  // permissionPrompt) — never the RPC_COMMAND path — so a remote message is
  // structurally incapable of reaching submitToPty / the a2a execute funnel.
  // Payload: RemoteInboxItem.
  LANLINK_REMOTE: 'lanlink:remote',
  // LanLink PR-2 — renderer → main replay request. Fired by useRemoteInboxBridge
  // on mount (AFTER its onRemote listener is installed). Main resets the
  // RemoteInboxBridge delivery cursor to 0 and re-pulls, so a reloaded or
  // just-mounted renderer re-materializes the full live inbox (isNew dedups).
  // Closes the renderer-reload / cold-start delivery gap.
  LANLINK_RESYNC: 'lanlink:resync',
  // Shell
  SHELL_OPEN_EXTERNAL: 'shell:open-external',
  // Open an absolute filesystem path in the OS default app / explorer.
  // Triggered by Ctrl+click (mac: Cmd+click) on a path token rendered in the terminal.
  // Path is validated main-side: must be absolute, no NUL bytes, length-capped.
  SHELL_OPEN_PATH: 'shell:open-path',
  // Renderer → main: detect folder-opening apps available on the system.
  // Returns AppEntry[] — the renderer uses this to populate the "Open with"
  // submenu on workspace items. Called on demand (context menu open), not cached.
  SHELL_DETECT_APPS: 'shell:detect-apps',
  // Renderer → main: open a folder with a specific detected app.
  // Payload: { appId: string, folderPath: string }.
  // Resolves { ok: boolean, error?: string }.
  SHELL_OPEN_WITH: 'shell:open-with',
  GIT_STATUS: 'git:status',
  // J2 — diff 리뷰·hunk 채택
  DIFF_READ: 'diff:read',
  DIFF_APPLY_HUNKS: 'diff:applyHunks',
  // 워크스페이스 diff 진입점 — 임의 cwd를 자기 worktree toplevel로 정규화.
  // (서브디렉토리 cwd를 그대로 diff:read에 넘기면 untracked 합성의
  //  join(worktreePath, rel)이 repo-root 상대경로와 어긋난다.)
  DIFF_RESOLVE_REPO: 'diff:resolveRepo',
  // Git page — a folder that is not a repo itself: the repositories in its
  // subfolders (two levels deep), each as its worktree toplevel (#2438).
  DIFF_SCAN_REPOS: 'diff:scanRepos',
  // Fleet Ready to review — a task's change counts only (numstat + untracked),
  // no patch text; answers `unchanged` when the worktree state key matches.
  DIFF_SUMMARY: 'diff:summary',
  // Git page Worktrees — how many paths have uncommitted changes, from
  // `git status` alone (no file is read).
  DIFF_STATUS: 'diff:status',
  // Deck Git 탭 — 워크트리 GUI (list/add/remove; remove는 --force 미제공)
  WORKTREE_LIST: 'worktree:list',
  WORKTREE_ADD: 'worktree:add',
  WORKTREE_REMOVE: 'worktree:remove',
  // Git 탭 머지 세션 — 격리 integration 워크트리 기반(start/status/land/discard)
  WORKTREE_MERGE_START: 'worktree:mergeStart',
  WORKTREE_MERGE_STATUS: 'worktree:mergeStatus',
  WORKTREE_MERGE_VERIFY: 'worktree:mergeVerify',
  WORKTREE_MERGE_LAND: 'worktree:mergeLand',
  WORKTREE_MERGE_DISCARD: 'worktree:mergeDiscard',
  // Sibling worktree collision watch: renderer sends pane folders + setting,
  // main pushes the files two sibling worktrees both touch.
  SIBLING_COLLISION_WATCH: 'worktree:siblingCollisionWatch',
  SIBLING_COLLISION_POKE: 'worktree:siblingCollisionPoke',
  SIBLING_COLLISION_UPDATE: 'worktree:siblingCollisionUpdate',
  // Git 탭 PR 섹션 — gh CLI 기반 PR 목록·코멘트(성긴 pull, 30s TTL)
  GITHUB_PR_LIST: 'github:prList',
  GITHUB_PR_DETAIL: 'github:prDetail',
  GITHUB_REPO_KEY: 'github:repoKey',
  // Git page Issues view (gh CLI, 30s TTL, rate-limit breaker)
  GITHUB_ISSUE_LIST: 'github:issueList',
  GITHUB_ISSUE_DETAIL: 'github:issueDetail',
  // The signed-in gh login and the viewer's role on a repo (read on Git page show, cached in main)
  GITHUB_VIEWER_LOGIN: 'github:viewerLogin',
  GITHUB_REPO_PERMISSION: 'github:repoPermission',
  // PR review and CI on the Git page's detail pane (src/main/github/GhPrReviewService.ts).
  PR_REVIEW_CHECKS: 'prReview:checks',
  PR_REVIEW_FILES: 'prReview:files',
  PR_REVIEW_THREADS: 'prReview:threads',
  PR_REVIEW_COMMENT: 'prReview:comment',
  PR_REVIEW_REPLY: 'prReview:reply',
  PR_REVIEW_SUBMIT: 'prReview:submit',
  PR_REVIEW_MERGE: 'prReview:merge',
  PR_REVIEW_RUN_LOG: 'prReview:runLog',
  PR_REVIEW_RERUN: 'prReview:rerun',
  // Work links (src/shared/workLink.ts): renderer reads only; main is the sole writer.
  WORK_LINK_LIST: 'workLink:list',
  WORK_LINK_GET: 'workLink:get',
  WORK_LINK_CHANGED: 'workLink:changed',
  // To hand out (src/shared/handOut.ts): the list, an add, a removal, a pick
  // (main window only), and the push after any change.
  HAND_OUT_LIST: 'handOut:list',
  HAND_OUT_ADD: 'handOut:add',
  HAND_OUT_REMOVE: 'handOut:remove',
  HAND_OUT_PICK: 'handOut:pick',
  HAND_OUT_CHANGED: 'handOut:changed',
  // Company presets: the launch line (and brief file) of each seat.
  COMPANY_SEAT_LAUNCHES: 'company:seatLaunches',
  // "Add a seat on this PC…": one seat's worktree, brief file and launch line.
  COMPANY_HIRE_SEAT: 'company:hireSeat',
  // Whether a company folder's seats get their own worktrees, or why not (reads only).
  COMPANY_WORKTREE_CHECK: 'company:worktreeCheck',
  // Moa's track record (src/shared/trackRecord.ts): the weekly retro card and
  // its schedule. The counts themselves are main's and Moa's, not the renderer's.
  TRACK_RECORD_RETRO_GET: 'trackRecord:retro:get',
  TRACK_RECORD_RETRO_DISMISS: 'trackRecord:retro:dismiss',
  TRACK_RECORD_SCHEDULE_GET: 'trackRecord:schedule:get',
  TRACK_RECORD_SCHEDULE_SET: 'trackRecord:schedule:set',
  TRACK_RECORD_CLEAR: 'trackRecord:clear',
  // Agent factory bots (main/ipc/handlers/factory.handler.ts); pushes ride
  // BOT_EVENT (shared/bot.ts).
  FACTORY_BOT_LIST: 'factory:bot:list',
  FACTORY_BOT_STATUS: 'factory:bot:status',
  FACTORY_SETTINGS_GET: 'factory:settings:get',
  FACTORY_SETTINGS_SET: 'factory:settings:set',
  // Settings › Factory's "Add bot" (shared/botCreate.ts); main window only.
  FACTORY_BOT_CREATE: 'factory:bot:create',
  FACTORY_BOT_CREATE_TEAM: 'factory:bot:create-team',
  // A bot as a file (shared/botPackage.ts): the export preview and save,
  // and "Add from a file…" (pick = main's open dialog and the preview;
  // import = the owner's Add); main window only.
  FACTORY_BOT_EXPORT_PREVIEW: 'factory:bot:exportPreview',
  FACTORY_BOT_EXPORT: 'factory:bot:export',
  FACTORY_BOT_IMPORT_PICK: 'factory:bot:importPick',
  FACTORY_BOT_IMPORT: 'factory:bot:import',
  // A bot's look around (shared/botLookAround.ts): its view and settings,
  // Look now, Dismiss, Start (the ask, recorded as pending in main) and the
  // draft's clearing; main window only.
  FACTORY_LOOK_VIEW: 'factory:look:view',
  FACTORY_LOOK_SET: 'factory:look:set',
  FACTORY_LOOK_NOW: 'factory:look:now',
  FACTORY_LOOK_DISMISS: 'factory:look:dismiss',
  FACTORY_LOOK_START: 'factory:look:start',
  FACTORY_LOOK_CLEAR_DRAFT: 'factory:look:clearDraft',
  // The owner's inbox (shared/inbox.ts): what waits on the owner, with the
  // owner's read, archive and snooze marks; main window only.
  INBOX_LIST: 'inbox:list',
  INBOX_MARK: 'inbox:mark',
  // The Inbox's Catch up view (shared/inboxCatchUp.ts): finished turns since
  // the owner last looked, and the "seen up to" marker; main window only.
  CATCHUP_LIST: 'inbox:catchUp:list',
  CATCHUP_MARK_SEEN: 'inbox:catchUp:markSeen',
  // Bring over from OpenClaw or Hermes (shared/botImportApps.ts): list = the
  // bots found, pick = one read as a bot file (then FACTORY_BOT_IMPORT).
  FACTORY_BOT_IMPORT_APPS_LIST: 'factory:bot:importAppsList',
  FACTORY_BOT_IMPORT_APPS_PICK: 'factory:bot:importAppsPick',
  // A bot's picture (shared/botCreate.ts): pick = main's open dialog, set =
  // save or clear; main window only.
  FACTORY_BOT_PICK_AVATAR: 'factory:bot:pickAvatar',
  FACTORY_BOT_SET_AVATAR: 'factory:bot:setAvatar',
  // "Add bot"'s repository for a workspace (shared/botCreate.ts); main window only.
  FACTORY_BOT_SUGGEST_REPO: 'factory:bot:suggestRepo',
  FACTORY_BOT_CHECK_REPO: 'factory:bot:checkRepo',
  // Take a deleted bot's 1:1 out of the Bots page's Archive
  // (shared/botCreate.ts); main window only.
  FACTORY_BOT_CLEAR_REMOVED: 'factory:bot:clearRemoved',
  // Stop the running work of every bot / of one bot (main/factory/
  // factoryStop.ts): turns, gates, workers; main window only.
  FACTORY_STOP_ALL: 'factory:stop:all',
  FACTORY_STOP_BOT: 'factory:stop:bot',
  FACTORY_BOT_NEW_CONVERSATION: 'factory:bot:newConversation',
  // The owner's message again in a new conversation, from its card
  // (main/factory/freshRun.ts); main window only.
  FACTORY_BOT_RERUN: 'factory:bot:rerun',
  // Stop one bot task's worker (factoryStop.ts stopFactoryTask): its row
  // cancelled, its gate and worker stopped; main window only.
  FACTORY_STOP_TASK: 'factory:stop:task',
  // The owner resumes the stopped worker of an ended bot task
  // (main/factory/workerReclaim.ts); main window only.
  FACTORY_WORKER_RESUME: 'factory:worker:resume',
  // The owner applies a bot task's changes to the bot's repository folder,
  // unstaged (main/factory/taskApply.ts); main window only.
  FACTORY_TASK_APPLY: 'factory:task:apply',
  // Whether the default bot engine (Claude) can run here, checked without a
  // model turn, and the Claude sign-in (shared/factoryEngine.ts); main window only.
  FACTORY_ENGINE_READINESS: 'factory:engine:readiness',
  FACTORY_ENGINE_LOGIN: 'factory:engine:login',
  // Whether the Hermes bot engine can run here, checked without a model turn,
  // and its one-time model setup in a terminal tab (shared/hermesEngine.ts);
  // main window only.
  FACTORY_HERMES_READINESS: 'factory:hermes:readiness',
  FACTORY_HERMES_SETUP: 'factory:hermes:setup',
  // The owner picks a bot's engine (Claude (SDK) or Hermes); main window only.
  // The pipe's bot.create / bot.update keep the bot's ACP engine as it is.
  FACTORY_BOT_SET_ENGINE: 'factory:bot:setEngine',
  // The owner's own Hermes profiles ("My Hermes") and whether one could serve
  // a bot, read-only (shared/hermesEngine.ts MyHermesStatus); main window only.
  FACTORY_MY_HERMES: 'factory:myHermes',
  // The engines a bot's workers may run on that are installed here
  // (shared/botWorkerAgent.ts); main window only.
  FACTORY_WORKER_AGENTS: 'factory:worker:agents',
  // The space ended and running bot tasks' folders use, and Clean up now
  // (main/factory/taskFolderCleanup.ts); main window only.
  FACTORY_TASK_FOLDERS_USAGE: 'factory:taskFolders:usage',
  FACTORY_TASK_FOLDERS_CLEAN: 'factory:taskFolders:clean',
  // How bots sign in to Claude (main/factory/claudeApiKey.ts): the saved API
  // key's status (never the key), saving and removing it, and the connection
  // check; main window only.
  FACTORY_CLAUDE_AUTH_STATUS: 'factory:claudeAuth:status',
  FACTORY_CLAUDE_KEY_SET: 'factory:claudeAuth:setKey',
  FACTORY_CLAUDE_KEY_REMOVE: 'factory:claudeAuth:removeKey',
  FACTORY_CLAUDE_KEY_CHECK: 'factory:claudeAuth:check',
  TRACK_RECORD_CHANGED: 'trackRecord:changed',
  // The Fleet approvals tab's Plan card (shared/planApproval.ts): Claude's
  // ExitPlanMode dialogs, answered from the main window only.
  PLAN_APPROVALS_LIST: 'planApprovals:list',
  PLAN_APPROVALS_ANSWER: 'planApprovals:answer',
  PLAN_APPROVALS_CHANGED: 'planApprovals:changed',
  ANSWERED_APPROVALS_LIST: 'answeredApprovals:list',
  ANSWERED_APPROVALS_CHANGED: 'answeredApprovals:changed',
  // Git page ship button: the branch's status, commit / push / create PR
  GIT_SHIP_STATUS: 'gitShip:status',
  GIT_SHIP_COMMIT: 'gitShip:commit',
  GIT_SHIP_PUSH: 'gitShip:push',
  GIT_SHIP_CREATE_PR: 'gitShip:createPr',
  // Settings: install the pre-commit secret check automatically (default on)
  GIT_SECRET_HOOK_GET: 'gitShip:secretHookGet',
  GIT_SECRET_HOOK_SET: 'gitShip:secretHookSet',
  CREDENTIAL_ENV_GET: 'gitShip:credentialEnvGet',
  CREDENTIAL_ENV_SET: 'gitShip:credentialEnvSet',
  // Git page hand-off: an issue / PR to an agent pane, or to a new worktree
  GIT_HANDOFF_SEND: 'gitHandoff:send',
  GIT_HANDOFF_START_WORKTREE: 'gitHandoff:startWorktree',
  // One-step GitHub connect: gh auth login --web run by main, its device code shown in the page
  GH_LOGIN_START: 'ghLogin:start',
  GH_LOGIN_CANCEL: 'ghLogin:cancel',
  GH_LOGIN_EVENT: 'ghLogin:event',
  // "Star on GitHub" (sidebar foot row, Settings › About): gh's star check and
  // action, the poke for each new agent session counted toward the row, and
  // the drain that hands the renderer the count since its last call
  STAR_PROMPT_CHECK_STARRED: 'starPrompt:checkStarred',
  STAR_PROMPT_STAR: 'starPrompt:star',
  STAR_PROMPT_AGENT_SESSION: 'starPrompt:agentSession',
  STAR_PROMPT_DRAIN_SESSIONS: 'starPrompt:drainSessions',
  // Agent factory rooms (main/ipc/handlers/room.handler.ts), the operator's
  // side of room.* (shared/room.ts); card pushes ride ROOM_EVENT.
  ROOM_STATUS: 'room:status',
  ROOM_READ: 'room:read',
  ROOM_THREADS: 'room:threads',
  // The Bots list's search: which conversations' messages match a query.
  ROOM_SEARCH_CONVERSATIONS: 'room:search-conversations',
  // The message a link in a bot's answer names, with those around it.
  ROOM_MESSAGE: 'room:message',
  ROOM_POST: 'room:post',
  ROOM_RESOLVE: 'room:resolve',
  ROOM_DECISION: 'room:decision',
  ROOM_ACTORS: 'room:actors',
  // A photo on an owner card (the room's stored copy, as a data URL), and the
  // composer's file picker for photos.
  ROOM_ATTACHMENT: 'room:attachment',
  ROOM_FILE_READ: 'room:file-read',
  ROOM_FILE_SAVE: 'room:file-save',
  ROOM_PICK_ATTACHMENTS: 'room:pick-attachments',
  DIALOG_PICK_FOLDER: 'dialog:pick-folder',
  // File system
  FS_READ_DIR: 'fs:read-dir',
  FS_READ_FILE: 'fs:read-file',
  FS_WRITE_FILE: 'fs:write-file',
  FS_WATCH: 'fs:watch',
  FS_UNWATCH: 'fs:unwatch',
  FS_CHANGED: 'fs:changed',
  // File preview (#2150): open → token for wmux-preview://, close, settled change
  PREVIEW_OPEN: 'preview:open',
  PREVIEW_CLOSE: 'preview:close',
  PREVIEW_CHANGED: 'preview:changed',
  // HTML preview: allow a page's network; an http(s) link it tried to open
  PREVIEW_SET_NETWORK: 'preview:set-network',
  PREVIEW_LINK: 'preview:link',
  // Scrollback persistence
  SCROLLBACK_DUMP: 'scrollback:dump',
  SCROLLBACK_LOAD: 'scrollback:load',
  // Claude Code hook signal health (Phase 1.5). Push channel — main process
  // emits whenever SignalLatencyMeter stats change (throttled to 1Hz in
  // registerHooksRpc). Payload: LatencyStats snapshot. Renderer subscribes
  // via preload `signalHealth.onUpdate` and feeds uiSlice.setHookSignalHealth.
  SIGNAL_HEALTH_UPDATE: 'signal-health:update',
  // Anthropic 5h/7d usage meter (Phase 2). Push channel — UsagePoller in
  // main process emits whenever its state changes (initial fetch, hourly
  // tick, manual refresh, 401, network error). Payload: PollerState.
  // Renderer subscribes via preload `usage.onUpdate` and feeds
  // uiSlice.setAnthropicUsage.
  USAGE_UPDATE: 'usage:update',
  // Renderer → main: opt-in / opt-out toggle for the Anthropic usage
  // meter (Settings → Claude 연동 → Anthropic 사용량 표기 토글). Main
  // starts/stops the UsagePoller on receipt.
  USAGE_TOGGLE: 'usage:toggle',
  // Renderer → main: manual refresh (StatusBar mini widget / Settings
  // "지금 새로고침" button). Triggers an immediate poll regardless of
  // interval timing. Caller enforces a UI-side cooldown (5 min).
  USAGE_REFRESH: 'usage:refresh',
  // Usage reserve (main/usage/usageReserve.ts): renderer ↔ main read and
  // write of the setting, which main persists and enforces.
  USAGE_RESERVE_GET: 'usage:reserve:get',
  USAGE_RESERVE_SET: 'usage:reserve:set',
  // Pane usage-limit pause (shared/usageLimit). Main → renderer push of one
  // pane's limit (`{ ptyId, limit: PaneUsageLimit | null }`, null = cleared),
  // renderer → main list on boot, and renderer → main edits (auto-resume,
  // dismiss, resume now) relayed to the daemon, which owns the state.
  USAGE_LIMIT_CHANGED: 'usageLimit:changed',
  // Named resource leases (shared/leases): the daemon's table, mirrored for display.
  LEASE_CHANGED: 'lease:changed',
  LEASE_LIST: 'lease:list',
  USAGE_LIMIT_LIST: 'usageLimit:list',
  // Each pane's 5-hour window from its statusline (Record<ptyId, PaneUsageWindow>):
  // main → renderer push of the whole map, and the renderer's boot read.
  USAGE_LIMIT_WINDOWS: 'usageLimit:windows',
  USAGE_LIMIT_WINDOWS_LIST: 'usageLimit:windowsList',
  // A Codex pane waiting on its provider (shared/providerWait). Main → renderer
  // push of one pane's wait (`{ ptyId, wait: PaneProviderWait | null }`, null =
  // cleared) and the renderer's boot list. Shown only, never acted on.
  PROVIDER_WAIT_CHANGED: 'providerWait:changed',
  PROVIDER_WAIT_LIST: 'providerWait:list',
  // N4 — an agent's lost sign-in (shared/agentAuthLost): main's entries, and the status check behind [Sign in again].
  AGENT_AUTH_LOST_CHANGED: 'agentAuth:lostChanged',
  AGENT_AUTH_LOST_LIST: 'agentAuth:lostList',
  AGENT_AUTH_LOGIN_STATE: 'agentAuth:loginState',
  AGENT_AUTH_SET_CONTINUE: 'agentAuth:setContinue',
  USAGE_LIMIT_UPDATE: 'usageLimit:update',
  // Voice dictation (shared/dictation). Renderer → main: the model's state,
  // its one-time download (only from the owner's consent) and cancel, the
  // engine's assets once the model checks out, and the microphone's OS
  // access (macOS asks on first use). Main → renderer: the model's state as
  // it changes (download progress).
  DICTATION_STATUS: 'dictation:status',
  DICTATION_DOWNLOAD: 'dictation:download',
  DICTATION_CANCEL: 'dictation:cancel',
  DICTATION_ASSETS: 'dictation:assets',
  DICTATION_MIC_ACCESS: 'dictation:micAccess',
  DICTATION_STATE: 'dictation:state',
  // Workspace settle / snooze (shared/workspaceSettle). Main owns and decides
  // the state; renderer → main snapshot read on boot and the user's verbs,
  // main → renderer push of the snapshot plus the changes behind it (toasts).
  WORKSPACE_SETTLE_GET: 'workspaceSettle:get',
  WORKSPACE_SETTLE_COMMAND: 'workspaceSettle:command',
  WORKSPACE_SETTLE_CHANGED: 'workspaceSettle:changed',
  // EventBus publish — renderer→main one-way for pane lifecycle events
  EVENTS_PUBLISH: 'events:publish',
  // Total app memory (renderer → main, invoke). Returns the summed
  // workingSetSize (RSS) across the whole Electron process tree in bytes.
  // Replaces the renderer-only performance.memory.usedJSHeapSize, which only
  // measured the renderer V8 JS heap (~10MB) and grossly under-reported usage.
  APP_MEMORY: 'app:memory',
  // CPU use of wmux + all its child processes, percent of the whole machine
  // (renderer -> main, invoke). null until a baseline sample exists.
  APP_CPU: 'app:cpu',
  // Windows "start on login" toggle. GET queries the per-user Run registry key
  // (source of truth) and returns { enabled }. SET adds/removes it and returns
  // the post-op state. No-op returning { enabled: false } off-Windows.
  AUTOSTART_GET: 'autostart:get',
  AUTOSTART_SET: 'autostart:set',
  // Desktop computer use (Settings › Computer use). GET returns
  // { enabled, helper, stopKey }; SET writes the switch to
  // ~/.wmux/computer-use.json and returns the same shape. Turning it off also stops
  // anything in flight.
  COMPUTER_USE_GET: 'computer-use:get',
  COMPUTER_USE_SET: 'computer-use:set',
  // macOS permission buttons: { op: 'request' | 'reset' | 'reveal' }, returns GET's shape.
  COMPUTER_USE_PERMISSIONS: 'computer-use:permissions',
  // Each pane's computer-use marker colour (shared/computer/agentMarker.ts):
  // invoke returns AgentMarkerEntry[]; main also sends the full list on this
  // channel whenever a pane gets a colour.
  COMPUTER_AGENT_MARKERS: 'computer-use:agent-markers',
  // Global quick launch (Settings › Shortcuts, and the floating composer).
  // SETTINGS_GET/SET return QuickLaunchSettingsPayload; the rest are the
  // composer window's own calls, refused from any other sender. The strings
  // live in quickLaunchIpc.ts for the composer's sandboxed preload.
  QUICK_LAUNCH_SETTINGS_GET: QUICK_LAUNCH_IPC.SETTINGS_GET,
  QUICK_LAUNCH_SETTINGS_SET: QUICK_LAUNCH_IPC.SETTINGS_SET,
  QUICK_LAUNCH_CONTEXT: QUICK_LAUNCH_IPC.CONTEXT,
  QUICK_LAUNCH_SUBMIT: QUICK_LAUNCH_IPC.SUBMIT,
  QUICK_LAUNCH_DISMISS: QUICK_LAUNCH_IPC.DISMISS,
  QUICK_LAUNCH_FIT: QUICK_LAUNCH_IPC.FIT,
  QUICK_LAUNCH_SHOWN: QUICK_LAUNCH_IPC.SHOWN,
  // Window control
  WINDOW_HIDE: 'window:hide',
  // Windows taskbar attention recall. Renderer asks main to flash the
  // taskbar entry when an unfocused window receives a notification (T6 of
  // the Notification System Expansion). `on=true` starts the flash;
  // `on=false` clears it. Main also auto-clears on the BrowserWindow
  // `'focus'` event so a user clicking the window dismisses the flash
  // even if the renderer never sends `false`.
  WINDOW_FLASH_FRAME: 'window:flashFrame',
  // Bridge redesign — theme-following native window controls. The custom
  // titlebar renderer reads the active theme's --bg-mantle/--text-sub and
  // asks main to restyle the Windows titleBarOverlay (snap-layout-capable
  // native min/max/close) so the controls never clash with the theme.
  // Windows-only no-op elsewhere (see registerHandlers).
  WINDOW_SET_TITLEBAR_OVERLAY: 'window:setTitleBarOverlay',
  // Window glass: the renderer asks main to set the app's appearance
  // ('dark' | 'light') from the theme, so the material behind the window
  // (macOS vibrancy, Windows 11 acrylic) matches it. A no-op on Linux and on
  // Windows builds without glass (see registerHandlers).
  WINDOW_SET_APPEARANCE: 'window:setAppearance',
  // Windows window glass: the renderer sends the glass level (plus its solid
  // overlay colour pair) and main switches the acrylic material, the window
  // background and the titleBarOverlay colour together. A no-op off Windows
  // and on Windows builds without glass (see registerHandlers).
  WINDOW_SET_GLASS: 'window:setGlass',
  // Whole-interface zoom (#822): the renderer asks main to scale the
  // BrowserWindow with setZoomFactor and re-place the native chrome to match.
  // One-way send — the persisted factor lives in the renderer store.
  WINDOW_SET_UI_SCALE: 'window:setUiScale',
  // macOS: native fullscreen hides the traffic lights, so the renderer's
  // 72px titlebar reserve must collapse (and come back on exit) — the same
  // enter/leave-full-screen → class toggle pattern VS Code/Hyper use. Push
  // (main → renderer) on the window events + a pull (invoke) for the mount-
  // time initial state.
  WINDOW_FULLSCREEN_CHANGED: 'window:fullscreen-changed',
  WINDOW_IS_FULLSCREEN: 'window:isFullScreen',
  // Maximized state, same push + pull shape: a maximized Windows window has
  // square corners, so the sheet drops its margin and radius as in fullscreen.
  WINDOW_MAXIMIZED_CHANGED: 'window:maximized-changed',
  WINDOW_IS_MAXIMIZED: 'window:isMaximized',
  // #882 — "is anyone looking at this window": minimized / hidden to tray /
  // screen locked. Same push + pull shape as fullscreen above. Feeds the #766
  // viewer-visibility report, because `document.visibilityState` never reports
  // any of those on Windows (see main/window/windowDisplayed.ts).
  WINDOW_DISPLAYED_CHANGED: 'window:displayed-changed',
  WINDOW_IS_DISPLAYED: 'window:isDisplayed',
  // MCP integration status / management (Settings panel + CLI parity)
  MCP_CHECK: 'mcp:check',
  MCP_REREGISTER: 'mcp:reregister',
  MCP_UNREGISTER: 'mcp:unregister',
  MCP_REGISTER_TARGET: 'mcp:register-target',
  // The shared MCP broker's Settings choice (shared/brokerSetting.ts): main reads and writes it.
  MCP_BROKER_SETTING_GET: 'mcp:broker-setting:get',
  MCP_BROKER_SETTING_SET: 'mcp:broker-setting:set',
  // Settings -> Token usage: quota (manual refresh only) and the CLI "surface" inventory / toggles.
  TOKEN_QUOTA_READ: 'tokenUsage:quota:read',
  TOKEN_QUOTA_SENSOR_STATUS: 'tokenUsage:quota:sensor-status',
  TOKEN_QUOTA_SENSOR_INSTALL: 'tokenUsage:quota:sensor-install',
  TOKEN_SURFACE_INVENTORY: 'tokenUsage:surface:inventory',
  TOKEN_SURFACE_PREVIEW: 'tokenUsage:surface:preview',
  TOKEN_SURFACE_APPLY: 'tokenUsage:surface:apply',
  TOKEN_SURFACE_RECONCILE: 'tokenUsage:surface:reconcile',
  TOKEN_PROFILES_LIST: 'tokenUsage:profiles:list',
  TOKEN_PROFILES_SAVE: 'tokenUsage:profiles:save',
  TOKEN_PROFILES_DELETE: 'tokenUsage:profiles:delete',
  TOKEN_PROFILES_PREVIEW: 'tokenUsage:profiles:preview',
  TOKEN_PROFILES_APPLY: 'tokenUsage:profiles:apply',
  // LanLink PR-3 control plane (renderer → main → daemon control pipe).
  LANLINK_STATUS: 'lanlink:status',
  LANLINK_CONFIGURE: 'lanlink:configure',
  // main → renderer nudge: the daemon's LanLink listener state may have changed.
  LANLINK_STATUS_CHANGED: 'lanlink:status:changed',
  // LanLink PR-5 pairing/peer control plane (renderer → main → daemon control pipe).
  // These bridge the PR-4 daemon control-pipe RPCs (machine-local, never on the LAN
  // net.Server) to the Settings pairing UI. Outbound-only (pair/send); no PTY paste.
  LANLINK_PAIR_BEGIN: 'lanlink:pair:begin',
  LANLINK_PAIR_STATUS: 'lanlink:pair:status',
  LANLINK_PAIR_CANCEL: 'lanlink:pair:cancel',
  LANLINK_PAIR_JOIN: 'lanlink:pair:join',
  LANLINK_SEND: 'lanlink:send',
  LANLINK_PEERS_LIST: 'lanlink:peers:list',
  LANLINK_PEERS_REMOVE: 'lanlink:peers:remove',
  // Cross-host A2A control plane (Settings → LAN → renderer → main → daemon
  // control pipe `a2a.remote.*`).
  // Remote pairing's firewall and port problems (net.* in the daemon; the Fix runs in main).
  NET_FIREWALL_STATUS: 'netFirewall:status',
  NET_FIREWALL_FIX: 'netFirewall:fix',
  NET_FIREWALL_REMOVE: 'netFirewall:remove',
  NET_FIREWALL_OPEN: 'netFirewall:open',
  NET_LISTEN_PROBLEM: 'netFirewall:listenProblem',
  A2A_REMOTE_STATUS: 'a2aRemote:status',
  A2A_REMOTE_CONFIGURE: 'a2aRemote:configure',
  A2A_REMOTE_PAIR_BEGIN: 'a2aRemote:pair:begin',
  A2A_REMOTE_PAIR_CANCEL: 'a2aRemote:pair:cancel',
  A2A_REMOTE_PAIR_STATUS: 'a2aRemote:pair:status',
  A2A_REMOTE_JOIN: 'a2aRemote:join',
  A2A_REMOTE_HOSTS_LIST: 'a2aRemote:hosts:list',
  A2A_REMOTE_HOSTS_REMOVE: 'a2aRemote:hosts:remove',
  A2A_REMOTE_PEERS_LIST: 'a2aRemote:peers:list',
  A2A_REMOTE_PEERS_REVOKE: 'a2aRemote:peers:revoke',
  // Tailnet discovery: this PC discoverable for 5 minutes and the card's
  // decision; finding the tailnet's discoverable PCs and asking one.
  A2A_REMOTE_DISCOVER_OPEN: 'a2aRemote:discover:open',
  A2A_REMOTE_DISCOVER_CLOSE: 'a2aRemote:discover:close',
  A2A_REMOTE_DISCOVER_STATUS: 'a2aRemote:discover:status',
  A2A_REMOTE_DISCOVER_DECIDE: 'a2aRemote:discover:decide',
  A2A_REMOTE_DISCOVER_SCAN: 'a2aRemote:discover:scan',
  A2A_REMOTE_DISCOVER_CONNECT: 'a2aRemote:discover:connect',
  A2A_REMOTE_DISCOVER_OUTGOING_STATUS: 'a2aRemote:discover:outgoing:status',
  A2A_REMOTE_DISCOVER_OUTGOING_CANCEL: 'a2aRemote:discover:outgoing:cancel',
  A2A_REMOTE_DISCOVER_OUTGOING_CONFIRM: 'a2aRemote:discover:outgoing:confirm',
  // Exposure and pane links. SNAPSHOT is the renderer's whole pane tree (main
  // diffs it for gone panes and publishes the exposed part); LINK_EVENT is the
  // main → renderer push of daemon link nudges.
  A2A_REMOTE_SNAPSHOT: 'a2aRemote:snapshot',
  A2A_REMOTE_EXPOSURE_GET: 'a2aRemote:exposure:get',
  A2A_REMOTE_EXPOSURE_SET: 'a2aRemote:exposure:set',
  A2A_REMOTE_HOSTS_EXPOSED: 'a2aRemote:hosts:exposed',
  A2A_REMOTE_LINKS_LIST: 'a2aRemote:links:list',
  A2A_REMOTE_LINKS_PROPOSE: 'a2aRemote:links:propose',
  A2A_REMOTE_LINKS_ACCEPT: 'a2aRemote:links:accept',
  A2A_REMOTE_LINKS_REJECT: 'a2aRemote:links:reject',
  A2A_REMOTE_LINKS_REVOKE: 'a2aRemote:links:revoke',
  A2A_REMOTE_LINKS_REFRESH: 'a2aRemote:links:refresh',
  A2A_REMOTE_LINK_EVENT: 'a2aRemote:link-event',
  // Share offers received from another PC: list, accept with one of this PC's panes, decline.
  A2A_REMOTE_OFFERS_LIST: 'a2aRemote:offers:list',
  A2A_REMOTE_OFFERS_ACCEPT: 'a2aRemote:offers:accept',
  A2A_REMOTE_OFFERS_DECLINE: 'a2aRemote:offers:decline',
  // Sharing one of this PC's panes with a PC that joined this one, and taking it back.
  A2A_REMOTE_OFFERS_CREATE: 'a2aRemote:offers:create',
  A2A_REMOTE_OFFERS_WITHDRAW: 'a2aRemote:offers:withdraw',
  // Delivery: per-PC connection state, and remote work held for a person.
  A2A_REMOTE_HOSTS_STATUS: 'a2aRemote:hosts:status',
  A2A_REMOTE_HOST_STATUS_EVENT: 'a2aRemote:host-status-event',
  A2A_REMOTE_HELD_LIST: 'a2aRemote:held:list',
  A2A_REMOTE_HELD_RETRY: 'a2aRemote:held:retry',
  A2A_REMOTE_HELD_REJECT: 'a2aRemote:held:reject',
  // Starting new agents from another PC: this PC's policy, and what it received.
  A2A_REMOTE_SPAWN_POLICY_GET: 'a2aRemote:spawnPolicy:get',
  A2A_REMOTE_SPAWN_POLICY_SET: 'a2aRemote:spawnPolicy:set',
  A2A_REMOTE_SPAWN_REQUESTS_LIST: 'a2aRemote:spawnRequests:list',
  // Which paired PCs may allow or deny permission prompts in the tasks they sent here (the app's own set).
  A2A_REMOTE_APPROVALS_GET: 'a2aRemote:approvals:get',
  A2A_REMOTE_APPROVALS_SET: 'a2aRemote:approvals:set',
  // Asking another PC to start an agent: the ask, and what this PC sent.
  A2A_REMOTE_SPAWN_ASK: 'a2aRemote:spawn:ask',
  A2A_REMOTE_SPAWN_OUTGOING: 'a2aRemote:spawn:outgoing',
  // Scheduled runs (renderer → main → daemon `automation.*`). Invoke channels
  // resolve even with no daemon (empty lists / `{ ok:false }`). AUTOMATION_PUSH
  // carries daemon events and connect-time snapshots main → renderer;
  // AUTOMATION_OPEN_RUN is an OS toast click asking the renderer to open a
  // run's terminal; AUTOMATION_TOAST_LABELS hands main the localized status
  // words for those toasts (main has no locale of its own).
  AUTOMATION_LIST: 'automation:list',
  AUTOMATION_RUNS: 'automation:runs',
  AUTOMATION_SNAPSHOT: 'automation:snapshot',
  AUTOMATION_CREATE: 'automation:create',
  AUTOMATION_UPDATE: 'automation:update',
  AUTOMATION_REMOVE: 'automation:remove',
  AUTOMATION_SET_ENABLED: 'automation:setEnabled',
  AUTOMATION_GRANT: 'automation:grant',
  AUTOMATION_RUN_NOW: 'automation:runNow',
  AUTOMATION_CANCEL_RUN: 'automation:cancelRun',
  AUTOMATION_SETTINGS: 'automation:settings',
  AUTOMATION_SET_SETTINGS: 'automation:setSettings',
  AUTOMATION_PUSH: 'automation:push',
  AUTOMATION_OPEN_RUN: 'automation:openRun',
  AUTOMATION_TOAST_LABELS: 'automation:toastLabels',
  // wmux web — browser/PWA terminal server control (renderer → main → daemon
  // control pipe). The server lives inside the daemon; these forward the
  // daemon.web.{status,start,stop} string RPCs and degrade gracefully when the
  // daemon is unreachable.
  WEB_STATUS: 'web:status',
  WEB_START: 'web:start',
  WEB_STOP: 'web:stop',
  WEB_PAIR_REFRESH: 'web:pairRefresh',
  /** Name a device, THEN mint its code. The daemon refuses a blank name. */
  WEB_PAIR_START: 'web:pairStart',
  /** End the pairing in progress (either card), burning its code and name. */
  WEB_PAIR_CANCEL: 'web:pairCancel',
  /** The operator's paired-device roster. Carries no secret material. */
  WEB_DEVICE_LIST: 'web:deviceList',
  /** Revoke one device permanently and cut its live streams. */
  WEB_DEVICE_REVOKE: 'web:deviceRevoke',
  /** Grant or withdraw one device's permission to type. */
  WEB_DEVICE_SET_INPUT: 'web:deviceSetInput',
  /** The push relay of one's own (Settings › Remote & phone); SAVE carries its secret. */
  PUSH_RELAY_STATUS: 'pushRelay:status',
  PUSH_RELAY_SAVE: 'pushRelay:save',
  PUSH_RELAY_SET_ON: 'pushRelay:setOn',
  PUSH_RELAY_REMOVE: 'pushRelay:remove',
  PUSH_RELAY_TEST: 'pushRelay:test',
  /** Change the phone grants (transcript / upload) of the running server in place. */
  WEB_SET_GRANTS: 'web:setGrants',
  /** Read-only readiness check for the phone wizard: tailscale + server status, changes nothing. */
  WEB_DIAGNOSE: 'web:diagnose',
  /** The Remote page's Tailscale checklist: one read-only `tailscale status --json`. */
  WEB_TAILSCALE_CHECK: 'web:tailscaleCheck',
  /** Open Tailscale's download page or bring the Tailscale app forward; nothing more. */
  WEB_TAILSCALE_OPEN: 'web:tailscaleOpen',
  // First-run wizard (Plan 1.15) — magical-moment onboarding flow
  FIRST_RUN_CHECK: 'first-run:check',
  FIRST_RUN_COMPLETE: 'first-run:complete',
  FIRST_RUN_DISMISS: 'first-run:dismiss',
  FIRST_RUN_REOPEN: 'first-run:reopen',
  FIRST_RUN_REGISTER_MCP: 'first-run:register-mcp',
  FIRST_RUN_START_SAMPLE_TASK: 'first-run:start-sample-task',
  /** Agent-ready step: installed / version / signed in, per agent (spawns probes). */
  FIRST_RUN_AGENT_STATUS: 'first-run:agent-status',
  /** Agent-ready step: the bundled install line and the sign-in line for one agent. */
  FIRST_RUN_AGENT_PLAN: 'first-run:agent-plan',
  /** Agent-ready step: remember (or forget) a typed path for an agent wmux did not find. */
  FIRST_RUN_AGENT_SET_PATH: 'first-run:agent-set-path',
  /** First task step: whether a folder can be a bot's repository (git, hosted origin). */
  FIRST_RUN_CHECK_FOLDER: 'first-run:check-folder',
  /** First task step: the first-run bot, made once for the picked folder. */
  FIRST_RUN_FIRST_BOT: 'first-run:first-bot',
  // First-run wizard event channels (renderer-side `on()` listeners)
  FIRST_RUN_SAMPLE_TASK_READY: 'first-run:sample-task-ready',
  FIRST_RUN_SAMPLE_TASK_TIMEOUT: 'first-run:sample-task-timeout',
  // Plugin host (B-1). PLUGINS_LIST returns loaded UI plugin summaries +
  // load failures; PLUGINS_RPC forwards a validated bridge request from a
  // plugin iframe through the shared RpcRouter (clientName pinned main-side).
  PLUGINS_LIST: 'plugins:list',
  PLUGINS_RPC: 'plugins:rpc',
  // Renderer-initiated approval prompt for an unconfirmed plugin. Without
  // this, UI plugins dead-lock: the host only mounts trusted iframes, an
  // unmounted iframe makes no RPCs, and the Phase 2.2 approval prompt only
  // fires on a rejected RPC. Resolves with { approved } after the user
  // answers the standard PermissionApprovalDialog.
  PLUGINS_REQUEST_APPROVAL: 'plugins:request-approval',
  // Main → renderer push for `ui.decoratePane` — payload PluginPaneDecoration.
  PLUGIN_PANE_DECORATION: 'plugins:pane-decoration',
  // Project config (X5 wmux.json). GET resolves a workspace cwd to the nearest
  // wmux.json (repo-boundary walk) + its trust state; SET_TRUST persists a
  // user decision bound to the content hash the approval UI displayed.
  PROJECT_CONFIG_GET: 'project-config:get',
  PROJECT_CONFIG_SET_TRUST: 'project-config:set-trust',
  // The whole file and its hash, for the company review's view of it.
  PROJECT_CONFIG_TEXT: 'project-config:text',
  WORKSPACE_PREP_NOTICE: 'workspace-prep:notice',
  PROJECT_PREP_GET: 'project-config:prep-get',
  PROJECT_PREP_SAVE: 'project-config:prep-save',
  // The folder's company in its wmux.json (insight 170): what the New
  // company dialog reads, and its save (which trusts the written bytes).
  PROJECT_COMPANY_GET: 'project-config:company-get',
  PROJECT_COMPANY_SAVE: 'project-config:company-save',
  WORKSPACE_PREP_EVENT: 'workspace-prep:event',
  WORKSPACE_PREP_LIST: 'workspace-prep:list',
  WORKSPACE_PREP_DECIDE: 'workspace-prep:decide',
  // Remote workspace attach (see src/shared/remoteHosts.ts)
  REMOTE_HOSTS_LIST: 'remote:hosts:list',
  REMOTE_HOSTS_ADD: 'remote:hosts:add',
  // Pair-with-code registration over the unauthenticated GET /api/pair route
  // (see WebTerminalServer.handlePair) — exchanges an 8-char code read from
  // the remote's titlebar Web popover for a device-scoped token, in place of
  // pasting the full wmux-web URL with the token embedded.
  REMOTE_HOSTS_PAIR: 'remote:hosts:pair',
  REMOTE_HOSTS_REMOVE: 'remote:hosts:remove',
  // Per-host status for the Remote hub: `/api/config` probed with a short
  // timeout, cached 60 s, combined with this app's live streams.
  REMOTE_HOSTS_STATUS: 'remote:hosts:status',
  REMOTE_WORKSPACES_LIST: 'remote:workspaces:list',
  // Bootstrap the FIRST pane of a NEW workspace on a remote host (#1001):
  // the desktop mints the workspace id and hands it to `POST /api/sessions`
  // as an operator-authenticated caller (WebTerminalServer.rejectWorkspaceId's
  // one exception). See RemoteHostClient.createWorkspace.
  REMOTE_WORKSPACE_CREATE: 'remote:workspace:create',
  // Destroy a session the desktop minted on a remote host (#1129) —
  // `DELETE /api/sessions/:id`. The teardown half of REMOTE_WORKSPACE_CREATE:
  // closing a remote-terminal tab detaches the stream, and without this the
  // shell (and the one-shot workspace row the daemon derives from it) would
  // outlive the tab forever. See RemoteHostClient.closeSession.
  REMOTE_SESSION_CLOSE: 'remote:session:close',
  // Persisted attach descriptors (see RemoteAttachmentsStore). The renderer's
  // remote-workspace slice is memory-only, so these are what survive a reload
  // and an app restart; panes are never stored, only re-fetched.
  REMOTE_ATTACHMENTS_LIST: 'remote:attachments:list',
  REMOTE_ATTACHMENTS_ADD: 'remote:attachments:add',
  REMOTE_ATTACHMENTS_REMOVE: 'remote:attachments:remove',
  REMOTE_PANE_ATTACH: 'remote:pane:attach',
  REMOTE_PANE_DETACH: 'remote:pane:detach',
  REMOTE_PANE_WRITE: 'remote:pane:write',
  // Preload registers an OS drop's paths at drop time; a send names the drop by its token.
  REMOTE_DROP_REGISTER: 'remote:drop:register',
  // Upload dropped files or the clipboard image to the host; answers the paths to type (invoke).
  REMOTE_PANE_SEND_FILES: 'remote:pane:send-files',
  // An awaited write of those paths, refused once the pane is detached (invoke).
  REMOTE_PANE_WRITE_CHECKED: 'remote:pane:write-checked',
  // renderer → main invoke (#1322): ask the remote daemon to resize the PTY
  // behind `attachId` via `RemoteHostClient.resizeSession` — the same
  // `POST /api/sessions/:id/resize` route the phone uses (#766). A GRANT
  // arrives back through REMOTE_PANE_RESIZE below (the daemon's own SSE
  // broadcast of the applied geometry), not as this invoke's return value;
  // the return value only says whether the ROUTE accepted the request.
  REMOTE_PANE_RESIZE_REQUEST: 'remote:pane:resize-request',
  REMOTE_PANE_DATA: 'remote:pane:data',      // main → renderer push
  REMOTE_PANE_META: 'remote:pane:meta',      // main → renderer push (cols/rows/snapshot)
  // main → renderer push (cols/rows only). A resize on the machine that owns
  // the pane: the mirror re-grids and KEEPS what it has, where META means
  // "reset and repaint".
  REMOTE_PANE_RESIZE: 'remote:pane:resize',
  REMOTE_PANE_EXIT: 'remote:pane:exit',      // main → renderer push
  REMOTE_PANE_ERROR: 'remote:pane:error',    // main → renderer push (reconnect gave up)
  // #1391 — the CADENCE of the per-host `/api/workspaces` liveness poll, moved
  // out of the renderer. A renderer `setInterval` is throttled by Chromium once
  // the window is hidden or occluded (measured: 10s → 17s → 60s), so a user
  // watching a remote agent from a background window saw minute-old status.
  // Main's timers are never throttled. Subscribe/unsubscribe are refcounted per
  // WebContents so a window with nothing attached costs no periodic anything,
  // and TICK carries no payload: it means only "poll now", leaving every bit of
  // polling policy (host set, backoff, dedup) in the renderer where #1385 put it.
  REMOTE_POLL_SUBSCRIBE: 'remote:poll:subscribe',
  REMOTE_POLL_UNSUBSCRIBE: 'remote:poll:unsubscribe',
  REMOTE_POLL_TICK: 'remote:poll:tick',      // main → renderer push
} as const;

// Daemon process exit codes. A spawned daemon that finds the canonical control
// pipe already owned by a LIVE daemon exits with this distinct code (rather than
// a generic failure) so the launcher reconnects to the existing daemon instead
// of looping into another spawn — the duplicate-daemon / split-brain fix
// (Defect 3 / Step ③). 75 mirrors sysexits.h EX_TEMPFAIL: "try again", and is
// well clear of Node's own 1/2/9-ish fatal codes.
export const DAEMON_EXIT_ALREADY_RUNNING = 75;

// 인스턴스 격리용 경로 suffix. main 프로세스가 dev 빌드(!app.isPackaged)에서
// WMUX_DATA_SUFFIX='-dev'를 설정하고, daemon은 spawn 시 env로 이를 상속한다.
// 이 헬퍼를 모든 소켓/토큰/디렉토리 경로에 적용해, dev 빌드와 packaged 빌드(또는
// 다른 체크아웃의 빌드)가 같은 SingletonLock·소켓·~/.wmux를 두고 충돌하지 않게
// 한다. 미설정(packaged 기본) 시 빈 문자열이라 기존 경로와 100% 동일.
export function dataSuffix(): string {
  return process.env.WMUX_DATA_SUFFIX || '';
}

// Named Pipe / Unix socket path for wmux API
// Fixed name so MCP clients (e.g. Claude Code) can reconnect across wmux restarts
export function getPipeName(): string {
  if (process.platform === 'win32') {
    // Use os.userInfo() instead of process.env.USERNAME — env vars may not
    // be inherited by MCP subprocesses spawned by Claude Code
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
    const username = require('os').userInfo().username || 'default';
    return `\\\\.\\pipe\\wmux${dataSuffix()}-${username}`;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
  const home = require('os').homedir() || '/tmp';
  return `${home}/.wmux${dataSuffix()}.sock`;
}

// Shared MCP broker pipe (plans/mcp-broker-design-2026-07-16.md Option A).
// A SECOND named pipe, separate from the main RPC pipe above: the broker
// speaks line-framed MCP JSON-RPC to shims, not the wmux RPC envelope, and
// keeping the protocols on separate pipes means neither server needs to
// sniff frames. Same per-user + instance-suffix keying as getPipeName so a
// dev-suffixed app's shims can never join the production broker.
export function getMcpBrokerPipeName(): string {
  if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
    const username = require('os').userInfo().username || 'default';
    return `\\\\.\\pipe\\wmux-mcpb${dataSuffix()}-${username}`;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
  const home = require('os').homedir() || '/tmp';
  return `${home}/.wmux-mcpb${dataSuffix()}.sock`;
}

// Environment variable names injected into PTY sessions
export const ENV_KEYS = {
  WORKSPACE_ID: 'WMUX_WORKSPACE_ID',
  SURFACE_ID: 'WMUX_SURFACE_ID',
  // Human-readable name of the pane's workspace, stamped next to WORKSPACE_ID.
  // DISPLAY ONLY — never a routing/authorization key (workspace names are
  // user-editable and not unique; WORKSPACE_ID stays the identity). It exists
  // because consumers OUTSIDE the renderer (wmux web, which is served by the
  // daemon and has no access to the workspace tree) can otherwise only label a
  // pane by its cwd. Deliberately OPTIONAL and snapshot-shaped: it is the name
  // as of spawn time, so it is absent for panes created before this key existed
  // and stale for a workspace renamed afterwards. Consumers must fall back to
  // the id / cwd rather than trusting it as current.
  WORKSPACE_NAME: 'WMUX_WORKSPACE_NAME',
  // X6 ③: the daemon session id of the pane, injected by the daemon at spawn
  // (DaemonSessionManager.createSession). Unlike SURFACE_ID — which the renderer
  // never supplies at pty.create time because a surface is minted AFTER the pty
  // exists — the daemon always knows its own session id, so this is the one
  // per-pane identifier that reliably reaches the child shell (and the Claude
  // hook bridge). Lets a hook attribute its capture to the EXACT pane instead of
  // collapsing to the workspace's active surface (split-pane / shared-cwd fix).
  PTY_ID: 'WMUX_PTY_ID',
  // Instance-isolation suffix (dev / dogfood vs prod). Re-keys the control pipe
  // + data dir — see dataSuffix() / getPipeName(). Unlike the identity vars it is
  // NOT an ownership claim; it only selects WHICH instance a child joins, so it
  // is deliberately PROPAGATED to child PTYs (forced from the spawning process's
  // OWN env, never a child/profile value) so an agent/MCP/CLI inside a pane
  // re-keys onto THIS instance's pipe instead of silently leaking onto production.
  DATA_SUFFIX: 'WMUX_DATA_SUFFIX',
  SOCKET_PATH: 'WMUX_SOCKET_PATH',
  AUTH_TOKEN: 'WMUX_AUTH_TOKEN',
  SHELL_HOOK: 'WMUX_SHELL_HOOK',
  SHELL_HOOK_ACTIVE: 'WMUX_SHELL_HOOK_ACTIVE',
  // 1d (roster identity): default channel member id for CLI/agent tooling
  // inside the pane. Stamped at spawn with the pane's ptyId — the only
  // spawn-time-stable unique pane coordinate (the pretty auto-name
  // 'w26-1(claude)' cannot exist yet: agent detection runs after spawn).
  // `wmux channel join` defaults to this instead of the colliding literal
  // 'agent', so two CLI agents in different panes never share a member id;
  // display prettiness comes from the daemon-derived roster memberName (1b),
  // and ghost-vs-roster drift is absorbed by the 1c single-row mapping.
  MEMBER_ID: 'WMUX_MEMBER_ID',
  // Marks a daemon session as an ORCHESTRATOR BRAIN pty (the `claude-pty`
  // brain vendor runs the interactive Claude Code TUI in one). A brain is not
  // a worker pane: it is embedded in the deck, never in a surface, and must be
  // filtered out of pane/session listings so it can neither be adopted by the
  // renderer's reconcile nor show up as an agent the orchestrator can drive.
  BRAIN_PTY: 'WMUX_BRAIN_PTY',
  // B′ daemon auto-replace: the app version that spawned this daemon, injected
  // UNCONDITIONALLY (overwriting any inherited value) by launcher.spawnDaemon()
  // and echoed back in daemon.ping as `spawnedByVersion`. Unconditional
  // assignment matters: in wmux-in-wmux dogfood the dev app itself runs inside
  // a daemon-spawned PTY, so a conditional (??=) injection would inherit the
  // OLD daemon's version and poison the staleness gate.
  SPAWNED_BY_VERSION: 'WMUX_SPAWNED_BY_VERSION',
  // Set to '1' only by the desktop app's own launcher deps (main/daemon/
  // launcher.ts), scrubbed by the shared launcher core for every other caller,
  // and read then removed by the daemon at load: a daemon the app spawned
  // refuses the daemon-only pairing calls from its first request.
  APP_SPAWNED_DAEMON: 'WMUX_APP_SPAWNED_DAEMON',
} as const;

/** Id prefix every orchestrator brain pty is minted with (ClaudePtyBrainAdapter).
 *  The ENV_KEYS.BRAIN_PTY marker is the authoritative one, but it only travels
 *  with the daemon SESSION record — per-pty renderer events (metadata updates,
 *  agent status, activity) carry a bare ptyId and nothing else, so the id itself
 *  has to carry the mark too. Both are set at the same place and read through
 *  `isBrainPty` / `isBrainPtyId`. */
export const BRAIN_PTY_ID_PREFIX = 'brain-';

/** True for a ptyId minted as an orchestrator brain pty. The renderer-side half
 *  of the brain exclusion: a brain is not a fleet agent and must never enter a
 *  roster, an agent-status map or the principal registry. */
export function isBrainPtyId(ptyId: string | null | undefined): boolean {
  return typeof ptyId === 'string' && ptyId.startsWith(BRAIN_PTY_ID_PREFIX);
}

/** True for a daemon session that is an orchestrator brain pty. Checks BOTH
 *  marks so a daemon build that omits `env` from its session listing (which
 *  would make the env test silently fail OPEN and let a brain be adopted as a
 *  pane) is still caught by the id. */
export function isBrainPty(session: { id?: string; env?: Record<string, string> | undefined }): boolean {
  return session.env?.[ENV_KEYS.BRAIN_PTY] === '1' || isBrainPtyId(session.id);
}

// Auth token file path — written by wmux main process, read by MCP server
export function getAuthTokenPath(): string {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return `${home}/.wmux${dataSuffix()}-auth-token`;
}

// PID-to-workspace mapping directory — written by PTYManager, read by MCP server
// to resolve workspace identity when env vars don't propagate through Claude Code
export function getPidMapDir(): string {
  return `${getWmuxHomeDir()}/pid-map`;
}

// TCP port file path — written by PipeServer, read by MCP clients as fallback
// when Windows named pipe EPERM blocks direct pipe connections
export function getTcpPortPath(): string {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return `${home}/.wmux${dataSuffix()}-tcp-port`;
}

/**
 * Fail-closed safety guard: refuses to touch the live wmux data directory from a test.
 * Active under vitest when dataSuffix() is empty and either
 *   - the isolate setup (src/test-utils/isolateDataDir.ts) did not run, i.e. a runner
 *     bypassed vitest.config.ts (a config in a parent folder, `--config` elsewhere), or
 *   - the given home matches the real user home (case-insensitive, \// normalized).
 */
export function assertNotLiveWmuxDataDir(home: string): void {
  if (process.env.VITEST && dataSuffix() === '' && process.env.WMUX_TEST_ISOLATED !== '1') {
    throw new Error('Refusing to touch the live wmux data dir from a test (isolate setup did not run)');
  }
  if (
    process.env.VITEST &&
    process.env.WMUX_TEST_REAL_HOME &&
    dataSuffix() === ''
  ) {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (home && norm(home) === norm(process.env.WMUX_TEST_REAL_HOME)) {
      throw new Error('Refusing to touch the live wmux data dir from a test');
    }
  }
}

/**
 * The same refusal for a store handed its directory or file whole (the task
 * ledger, the factory's files): under vitest, a path inside the real user's
 * `~/.wmux` is refused. Before the isolate setup existed, fan-out tests wrote
 * their fixture tasks into the owner's real task ledger, where they stayed
 * open for good.
 */
export function assertNotLiveWmuxPath(p: string): void {
  const realHome = process.env.WMUX_TEST_REAL_HOME;
  if (!process.env.VITEST || !realHome || !p) return;
  const norm = (x: string) => x.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const live = `${norm(realHome)}/.wmux`;
  const target = norm(p);
  if (target === live || target.startsWith(`${live}/`)) {
    throw new Error('Refusing to touch the live wmux data dir from a test');
  }
}

/**
 * `<getWmuxHomeDir()>/mcp-broker-off`: present while the shared MCP broker is
 * off (its crash-loop breaker tripped). The native launcher checks it before
 * dialling and goes straight to its own server (core/wmux-native mcp_shim.rs
 * builds the same path).
 */
export function getMcpBrokerOffMarkerPath(): string {
  return `${getWmuxHomeDir()}/mcp-broker-off`;
}

// wmux user home directory — root for plugin-trust.json, pid-map/, and other
// substrate state that needs to survive across wmux restarts. Single source
// of truth so callers don't reimplement the USERPROFILE/HOME dance.
export function getWmuxHomeDir(): string {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  assertNotLiveWmuxDataDir(home);
  return `${home}/.wmux${dataSuffix()}`;
}

// ─── P7: 데몬 제어/세션 소켓 경로 (macOS/Linux는 ~/.wmux{suffix}/ 하위) ──────
//
// 과거에는 홈 디렉터리에 직접 `~/.wmux-daemon{suffix}.sock` /
// `~/.wmux-session-<id>.sock`을 만들어 홈을 오염시켰다. 디렉터리가 이미
// suffix를 담으므로 파일명에서 suffix를 빼 sun_path 104바이트 한계에 여유를
// 둔다(`~/.wmux/daemon.sock`, `~/.wmux/session-<uuid>.sock`). Windows named
// pipe 이름은 기존 그대로 유지(경로 아님).
//
// FOUR-SIDED LOCKSTEP — 데몬 바인더(daemon/config.ts getDefaultPipeName,
// daemon/SessionPipe.getPipeName)와 클라이언트(main/DaemonClient, cli/client)가
// 전부 이 헬퍼를 쓴다. 서로 다른 경로를 계산하면 구데몬처럼 연결이 끊긴다.
// 업그레이드 중 살아 있는 구버전 데몬과의 호환은 ① 제어 파이프: 데몬이 부팅 시
// 실제 바인드 경로를 `~/.wmux/daemon-pipe` 힌트 파일에 쓰고 클라이언트가 이를
// 우선하므로 유지 ② 세션 파이프: 힌트가 없으므로 클라이언트 쪽 legacy 경로
// 재시도 폴백(main/DaemonClient.connectSessionPipe)으로 유지.

/** 데몬 제어 소켓/파이프 기본 경로. */
export function getDaemonSocketPath(): string {
  if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
    const username = require('os').userInfo().username || 'default';
    return `\\\\.\\pipe\\wmux-daemon${dataSuffix()}-${username}`;
  }
  return `${getWmuxHomeDir()}/daemon.sock`;
}

/** P7 이전(구버전)의 데몬 제어 소켓 경로 — 폴백/마이그레이션 판정용.
 * 구버전 코드와 동일하게 os.homedir() 기반으로 계산해야 문자열이 일치한다. */
export function getLegacyDaemonSocketPath(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
  const home = require('os').homedir() || '';
  return `${home}/.wmux-daemon${dataSuffix()}.sock`;
}

/** 세션 데이터 소켓/파이프 경로. */
export function getSessionSocketPath(sessionId: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\wmux-session-${sessionId}`;
  }
  return `${getWmuxHomeDir()}/session-${sessionId}.sock`;
}

/** P7 이전(구버전)의 세션 소켓 경로 — 구데몬 연결 폴백용(os.homedir() 기반). */
export function getLegacySessionSocketPath(sessionId: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- this module is shared with the renderer; load os only where it runs
  const home = require('os').homedir() || '';
  return `${home}/.wmux-session-${sessionId}.sock`;
}

// Daemon control-pipe auth token. Unlike the main-pipe token (getAuthTokenPath,
// a `~/.wmux${suffix}-auth-token` FILE), the daemon token has ALWAYS lived
// INSIDE the ~/.wmux directory next to config.json — so we make the *directory*
// suffix-aware (getWmuxHomeDir) rather than the filename. This mirrors the
// already-suffix-aware daemon control pipe (`wmux-daemon${suffix}-user`): a dev
// / dogfood instance ('-dev') gets its own `~/.wmux-dev/daemon-auth-token`
// instead of colliding with production's token on the shared `~/.wmux/` file
// (concurrent dev+packaged daemons run on different pipes but historically wrote
// the SAME token file — a cold-start race or rotateToken could then brick one
// instance's auth). Crucially, with the default empty suffix the path resolves
// to exactly `~/.wmux/daemon-auth-token` — byte-identical to older versions, so
// existing installs are never stranded.
//
// THREE-SIDED LOCKSTEP — this is the single source of truth. The daemon WRITES
// here (DaemonPipeServer.getTokenPath → loadOrCreateToken/rotateToken); the
// launcher (main/DaemonClient.readDaemonAuthToken) and the CLI
// (cli/client.resolveDaemonAuthToken) READ it. All three MUST call this helper
// — if they compute different paths, nothing authenticates and wmux is bricked.
//
// Home source (GLM review): getWmuxHomeDir() uses USERPROFILE||HOME, like every
// other wmux path helper (getAuthTokenPath / getTcpPortPath). Before this change
// the daemon token used os.homedir() — the ONE outlier. Aligning it with
// USERPROFILE||HOME is precisely what keeps the WRITER in lockstep with the
// launcher+CLI READERS (which resolve through this helper). The daemon's OTHER
// ~/.wmux files (config.json, daemon-pipe) still resolve via src/daemon/config.ts
// getWmuxDir → os.homedir(); on every real platform os.homedir() === USERPROFILE
// (Windows) / HOME (*nix) so token and config co-locate, but unifying getWmuxDir
// onto getWmuxHomeDir so the whole daemon shares ONE home source is a separate
// follow-up (it also touches config/pipe paths, out of scope for the auth fix).
export function getDaemonAuthTokenPath(): string {
  return `${getWmuxHomeDir()}/daemon-auth-token`;
}

// Legacy (pre-suffix) daemon token location: the ALWAYS-unsuffixed
// `~/.wmux/daemon-auth-token`, exactly as older wmux versions wrote it. READERS
// (launcher, CLI) fall back to this when the suffix-aware path is absent, so a
// suffixed instance upgrading OVER a still-running older daemon (which wrote
// here) can still authenticate during the transition. It is a read-only
// migration shim: the daemon WRITER never consults it (that would re-establish
// the cross-instance collision for the suffixed case). With the default empty
// suffix getDaemonAuthTokenPath() resolves to this exact string, so the fallback
// is a no-op for production. (Same USERPROFILE/HOME base as getWmuxHomeDir,
// which equals os.homedir() — where older versions wrote — on Windows.)
export function getLegacyDaemonAuthTokenPath(): string {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return `${home}/.wmux/daemon-auth-token`;
}

// Plugin trust database — see `docs/api/mcp-plugin-spec.md`. Written by main
// process via `PluginTrustStore` (atomicWriteJSON). NOT a secret — it stores
// declared identities and user-issued trust grants, not credentials.
export function getPluginTrustPath(): string {
  return `${getWmuxHomeDir()}/plugin-trust.json`;
}
