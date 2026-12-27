import { useCallback, useContext, useEffect, useLayoutEffect, useState, useMemo, useRef } from 'react';
import { notePaneFenceError, notePaneFenceResult, toastPaneFenceRefusal } from '../../utils/paneFence';
import { Panel, Group, Separator, type Layout } from 'react-resizable-panels';
import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import { maybeDelegateExternalBrowser } from '../../utils/browserPaneActions';
import { PRIVATE_BROWSER_PARTITION } from '../../../shared/privateBrowser';
import { createTerminalSurface } from '../../utils/createTerminalSurface';
import { destroyRemoteSessions, destroySurfaceRemoteSession } from '../../utils/remoteSessionTeardown';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { MAX_PANES_PER_WORKSPACE } from '../../stores/slices/paneSlice';
import { useIpc } from '../../hooks/useIpc';
import { ptyLifecycle, useClearRefusalWhenFilled } from '../../hooks/ptyLifecycle';
import { driveFocusToTerminal } from '../../hooks/useActivePaneFocus';
import { onTerminalRegistered, terminalRegistry } from '../../hooks/useTerminal';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import TerminalComponent from '../Terminal/Terminal';
import { ChatV2Overlay, useChatSurfaceView } from '../ChatV2/ChatSurface';
import { ChatViewFirstAskCard } from '../Chat/ChatViewFirstAskCard';
import { forgetChatV2PaneIfClosed, usePaneChatV2Binding } from '../ChatV2/useChatV2';
import BrowserPanel from '../Browser/BrowserPanel';
import EditorPanel from '../Editor/EditorPanel';
import PreviewPanel from '../Preview/PreviewPanel';
import CompanyBoardPanel from '../Company/CompanyBoardPanel';
import DiffPanel from '../Diff/DiffPanel';
import RemotePaneSurface from '../Remote/RemotePaneSurface';
import AddRemotePaneModal from '../Remote/AddRemotePaneModal';
import SurfacePlaceholder from './SurfacePlaceholder';
import SurfaceTabs, {
  paneClusterWidth,
  paneActionsMode,
  paneHeaderExtraChromeWidth,
  PANE_ACTIONS_MIN_PANE_WIDTH,
  RESUME_CHIP_FULL_WIDTH,
  USAGE_LIMIT_CHIP_FULL_WIDTH,
  showsEnforcedModelBadge,
  type PaneActionsMode,
} from './SurfaceTabs';
import { PANE_CORNER_GUTTER, paneHeaderTailGap } from './paneChrome';
import { readRemoteSpawnedBy } from '../../utils/remoteSpawnedBy';
import { isTerminalKindSurfaceType, isTerminalSurfaceType, isWorkSurfaceType, pickSplitShownSurfaces, splitShownTerminal } from './surfaceKinds';
import { isPlainTerminalPane } from './paneCorners';
import { AUTO_RESUME_AGENTS } from '../../stores/selectors/surfaceShown';
import { resumeOnStartFor } from '../../stores/selectors/resumeOnStart';
import WorkTabs from './WorkTabs';
import { CustomAgentResumePill } from './CustomAgentResumePill';
import { usePaneEdgeDrop, type PaneBodyDropProps } from './paneEdgeDrop';
import { TabDragShields } from './TabDragShields';
import { TerminalsParkedContext } from './terminalsParked';
import { useElementWidth } from '../../hooks/useElementWidth';
import { ErrorBoundary } from '../ErrorBoundary';
import { type ResumeBinding, agentSupportsPermissionFlag, defaultResumeSkipPermissions, normalizeResumeCwd, permissionFlagFor, resumeGrammarFor, resumePermissionFlag } from '../../../shared/agentResume';
import { applyRoleBinding, type RoleBinding } from '../../../shared/orchestratorRole';
import { CHATV2_PROVIDER_SESSION_ID } from '../../../shared/chatv2/ipc';
import { ResumeInfoChipGate, lostFolderResumeCommand, lostFolderShell } from './ResumeInfoChip';
import { tokenAttrs } from '../../themes';
import PaneDecorations from '../../plugins/PaneDecorations';
import { isRemoteMirrorVisible } from '../../stores/slices/remoteWorkspacesSlice';
import { selectHostPickName } from '../../stores/shadowWorkspace';
import { isShadowWorkspaceId } from '../../../shared/pcRail';
import { toastFolderTrustLaunchRefusal } from '../../utils/folderTrustLaunchToast';
import { FOLDER_TRUST_UNREADABLE_REFUSAL } from '../../../shared/folderTrustWording';
import { nearLimitWindow } from '../../../shared/usageLimit';
import { bringBackAt, findBringBackPair } from '../../utils/continueInAgent';
import { agentRow } from '../../../shared/agentIdentity';
import { useFinishedPaneFill } from './finishedPaneFill';

interface PaneProps {
  pane: PaneLeaf;
  // The workspace this leaf pane belongs to. Required so SurfaceTabs can
  // build a drag-export payload that names the correct workspace even in
  // multiview, where useStore(activeWorkspaceId) would pick the focused
  // tile and mis-attribute drags from sibling tiles (codex P1).
  workspace: Workspace;
  isActive: boolean;
  isWorkspaceVisible?: boolean;
  /** This leaf is hidden because another pane in ITS tree is zoomed (#517). */
  isZoomHidden?: boolean;
  /** The workspace column's corners this pane reaches (paneCorners.ts). */
  corners?: string;
}

/**
 * Ring state produced by the T8 notification listener policy and stored in
 * paneSlice's `paneNotificationRing[paneId]`. `flash` is a one-shot 500ms
 * transition (newly arrived); `glow` is the steady "still unseen" indicator.
 */
export type PaneRingState = 'flash' | 'glow' | null | undefined;

/**
 * Pure className composer for the pane container. Extracted so the wiring
 * is testable without mounting the full Pane (Terminal / SurfaceTabs pull
 * in xterm.js, electronAPI mocks, etc).
 *
 * Toggle model (OPTION C — see T11 brief):
 *   - `notificationRingEnabled` gates the LEGACY unread-count pulse (callers
 *     fold this into `hasUnread` before passing it in).
 *   - `paneRingEnabled` gates the NEW state-machine flash/glow visual. When
 *     it's false the flash/glow classes are dropped regardless of `ringState`.
 */
export function composePaneClassName(opts: {
  hasUnread: boolean;
  ringState: PaneRingState;
  paneRingEnabled: boolean;
  flashing: boolean;
  /** B8: pane's active surface has a completed/awaiting agent and the pane is
   *  not focused — blink the border for attention. Takes precedence over the
   *  generic notification ring (the completion blink IS the signal for that
   *  pane, so showing both the blue glow and the green blink would be noisy). */
  completeBlink?: boolean;
  /** The whole pane blinks with it (Settings > Notifications > Finished pane). */
  finishedFill?: boolean;
}): string {
  const { hasUnread, ringState, paneRingEnabled, flashing, completeBlink, finishedFill } = opts;
  // `isolate` gives the pane root its own stacking context (#957). Without it
  // a pane is `relative` with no z-index, so every z value inside one competes
  // document-wide: the pane decorations painting over modals (#946) was that
  // leak surfacing, and lowering them below `--z-overlay` closed the case
  // rather than the hole. Contained, the scale inside a pane is purely local
  // and no future pane-internal element can express the collision at all.
  //
  // Safe only because what must escape a pane does so on its own. The agent
  // toolbar's popovers used to be the stated blocker, but the bar moved out
  // to the workspace column on 2026-08-18 (DESIGN.md) and now sits in
  // ToolbarHost's own `absolute z-20` context; the terminal context menu
  // portals to document.body; and every ui/Dialog a pane opens renders into
  // the dialog host PaneContainer keeps beside the panes (ui/dialogHost).
  const classes = ['flex', 'flex-col', 'h-full', 'w-full', 'relative', 'isolate', 'box-border'];
  if (hasUnread) classes.push('notification-ring');
  if (completeBlink) {
    classes.push('pane-complete-blink');
    if (finishedFill) classes.push('pane-finished-fill');
  } else {
    if (paneRingEnabled && ringState === 'flash') classes.push('pane-ring-flash');
    if (paneRingEnabled && ringState === 'glow') classes.push('pane-ring-glow');
  }
  if (flashing) classes.push('pane-flash');
  return classes.join(' ');
}

export { isTerminalKindSurfaceType, isWorkSurfaceType };

/**
 * #2140 — whether the work area fills the pane over the terminal column.
 * Derived in render rather than reset in an effect: the commit that activates
 * a terminal must already show it, or the pane focus driver focuses a
 * display:none xterm and the keystrokes go nowhere.
 */
export function isSplitWorkExpanded(
  requested: boolean,
  terminals: ReadonlyArray<{ id: string }>,
  works: ReadonlyArray<{ id: string }>,
  activeSurfaceId: string,
): boolean {
  return requested
    && terminals.length > 0
    && works.length > 0
    && !terminals.some((s) => s.id === activeSurfaceId);
}

export { pickSplitShownSurfaces };

/**
 * #1140 — where a freshly minted remote session (from AddRemotePaneModal)
 * gets attached, given which flow opened the modal.
 *
 * `null` direction is the #1100 tab flow: always the pane whose ⋮ menu opened
 * the modal, unchanged. A direction is the new split flow: `splitResult` is
 * whatever `splitPane()` already returned by the time this runs (the caller
 * must call it BEFORE this, in the same synchronous tick as the eventual
 * addRemoteSurface call — see handleRemoteCreated's own comment for why that
 * ordering matters against EmptyLeafFunnel). `splitPane` returns `false` when
 * blocked at the per-workspace pane cap; this surfaces that as `null` — attach
 * nowhere — rather than silently falling back to the original pane, which
 * would put a second surface where the user asked for a new one instead.
 */
export function resolveRemoteAttachPaneId(
  direction: 'horizontal' | 'vertical' | null,
  currentPaneId: string,
  splitResult: string | false,
): string | null {
  if (direction === null) return currentPaneId;
  return splitResult || null;
}

/** The side effect the reboot-recovery pill performs on one primary-button
 *  click: the exact string written to the PTY, plus the two follow-ups the
 *  handler must apply (clear the hint / advance the progressive stage) and
 *  whether the role→model rewrite actually fired (for the audit log). */
export interface RecoveryPillPlan {
  /** Written verbatim to the PTY (no trailing \r — the user presses Enter). */
  text: string;
  /** typeAndClear vs type: clear the resume hint after writing. */
  clearHint: boolean;
  /** Advance to stage 1 (permission-restore base typed, awaiting the resume
   *  arg on a second click). */
  advanceStage: boolean;
  /** applyRoleBinding changed a launcher-prefixed variant — the caller logs it
   *  once, at the action (not on every render). */
  rewritten: boolean;
}

/**
 * D2 — what the reboot-recovery pill types for one primary click, with the
 * pane's role→model binding re-asserted on every launcher-prefixed variant.
 *
 * This mirrors the persistent chip's {@link buildPaneResumeCommand}: a resume
 * command reconstructed from the agent stem + resume/permission flags would
 * silently DROP a bound model, so `applyRoleBinding` re-injects it (its own gates
 * handle a non-agent stem, prose, an explicit `--model`, or an agent mismatch —
 * so the four launcher-prefixed forms can be passed through unconditionally).
 *
 * The two-stage assembly (stage 0 types a permission-restore base, stage 1
 * appends the exact-session resume) puts the model on the STAGE-0 base, because
 * the stage-2 continuation is a bare ` <resumeArg>` fragment — not launcher-
 * prefixed — which applyRoleBinding would no-op on anyway (its stem gate). So the
 * assembled line ends up `claude --model haiku --permission-mode plan --resume
 * <id>`: one valid line, model included.
 *
 * Pure + exported so the rewrite and the two-stage assembly are unit-testable
 * without a DOM (the repo's vitest runs node-env; see the sibling helpers).
 * Returns null for a non-resumable launcher (the pill should not have shown).
 */
export function planRecoveryPillType(args: {
  launcher: string;
  /** The exact-session id when the cwd+agent gates passed, else undefined. */
  sessionId: string | undefined;
  /** The permission-restore flag(s) for this launch, or '' when none apply.
   *  Ignored without `sessionId` (#1916). */
  permFlag: string;
  /** Toggle-ON path: type the whole `--dangerously-skip-permissions` line at
   *  once (no progressive stage). Ignored without `sessionId` (#1916): the
   *  session picker never carries a skip flag. */
  forceSkip: boolean;
  /** Withhold the role's skip/bypass flag (and its skip spellings in the
   *  role's args) for every agent, not only the ones the pill's toggle covers.
   *  The automatic resume sets it: it never grants bypass on its own. */
  withholdRoleSkip?: boolean;
  /** Progressive-assembly stage: 0 = nothing typed yet, 1 = base typed. */
  resumeStage: number;
  /** The pane's role→model binding (re-asserted on the launch), if bound. */
  roleBinding: RoleBinding | undefined;
}): RecoveryPillPlan | null {
  const { launcher, sessionId, permFlag, forceSkip, withholdRoleSkip, resumeStage, roleBinding } = args;
  const grammar = resumeGrammarFor(launcher);
  if (!grammar) return null; // not resumable — pill shouldn't have shown (defensive)
  // Re-assert the bound model on a launcher-prefixed line. The stage-2
  // continuation is NOT launcher-prefixed, so it is typed verbatim (the model
  // already rode the stage-0 base) — matching input.send / buildPaneResumeCommand.
  // With the skip toggle offered (Claude) and OFF, the user's explicit choice
  // wins over the role's skipPermissions: the role's skip flag is withheld (and
  // dropped from the role's args, #1681) so the restored mode is what runs. forceSkip is exactly `canSkip && toggle`.
  // #1916: without an exact session the line does not name a conversation
  // wmux can vouch for (#1946: it opens the session picker). It never carries a
  // permission flag: not the toggle's, and none of the role's (skip flag or a
  // permission choice in its args), for any agent.
  const toggledOff = !sessionId || !!withholdRoleSkip || (!forceSkip && agentSupportsPermissionFlag(launcher));
  const rewrite = (cmd: string): { text: string; rewritten: boolean } => {
    const r = applyRoleBinding(cmd, roleBinding, {
      suppressSkipPermissions: toggledOff,
      suppressPermissionChoices: !sessionId,
    });
    return { text: r.command, rewritten: r.changed };
  };
  if (!sessionId) {
    // No exact binding → the agent's own session picker (Claude `--resume`,
    // Codex `resume`), with no permission flag (#1916). Never the cwd-relative
    // `--continue` / `resume --last`: several recovered panes can share a
    // folder, and each would reopen the same newest conversation (#1946).
    const { text, rewritten } = rewrite(`${launcher} ${grammar.picker}`);
    return { text, clearHint: true, advanceStage: false, rewritten };
  }
  if (resumeStage === 1) {
    // Click 2: append the exact-session resume to the already-typed base. NOT
    // launcher-prefixed, so it is never independently rewritten (the model is
    // already on the base line typed in stage 0). Checked before forceSkip: a
    // whole line appended to the typed base would be malformed.
    return { text: ` ${grammar.withId(sessionId)}`, clearHint: true, advanceStage: false, rewritten: false };
  }
  if (forceSkip) {
    // Toggle ON: the WHOLE line at once so both flags land together (F6).
    const { text, rewritten } = rewrite(`${launcher}${permFlag ? ` ${permFlag}` : ''} ${grammar.withId(sessionId)}`);
    return { text, clearHint: true, advanceStage: false, rewritten };
  }
  if (resumeStage === 0 && permFlag) {
    // Click 1: permission-restore base ONLY — but with the model already
    // injected, so click 2's bare resume arg appends onto a line carrying --model.
    const { text, rewritten } = rewrite(`${launcher} ${permFlag}`);
    return { text, clearHint: false, advanceStage: true, rewritten };
  }
  // Default mode (no permission flag) → one click types the full id-resume.
  const { text, rewritten } = rewrite(`${launcher} ${grammar.withId(sessionId)}`);
  return { text, clearHint: true, advanceStage: false, rewritten };
}

/**
 * #1916 — the recovery pill's skip-permissions toggle and permission flag.
 *
 * `--dangerously-skip-permissions` needs an exact session. Without one the pill
 * opens the session picker (`claude --resume`, #1946), where the user may pick
 * any conversation in the folder, so the toggle is not offered (`canSkip`
 * false) and no permission flag is typed.
 * On an exact resume the toggle starts at the session's recorded mode (on only
 * for `bypassPermissions`) until the user sets it (`skipOverride`); OFF
 * restores the recorded mode without bypass.
 */
export function resolveRecoveryPillPermissions(args: {
  launcher: string;
  /** The exact-session id when the cwd+agent gates passed, else undefined. */
  sessionId: string | undefined;
  recordedMode: ResumeBinding['permissionMode'];
  /** The user's explicit toggle choice, or undefined for the default. */
  skipOverride: boolean | undefined;
}): { canSkip: boolean; skipChecked: boolean; forceSkip: boolean; permFlag: string } {
  const exact = !!args.sessionId;
  const canSkip = exact && agentSupportsPermissionFlag(args.launcher);
  const skipChecked = args.skipOverride ?? defaultResumeSkipPermissions(args.recordedMode, exact);
  const forceSkip = canSkip && skipChecked;
  const permFlag = resumePermissionFlag({
    agent: args.launcher,
    exact,
    recordedMode: args.recordedMode,
    skipPermissions: forceSkip,
  });
  return { canSkip, skipChecked, forceSkip, permFlag };
}

/**
 * Ptys the automatic resume must no longer touch this run: already resumed
 * automatically, or the user started the Resume pill (whose staged first click
 * leaves the hint up while it waits for the second).
 */
const autoResumedPtys = new Set<string>();
/** Of those, the ptys the Resume pill typed into: never handed back. */
const pillUsedPtys = new Set<string>();

/** Record that the Resume pill typed into `ptyId`; automatic resume then stays out. */
export function markResumePillUsed(ptyId: string): void {
  autoResumedPtys.add(ptyId);
  pillUsedPtys.add(ptyId);
}

/** Hand back an automatic resume main refused to type (a folder-trust prompt,
 *  a screen that could not rule one out), so a later pass may try again. */
export function releaseAutoResume(ptyId: string): void {
  if (!pillUsedPtys.has(ptyId)) autoResumedPtys.delete(ptyId);
}

/** Spacing and count of the extra tries an automatic resume gets when main
 *  could not read the pane's screen to rule out a folder-trust prompt. */
export const AUTO_RESUME_UNREADABLE_RETRY_MS = 3_000;
export const AUTO_RESUME_UNREADABLE_RETRIES = 3;

/**
 * After a refused automatic resume line: the wait before trying again, or
 * null. Only a screen main could not read is tried again (it may become
 * readable by itself), a few times at most; a folder-trust prompt on screen
 * waits for the person, and any other refusal keeps the pill.
 */
export function autoResumeRetryDelay(err: unknown, triesSoFar: number): number | null {
  if (!String(err).includes(FOLDER_TRUST_UNREADABLE_REFUSAL)) return null;
  return triesSoFar < AUTO_RESUME_UNREADABLE_RETRIES ? AUTO_RESUME_UNREADABLE_RETRY_MS : null;
}

/** A new daemon recovered the panes: each may take its one automatic resume again. */
export function forgetAutoResumeClaims(): void {
  autoResumedPtys.clear();
  pillUsedPtys.clear();
}

/** Take the one automatic resume `ptyId` gets; false if it ran or the pill was used. */
export function claimAutoResume(ptyId: string): boolean {
  if (autoResumedPtys.has(ptyId)) return false;
  autoResumedPtys.add(ptyId);
  return true;
}

/**
 * Whether the automatic resume may still act on `ptyId`, asked once its resume
 * is on offer. The first answer "off" stands for this run: the pane shows the
 * pill from then on, and the choice made later is for the next restart. Without
 * it a later pass (the session poll replaces every binding) would type into it.
 */
export function mayAutoResume(ptyId: string, enabled: boolean): boolean {
  if (!enabled) autoResumedPtys.add(ptyId);
  return !autoResumedPtys.has(ptyId);
}

/**
 * Whether the recovery pill must stay hidden because the pane's agent is live:
 * process truth or OSC 133 says so (strong evidence), or the daemon's screen
 * tier sighted it there since the restart and it is still on screen (#2408).
 *
 * Hiding destroys nothing, so the weak screen evidence may hide; it never
 * consumes the offer (only a hook or a live process does, daemon-side), and
 * the pill is back once the sighting goes stale. A process observed dead or a
 * shell back at its prompt outranks the screen read.
 */
export function recoveryAgentLive(args: {
  agentAlive?: boolean;
  commandRunning?: boolean;
  agentOnScreen?: boolean;
}): boolean {
  if (args.agentAlive === true || args.commandRunning === true) return true;
  return args.agentOnScreen === true && args.agentAlive !== false && args.commandRunning !== false;
}

/**
 * The prompt an automatic resume hands an agent that was mid-turn when the
 * daemon died, as the launch's positional prompt (`claude … --resume <id>
 * "<prompt>"`, `codex resume <id> "<prompt>"`). Plain ASCII with no quote, `$`,
 * `%`, `!` or backslash, so the same double-quoted word is one literal
 * argument in PowerShell, cmd and POSIX shells alike.
 */
export const AUTO_RESUME_CONTINUE_PROMPT = 'Continue the task you were working on when this session was interrupted.';

/**
 * The recovery pill's choice. `exactOk`: the binding is this launcher's and its
 * folder matches the pane, so the pill offers the exact resume. `lostFolder`:
 * the daemon reports that folder gone, which wins over a matching pane cwd (a
 * stale surface or hook cwd can still name it), so the pill offers only the
 * notice and Copy, never the exact resume or the picker.
 */
export function recoveryPillTarget(
  binding: Pick<ResumeBinding, 'agent' | 'cwdMissing'> | undefined,
  launcher: string,
  cwdMatches: boolean,
): { exactOk: boolean; lostFolder: boolean } {
  const agentMatches = binding?.agent === launcher;
  const lostFolder = agentMatches && binding?.cwdMissing === true;
  return { exactOk: cwdMatches && agentMatches && !lostFolder, lostFolder };
}

/**
 * The line to run when a recovered Claude Code or Codex pane is resumed on app
 * start, or null
 * when it should be left alone. Same assembly as the Resume pill, with the
 * permission mode that session had restored. Only the EXACT conversation is
 * resumed automatically, when the saved binding still matches the pane's cwd.
 * Without one this returns null and the pill stays up, offering the session
 * picker (#1946): `claude --continue` would reopen the same newest conversation
 * in every recovered pane sharing the folder, and opening a picker in each pane
 * on start is not a resume. `--dangerously-skip-permissions` is typed only with
 * `keepBypass`, for a session that ran in that mode: the person chose this very
 * workspace. Through the app setting alone it stays the pill toggle's choice.
 */
export function planAutoResume(args: {
  /** The user's opt-in (`resumeOnStartFor`); off means the pill only. */
  enabled: boolean;
  /** Bring a session recorded in `bypassPermissions` back in it (`resumeOnStartFor`). */
  keepBypass?: boolean;
  agent: string | undefined;
  binding: { agent?: string; cwd: string; sessionId?: string; permissionMode?: Parameters<typeof permissionFlagFor>[0]; cwdMissing?: boolean } | undefined;
  paneCwds: ReadonlyArray<string | undefined>;
  roleBinding: RoleBinding | undefined;
  /** OSC 133: the shell is running a command, not sitting at its prompt. */
  commandRunning?: boolean;
  /** Process truth: the pane's agent process is alive. */
  agentAlive?: boolean;
  /** #2408: the screen tier sighted an agent in the pane since the restart,
   *  whether or not it is on screen now (the read may still be pending). */
  agentSighted?: boolean;
  /** The daemon's `resumeWasRunning`: the agent was mid-turn when the old
   *  daemon died, so the line carries {@link AUTO_RESUME_CONTINUE_PROMPT}. */
  wasRunning?: boolean;
}): string | null {
  const agent = args.agent;
  if (!args.enabled || !agent || !AUTO_RESUME_AGENTS.has(agent)) return null;
  // The daemon outlives an app quit, so a pane it recovered once keeps its
  // resume hint across app restarts while the resumed agent runs in it. Typing
  // then would land in the agent's own input box. Unknown signals do not block.
  if (args.commandRunning === true || args.agentAlive === true) return null;
  // An agent was started in the pane by hand since the restart (#2408): the
  // pill may still offer the resume, but nothing is typed on its own.
  if (args.agentSighted === true) return null;
  const { binding } = args;
  // Validate the session id before typing it: only a well-formed session id (a
  // UUID, for Claude and Codex alike) is ever put on the line; anything else
  // leaves the pane to the pill.
  const sessionId = binding?.sessionId && CHATV2_PROVIDER_SESSION_ID.test(binding.sessionId)
    ? binding.sessionId
    : undefined;
  // A folder the daemon reports gone is never resumed, even when a pane cwd
  // still names it: `--resume` would run in a folder that is not there.
  const exact = !!binding && !!sessionId && binding.agent === agent && binding.cwdMissing !== true &&
    args.paneCwds.some((c) => !!c && normalizeResumeCwd(binding.cwd) === normalizeResumeCwd(c));
  if (!binding || !sessionId || !exact) return null; // #1946: the pill offers the picker
  const bypass = args.keepBypass === true && agentSupportsPermissionFlag(agent) && binding.permissionMode === 'bypassPermissions';
  const plan = planRecoveryPillType({
    launcher: agent,
    sessionId,
    // Without keepBypass, a saved bypassPermissions mode restores as the
    // default mode here: then only the pill's explicit toggle may type
    // --dangerously-skip-permissions. Codex takes no Claude permission flag.
    permFlag: agentSupportsPermissionFlag(agent) && (bypass || binding.permissionMode !== 'bypassPermissions')
      ? permissionFlagFor(binding.permissionMode)
      : '',
    forceSkip: bypass,
    // Otherwise no bypass on the automatic path for any agent: Codex has no
    // pill toggle, so without this a role's skipPermissions or bypass args
    // would be typed.
    withholdRoleSkip: !bypass,
    // Both flags land on one line: the staged click flow does not apply here.
    resumeStage: 0,
    roleBinding: args.roleBinding,
  });
  if (!plan) return null;
  // With a permission flag and an exact id the plan types only the base line
  // first; build the whole line instead.
  let line = plan.text;
  if (plan.advanceStage) {
    const grammar = resumeGrammarFor(agent);
    if (!grammar || !sessionId) return null;
    line = `${plan.text} ${grammar.withId(sessionId)}`;
  }
  // The positional prompt goes last, after every option and the session id.
  return args.wasRunning === true ? `${line} "${AUTO_RESUME_CONTINUE_PROMPT}"` : line;
}

/**
 * Resume a Claude Code or Codex pane automatically on app start, when the user
 * opted in for its workspace or for all (`resumeOnStartFor`, off by default;
 * off keeps the pill). The choice is read when the pane becomes ready, not
 * subscribed to: turning it on must not type into panes already showing the
 * pill. A pane recovered this boot that was running Claude Code or Codex gets
 * its resume line typed and submitted once its shell is interactive, instead of
 * waiting for the pill's click + Enter.
 *
 * `surface` is the terminal the pane draws, also while a browser or editor
 * beside it has the focus. Run by each mounted pane, and by UnseenResumeHost
 * for the panes nothing mounts.
 */
export function useAutoResume(pane: PaneLeaf, workspace: Pick<Workspace, 'metadata'>, surface: Surface | undefined): void {
  const ptyId = surface?.ptyId;
  const resumeHint = useStore((s) => (ptyId ? s.resumeHintByPtyId[ptyId] : undefined));
  const resumeBinding = useStore((s) => (ptyId ? s.resumeBindingByPtyId[ptyId] : undefined));
  const resumePtyReady = useStore((s) => (ptyId ? !!s.ptyReadyByPtyId[ptyId] : false));
  const supervision = useStore((s) => (ptyId ? s.supervisionByPtyId[ptyId] : undefined));
  const roleBinding = useStore((s) => {
    const role = s.paneRole[pane.id];
    return role ? s.orchestratorRoleBindings[role] : undefined;
  });
  // A chat-v2 conversation that still owns this pane is not resumed in its shell.
  const chatV2Binding = usePaneChatV2Binding(ptyId || undefined, !!resumeBinding || !!resumeHint);
  const chatV2OwnsPane = !!chatV2Binding && chatV2Binding.status !== 'handed-off';
  const autoResumeCwds = [
    surface?.cwd,
    workspace.metadata?.cwd,
  ];
  useEffect(() => {
    // Answered as soon as the offer is there, before the shell is ready: the
    // pill shows by then, and a choice made after it is for the next restart.
    if (!ptyId || !resumeHint || !mayAutoResume(ptyId, resumeOnStartFor(useStore.getState(), { ptyId }).enabled)) return;
    if (!resumePtyReady || supervision || chatV2OwnsPane) return;
    const planLine = (wasRunning: boolean) => planAutoResume({
      ...resumeOnStartFor(useStore.getState(), { ptyId }),
      agent: resumeHint,
      binding: resumeBinding,
      paneCwds: autoResumeCwds,
      roleBinding,
      commandRunning: useStore.getState().commandRunningByPtyId[ptyId],
      agentAlive: useStore.getState().agentAliveByPtyId[ptyId],
      agentSighted: useStore.getState().resumeAgentOnScreenByPtyId[ptyId] !== undefined,
      wasRunning,
    });
    if (!planLine(false)) return;
    // A beat after the first output, so the prompt is up and reading input.
    let cancelled = false;
    let retries = 0;
    const attempt = () => {
      if (!resumeOnStartFor(useStore.getState(), { ptyId }).enabled) return; // turned off meanwhile
      if (useStore.getState().resumeHintByPtyId[ptyId] !== resumeHint) return; // typed into / dismissed meanwhile
      // Re-checked here, not only when planning: the liveness snapshot lands
      // with the session list, which can arrive after the pane is ready.
      const { commandRunningByPtyId, agentAliveByPtyId, resumeAgentOnScreenByPtyId } = useStore.getState();
      if (commandRunningByPtyId[ptyId] === true || agentAliveByPtyId[ptyId] === true) {
        // The agent is already running in this pane: the hint is stale.
        useStore.getState().clearResumeHint(ptyId);
        return;
      }
      // Seen only by the screen tier: skip, but keep the offer (#2408).
      if (resumeAgentOnScreenByPtyId[ptyId] !== undefined) return;
      // The store's sighting is as old as the last list, and an agent banner
      // or hook can land after it: ask the daemon once more right before
      // typing, and type only while it still offers this resume. A list that
      // fails types nothing; the pill stays.
      void window.electronAPI.pty.list().then((sessions) => {
        if (cancelled) return; // the pane changed hands meanwhile (chat-v2, supervision, another pty)
        const now = sessions.find((s) => s.id === ptyId);
        // A dead pane's offer lives in the renderer (deadPaneRecoveryOfferByPtyId);
        // the daemon holds every other one.
        const ownOffer = !!useStore.getState().deadPaneRecoveryOfferByPtyId[ptyId];
        if (!now || (!ownOffer && now.resumeAgent !== resumeHint)) return;
        if (now.resumeAgentOnScreen !== undefined || now.commandRunning === true || now.agentProcessAlive === true) return;
        if (useStore.getState().resumeHintByPtyId[ptyId] !== resumeHint) return;
        // Read off this last list, not the store: the daemon spends the mark on
        // the pane's first submit, so only a list taken right before typing
        // tells whether the turn the old daemon died in is still to continue.
        // Planned again here, so a choice changed meanwhile counts: off types
        // nothing, and no permission mode outlives the choice that allowed it.
        const line = planLine(now.resumeWasRunning === true);
        if (!line) return;
        if (!claimAutoResume(ptyId)) return; // resumed already, or the pill was clicked meanwhile
        // Through main, which guards a bot worker's resume (botWorkerMergeGuard).
        // A refused line keeps the pill, so the pane can still be resumed by
        // hand, and gives the claim back for the next pass (the pane shown, a
        // new hint).
        window.electronAPI.pty.writeLaunch(ptyId, line, true).then(
          () => useStore.getState().clearResumeHint(ptyId),
          (err: unknown) => {
            releaseAutoResume(ptyId);
            console.warn('[wmux:resume] the resume line was not typed', String(err));
            // A fenced tab's refusal shows on its chip (utils/paneFence.ts),
            // and is not tried again: the same line meets the same refusal.
            const fenceRefused = notePaneFenceError(ptyId, err);
            // A screen main could not read may become readable: try again a
            // few times while this pane and binding stand (the cleanup below
            // cancels it). Every check above runs again on each try.
            const wait = cancelled || fenceRefused ? null : autoResumeRetryDelay(err, retries);
            if (wait !== null) {
              retries++;
              timer = setTimeout(attempt, wait);
            }
          },
        );
      }, () => undefined);
    };
    let timer = setTimeout(attempt, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ptyId, resumePtyReady, resumeHint, resumeBinding, supervision, chatV2OwnsPane]);
}

export default function PaneComponent({ pane, workspace, isActive, isWorkspaceVisible = true, isZoomHidden = false, corners }: PaneProps) {
  const t = useT();
  const { invoke: ipcInvoke } = useIpc();
  const [flashing, setFlashing] = useState(false);
  const setActivePane = useStore((s) => s.setActivePane);
  const setActiveSurface = useStore((s) => s.setActiveSurface);
  const addBrowserSurface = useStore((s) => s.addBrowserSurface);
  const addRemoteSurface = useStore((s) => s.addRemoteSurface);
  const [addRemoteModalOpen, setAddRemoteModalOpen] = useState(false);
  // #1140: the SAME modal (pick a host, mint a session) serves both the
  // existing "New remote pane" tab flow and the new split-into-a-pane flow.
  // null → tab (add to THIS pane, unchanged #1100 behavior); a direction →
  // split first, then attach the minted session to the freshly created pane.
  // A ref, not state: read synchronously inside handleRemoteCreated, which
  // fires from the modal's async onCreated — no render needs to observe it.
  const remoteSplitDirectionRef = useRef<'horizontal' | 'vertical' | null>(null);
  const splitPane = useStore((s) => s.splitPane);
  const clearSplitCwdSeed = useStore((s) => s.clearSplitCwdSeed);
  const pushToast = useStore((s) => s.pushToast);
  const closeSurface = useStore((s) => s.closeSurface);
  const updateSurfacePtyId = useStore((s) => s.updateSurfacePtyId);
  const addSurface = useStore((s) => s.addSurface);
  const markRead = useStore((s) => s.markRead);
  const setPaneNotificationRing = useStore((s) => s.setPaneNotificationRing);

  // count만 가져와 불필요한 배열 참조 안정성 문제 방지.
  // O(S) via the unreadBySurfaceId index on store state (was O(P×N×S) filter).
  const unreadCount = useStore((s) =>
    pane.surfaces.reduce((acc, surf) => acc + (s.unreadBySurfaceId[surf.id] ?? 0), 0),
  );
  const notificationRingEnabled = useStore((s) => s.notificationRingEnabled);
  const hasUnread = !isActive && unreadCount > 0 && notificationRingEnabled;

  // ─── T11: state-machine ring (driven by T8 listener policy) ──────────────
  // T3 (paneNotificationRing) and T5 (paneRingEnabled) are merged — read
  // directly from the typed store. `paneRingEnabled` defaults true in uiSlice
  // so the new visual is on by default until the user disables it.
  const ringState = useStore((s) => s.paneNotificationRing[pane.id]);
  const paneRingEnabled = useStore((s) => s.paneRingEnabled);
  // #949: user-tunable glow dim. Fed to CSS as a custom property so the
  // .pane-ring-glow rule stays the single owner of the visual; 1 turns the
  // shadowing off while keeping the border-color glow as the unread cue.
  const paneGlowOpacity = useStore((s) => s.paneGlowOpacity);

  // ─── B8: completed-terminal blink ────────────────────────────────────────
  // The pane's active surface ptyId drives the border blink. When that
  // surface's agent reaches a "needs attention" status (complete / waiting /
  // awaiting_input) AND this pane is not focused, the border blinks green.
  // Visiting the pane clears the status (the effect below), so the blink is a
  // one-shot "you haven't looked yet" cue rather than a permanent decoration.
  const activeSurfacePtyId = pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.ptyId;
  const setSurfaceAgentStatus = useStore((s) => s.setSurfaceAgentStatus);
  const activeSurfaceStatus = useStore((s) =>
    activeSurfacePtyId ? s.surfaceAgentStatus[activeSurfacePtyId] : undefined,
  );
  const activePendingQuestion = useStore((s) =>
    activeSurfacePtyId ? s.surfacePendingQuestion[activeSurfacePtyId] : undefined,
  );
  const markSurfaceQuestionSeen = useStore((s) => s.markSurfaceQuestionSeen);
  // A turn that died on a usage limit is waited out, not flagged: no blink
  // while the hold stands (shared/usageLimit).
  const activeUsageWaiting = useStore((s) => !!activeSurfacePtyId && s.usageLimitWaiting[activeSurfacePtyId] === true);
  const completeBlink = !isActive && !!activeSurfaceStatus && !(activeUsageWaiting && activeSurfaceStatus === 'error');

  // Clear the attention status once the user is actually on the pane (covers
  // both "navigated to a blinking pane" and "agent finished while I was
  // watching"). Keyboard nav sets isActive without firing handleClick, so the
  // clear must live here rather than only in the click handler.
  useEffect(() => {
    if (isActive && activeSurfacePtyId && activeSurfaceStatus) {
      setSurfaceAgentStatus(activeSurfacePtyId, null);
    }
  }, [isActive, activeSurfacePtyId, activeSurfaceStatus, setSurfaceAgentStatus]);

  // #1176 — focusing a BLOCKED pane marks its question as seen. The question
  // itself survives (the agent is still blocked — looking does not answer it);
  // only the roster's animated glow drops, separating triaged from untriaged
  // blocked agents. Same placement as the attention clear above so keyboard
  // nav marks it seen too. Not while a REMOTE workspace is selected: that view
  // hides the local area (WorkspaceCenter, display:none) without touching
  // activeWorkspaceId, so this pane still reports isActive while nobody can
  // see it — a question arriving then must stay unseen.
  const remoteSelected = useStore((s) => isRemoteMirrorVisible(s) || selectHostPickName(s) !== null);
  useEffect(() => {
    if (isActive && !remoteSelected && activeSurfacePtyId && activePendingQuestion) {
      markSurfaceQuestionSeen(activeSurfacePtyId);
    }
  }, [isActive, remoteSelected, activeSurfacePtyId, activePendingQuestion, markSurfaceQuestionSeen]);

  // Ctrl+Shift+H: flash the active pane
  useEffect(() => {
    if (!isActive) return;
    const handler = () => {
      setFlashing(true);
      setTimeout(() => setFlashing(false), 500);
    };
    document.addEventListener('wmux:flash-pane', handler);
    return () => document.removeEventListener('wmux:flash-pane', handler);
  }, [isActive]);

  // #645 — is a pane drag currently hovering THIS pane, and where?
  //
  // Returns a STRING, not an object. A selector that builds `{ kind }` returns
  // a fresh reference on every store read, so zustand's Object.is comparison
  // always reports a change and the pane re-renders forever ("Maximum update
  // depth exceeded"). A primitive compares by value and settles.
  const paneDragIndicator = useStore((s) =>
    s.paneDropTarget?.paneId === pane.id ? (s.paneDropTarget.edge ?? 'swap') : null,
  );
  // #3547 — a dragged TAB over one of this pane's edge bands (paneEdgeDrop.ts)
  // draws the same edge line. Also a string, for the same reason.
  const tabMoveEdge = useStore((s) => {
    const t = s.tabMoveDropTarget;
    return t && t.kind === 'edge' && t.paneId === pane.id ? t.edge : null;
  });
  const dropIndicator = paneDragIndicator ?? tabMoveEdge;
  const bodyDropProps = usePaneEdgeDrop(workspace.id, pane.id);

  const handleClick = useCallback(() => {
    setActivePane(pane.id);
    // 최신 state에서 직접 읽어 stale closure 방지
    const { notifications } = useStore.getState();
    const surfaceIds = new Set(pane.surfaces.map((s) => s.id));
    let markedAny = false;
    for (const n of notifications) {
      if (!n.read && n.surfaceId !== undefined && surfaceIds.has(n.surfaceId)) {
        markRead(n.id);
        markedAny = true;
      }
    }
    // Clear the visual ring only when we actually marked something read.
    // A plain pane-focus click with no unread notifications shouldn't wipe a
    // fresh 'flash' from a notification that arrived 50ms ago and hasn't
    // been "seen" yet — the listener-driven flash→glow timeline owns that.
    if (markedAny) {
      setPaneNotificationRing(pane.id, null);
    }
  }, [pane.id, pane.surfaces, setActivePane, markRead, setPaneNotificationRing]);

  // (handleAddSurface removed with the pane-header "new terminal" button —
  // one pane = one terminal is the concept. Ctrl+T still adds a surface via
  // the keyboard path in useKeyboard.ts → store.addSurface.)

  // Pane header actions (SurfaceTabs cluster). Split direction semantics match
  // the store + keyboard: 'horizontal' → side-by-side columns (Ctrl+D, the new
  // pane opens right); 'vertical' → stacked rows (Ctrl+Shift+D, new pane below).
  // Pass workspace.id explicitly (not global active) so multiview targets the
  // owning workspace — same reasoning as handleAddSurface above.
  const handleSplitHorizontal = useCallback(() => {
    splitPane(pane.id, 'horizontal', workspace.id);
  }, [splitPane, pane.id, workspace.id]);
  const handleSplitVertical = useCallback(() => {
    splitPane(pane.id, 'vertical', workspace.id);
  }, [splitPane, pane.id, workspace.id]);
  const handleAddTerminal = useCallback(() => {
    const state = useStore.getState();
    void createTerminalSurface({
      workspaceId: workspace.id,
      paneId: pane.id,
      paneGate: state.paneGate,
      workspaces: state.workspaces,
      startupDirectory: state.startupDirectory,
      defaultShell: state.defaultShell,
      ipcInvoke,
      ptyCreate: window.electronAPI.pty.create,
      addSurface,
    });
  }, [addSurface, ipcInvoke, pane.id, workspace.id]);

  const handleAddBrowser = useCallback(() => {
    // #517 external backend: send the open to the OS browser instead of
    // mounting an embedded webview pane. No url here → the default homepage.
    if (maybeDelegateExternalBrowser(undefined)) return;
    addBrowserSurface(pane.id, undefined, undefined, workspace.id);
  }, [addBrowserSurface, pane.id, workspace.id]);

  // Never delegated to the external backend: the OS browser cannot honour
  // "private", so a private tab always opens in the app's own webview.
  const handleAddPrivateBrowser = useCallback(() => {
    addBrowserSurface(pane.id, undefined, PRIVATE_BROWSER_PARTITION, workspace.id);
  }, [addBrowserSurface, pane.id, workspace.id]);

  const handleAddRemote = useCallback(() => {
    remoteSplitDirectionRef.current = null;
    setAddRemoteModalOpen(true);
  }, []);

  // #1140: same modal, but split first — a fresh pane, not another tab on
  // this one. Mirrors handleSplitHorizontal/handleSplitVertical's direction
  // semantics (Ctrl+D right, Ctrl+Shift+D down).
  //
  // Cap pre-check BEFORE the modal opens: the modal mints a real session on
  // the host before onCreated fires, so opening it at the pane cap would
  // spend a host round-trip on a split that is already known to refuse —
  // same split-before-mint ordering splitBrowserPane settled on
  // (browserPane.ts). Duplicates splitPane's own toast because splitPane
  // cannot be asked "would you refuse?" without actually splitting.
  const remoteSplitBlockedAtCap = useCallback((): boolean => {
    if (getWorkspaceLeafPanes(workspace).length < MAX_PANES_PER_WORKSPACE) return false;
    const stashed = (workspace.stashedPanes ?? []).length;
    pushToast({
      message: stashed > 0
        ? t('pane.maxLeavesReachedWithStash', { count: MAX_PANES_PER_WORKSPACE, stashed })
        : t('pane.maxLeavesReached', { count: MAX_PANES_PER_WORKSPACE }),
      level: 'warn',
    });
    return true;
  }, [workspace, pushToast, t]);
  const handleSplitRemoteHorizontal = useCallback(() => {
    if (remoteSplitBlockedAtCap()) return;
    remoteSplitDirectionRef.current = 'horizontal';
    setAddRemoteModalOpen(true);
  }, [remoteSplitBlockedAtCap]);
  const handleSplitRemoteVertical = useCallback(() => {
    if (remoteSplitBlockedAtCap()) return;
    remoteSplitDirectionRef.current = 'vertical';
    setAddRemoteModalOpen(true);
  }, [remoteSplitBlockedAtCap]);

  const handleRemoteCreated = useCallback((hostId: string, sessionId: string, remoteWorkspaceId: string) => {
    const direction = remoteSplitDirectionRef.current;
    remoteSplitDirectionRef.current = null;
    // splitPane (when direction is set) creates an EMPTY leaf; EmptyLeafFunnel
    // would otherwise race to spawn a local PTY into it. It runs here, and
    // addRemoteSurface right after (via resolveRemoteAttachPaneId below), in
    // the same synchronous tick (no await between them) — the leaf already
    // carries a surface by the time React commits and the funnel's effect
    // can observe it. The null-direction branch never calls splitPane at all,
    // so `pane.id` there is just a truthy placeholder resolveRemoteAttachPaneId
    // ignores in favor of currentPaneId.
    const splitResult: string | false = direction === null ? pane.id : splitPane(pane.id, direction, workspace.id);
    const targetPaneId = resolveRemoteAttachPaneId(direction, pane.id, splitResult);
    if (targetPaneId) {
      // owned: true — AddRemotePaneModal MINTED this session (and the one-shot
      // `remote-pane-*` workspace row derived from it), so this tab is what has
      // to destroy it on close (#1129). Nothing else on the host ever will.
      // #1329 — the LAST argument is the workspace the session lives in ON THE
      // HOST (not `workspace.id`, this desk's local one). It is what
      // useRemoteAttachmentsLifecycle polls `/api/workspaces` for, and without
      // it the pane's agent is invisible to the sidebar roster and pane_list.
      addRemoteSurface(targetPaneId, hostId, sessionId, undefined, undefined, workspace.id, true, remoteWorkspaceId);
      // splitPane seeded an inherited cwd for the fresh leaf so a terminal
      // funnel could start a shell there; a remote leaf never goes through
      // that funnel, so the seed would sit until the pane closes — and replay
      // a stale cwd if the leaf ever empties out. Same guard splitBrowserPane
      // applies (browserPane.ts).
      if (direction !== null) clearSplitCwdSeed(targetPaneId);
    } else {
      // splitPane refused after the mint — the cap was reached while the
      // modal sat open, or this pane vanished under it. With no surface to
      // carry the remoteOwned record, nothing would ever reap the session
      // (#1129's exact orphan) — destroy it now rather than strand a live
      // shell on the host.
      destroyRemoteSessions([{ hostId, sessionId }]);
    }
  }, [addRemoteSurface, clearSplitCwdSeed, pane.id, splitPane, workspace.id]);

  const closePane = useStore((s) => s.closePane);

  // Issue #182: zoomed badge. Without a visual cue, a zoomed pane reads as
  // "all my other panes vanished" — mirror tmux's status-line Z marker.
  const isZoomed = useStore((s) => s.zoomedPaneId === pane.id);

  // When the pane action cluster is shown (SurfaceTabs), zoom/maximize lives as
  // the cluster's fifth button. The absolute corner maximize/restore controls
  // below are then redundant AND overlap the cluster, so they render only when
  // the cluster is absent. Subscribe the same way SurfaceTabs does.
  const paneActionsSetting = useStore((s) => s.paneActionsVisible);
  const chatViewEnabled = useStore((s) => s.chatViewEnabled);
  // Browser mirror (wmux web /app): no split/stash/zoom cluster or corner zoom.
  const readOnly = useStore((s) => s.readOnly);
  // #977 follow-up — width-based collapse. The cluster is fixed-width and
  // shrink-0, so on a narrow pane every pixel it takes comes out of the tab
  // strip, which is flex-1 min-w-0 and therefore collapses to NOTHING: at
  // ~200px the header was 100% buttons and 0% identity, with the last button
  // clipped. Below 222px the five buttons become one ⋮ that opens them as a
  // vertical menu — and the ⋮ persists to ANY width (the strip scrolls, and
  // the menu holds the ways out of a pane that narrow: zoom, stash). 'none'
  // is the Settings toggle's mode, never a width verdict.
  // D2 — this pane's enforced role→model binding (if its role is bound). Threaded
  // into the resume chip so a reconstructed resume command re-asserts the model
  // flag (a naive resume rebuilds from the agent stem alone and would drop it).
  const paneRoleName = useStore((s) => s.paneRole[pane.id]);
  const paneRoleBinding = useStore((s) =>
    paneRoleName ? s.orchestratorRoleBindings[paneRoleName] : undefined,
  );
  const [paneRootRef, paneWidth] = useElementWidth<HTMLDivElement>();

  // DESIGN.md "Pane: terminals and work area" — terminals keep the pane tab
  // strip and the left column; browser, editor and diff tabs get the work area
  // on the right, with their own strip on the same header line.
  const splitTerminals = useMemo(
    () => pane.surfaces.filter((s) => isTerminalKindSurfaceType(s.surfaceType)),
    [pane.surfaces],
  );
  const splitWorks = useMemo(
    () => pane.surfaces.filter((s) => isWorkSurfaceType(s.surfaceType)),
    [pane.surfaces],
  );
  const splitMode = splitTerminals.length > 0 && splitWorks.length > 0;
  // Entering or leaving the split moves the terminals to a new parent, which
  // remounts them and drops the keyboard focus to <body>: an agent opening a
  // browser tab while you type would swallow your next keystrokes. Note here,
  // before the commit, which of this pane's terminals holds the focus, and
  // hand it back once the new layout is drawn.
  const prevSplitModeRef = useRef(splitMode);
  const refocusPtyRef = useRef<string | null>(null);
  if (prevSplitModeRef.current !== splitMode) {
    prevSplitModeRef.current = splitMode;
    const active = typeof document === 'undefined' ? null : document.activeElement;
    refocusPtyRef.current = active
      ? pane.surfaces.find((s) => s.ptyId && terminalRegistry.get(s.ptyId)?.element?.contains(active))?.ptyId ?? null
      : null;
  }
  useEffect(() => {
    const ptyId = refocusPtyRef.current;
    refocusPtyRef.current = null;
    if (!ptyId) return;
    return driveFocusToTerminal(ptyId, {
      getTerminal: (id) => terminalRegistry.get(id),
      onRegistered: onTerminalRegistered,
      raf: (cb) => requestAnimationFrame(cb),
      caf: (handle) => cancelAnimationFrame(handle),
    });
  }, [splitMode]);
  const lastWorkIdRef = useRef<string | undefined>(undefined);
  const { shownTerminalId, shownWorkId } = pickSplitShownSurfaces(
    splitTerminals, splitWorks, pane.activeSurfaceId, lastWorkIdRef.current, pane.splitTerminalId,
  );
  useEffect(() => { lastWorkIdRef.current = shownWorkId; }, [shownWorkId]);
  const workFocused = splitWorks.some((s) => s.id === pane.activeSurfaceId);
  const [workExpandRequested, setWorkExpandRequested] = useState(false);
  const workExpanded = isSplitWorkExpanded(workExpandRequested, splitTerminals, splitWorks, pane.activeSurfaceId);
  useEffect(() => {
    // Activating a terminal or losing a side ends the mode for good, so the
    // next work activation does not silently re-expand.
    if (!workExpanded) setWorkExpandRequested(false);
  }, [workExpanded]);
  const toggleWorkExpanded = useCallback(() => {
    if (!workExpanded && shownWorkId) setActiveSurface(pane.id, shownWorkId, workspace.id);
    setWorkExpandRequested(!workExpanded);
  }, [workExpanded, shownWorkId, setActiveSurface, pane.id, workspace.id]);
  // The header splits where the body does. The body's widths change on every
  // separator drag, so they reach the header as CSS variables, not state —
  // a re-render of the whole pane per pointer move would be the cost.
  const splitHeaderRef = useRef<HTMLDivElement>(null);
  const finishedPaneMode = useStore((st) => st.finishedPaneMode);
  const finishedFill = useFinishedPaneFill({
    mode: finishedPaneMode, finished: completeBlink, ptyId: activeSurfacePtyId, elementRef: splitHeaderRef,
  });
  const terminalPanelId = `${pane.id}:terminals`;
  const workPanelId = `${pane.id}:work`;
  const handleSplitLayout = useCallback((layout: Layout) => {
    const el = splitHeaderRef.current;
    if (!el) return;
    const term = layout[terminalPanelId];
    const work = layout[workPanelId];
    if (term === undefined || work === undefined) return;
    el.style.setProperty('--wmux-split-term', String(term));
    el.style.setProperty('--wmux-split-work', String(work));
  }, [terminalPanelId, workPanelId]);
  const split: PaneSplit | null = splitMode
    ? {
        terminals: splitTerminals,
        works: splitWorks,
        shownTerminalId,
        shownWorkId,
        expanded: workExpanded,
        terminalPanelId,
        workPanelId,
        onLayoutChange: handleSplitLayout,
      }
    : null;
  // The terminal strip's own width decides whether the action cluster fits:
  // in a split it is only the terminal column's share of the pane.
  const [terminalStripRef, terminalStripWidth] = useElementWidth<HTMLDivElement>();
  const stripWidth = terminalStripWidth ?? paneWidth;
  // What the header carries BESIDES the cluster counts against the same width,
  // so the collapse threshold has to know about it (see
  // paneHeaderExtraChromeWidth). Both of these gate on the ACTIVE surface being
  // a terminal, which is the same condition SurfaceTabs draws them under.
  // In a split the terminal strip's "active" tab is the terminal shown there.
  const stripActiveSurfaceId = split ? (shownTerminalId ?? pane.activeSurfaceId) : pane.activeSurfaceId;
  const activeSurfaceType = pane.surfaces.find((s) => s.id === stripActiveSurfaceId)?.surfaceType;
  // Keyed on the terminal the strip shows, which is what draws the chip.
  const stripPtyId = pane.surfaces.find((s) => s.id === stripActiveSurfaceId)?.ptyId;
  // The chip's other states take its room too: close to the limit, or back after a handoff.
  const hasUsageLimit = useStore((s) => {
    if (!stripPtyId) return false;
    if (s.usageLimits[stripPtyId]) return true;
    if (agentRow(s.surfaceAgent[stripPtyId]?.slug)?.usageReserve && nearLimitWindow(s.usageWindows[stripPtyId], Date.now())) return true;
    const pair = findBringBackPair(s, stripPtyId);
    return !!pair && Date.now() >= bringBackAt(pair, s);
  });
  // The provider-wait mark takes the same place (ProviderWaitChip).
  const hasProviderWait = useStore((s) => !!stripPtyId && !!s.providerWaits[stripPtyId]);
  // So does the Paused chip (PaneTreePausedChip).
  const hasTreePaused = useStore((s) => !!stripPtyId && !!s.paneTreePaused[stripPtyId]);
  const customAgents = useStore((s) => s.customAgents);
  const hasResumeOffer = useStore((s) => !!activeSurfacePtyId
    && !!s.resumeBindingByPtyId[activeSurfacePtyId] && !s.resumeHintByPtyId[activeSurfacePtyId]);
  const headerExtraChrome = paneHeaderExtraChromeWidth({
    chatToggle: chatViewEnabled && isTerminalSurfaceType(activeSurfaceType),
    enforcedModelBadge: showsEnforcedModelBadge({
      binding: paneRoleBinding,
      surfaceType: activeSurfaceType,
      customAgents,
    }),
    usageLimitChip: hasUsageLimit || hasProviderWait || hasTreePaused,
    resumeChip: hasResumeOffer,
    remoteSpawnChip: !!readRemoteSpawnedBy(workspace),
  });
  // While the work area is expanded the terminal strip sizes to its content,
  // so its width cannot judge the cluster; it keeps the ⋮ form instead.
  const actionsMode: PaneActionsMode = !paneActionsSetting || readOnly
    ? 'none'
    : split?.expanded ? 'overflow' : paneActionsMode(stripWidth, headerExtraChrome);
  // The full usage-limit chip needs room beyond the compact floor counted above.
  const usageLimitCompact = hasUsageLimit && stripWidth != null && stripWidth > 0
    && stripWidth < PANE_ACTIONS_MIN_PANE_WIDTH + headerExtraChrome + USAGE_LIMIT_CHIP_FULL_WIDTH;
  const resumeChipCompact = stripWidth != null && stripWidth > 0
    && stripWidth < PANE_ACTIONS_MIN_PANE_WIDTH + headerExtraChrome + RESUME_CHIP_FULL_WIDTH;

  // X8 supervision. Resolve the pane's active-surface ptyId → supervision
  // slice. The ⟳ badge itself is drawn by SurfaceTabs (it belongs to the header
  // strip's layout); what is left here is the resume pill's gate — a supervised
  // pane restarts itself, so it is never offered a manual resume.
  const supervision = useStore((s) =>
    activeSurfacePtyId ? s.supervisionByPtyId[activeSurfacePtyId] : undefined,
  );

  // X6 ②/③ resume pill. A pane recovered-this-boot that was running an agent
  // gets a resume offer. Clickable only once the pane is interactive (first PTY
  // data — EI6) so the paste can't land before the recovered pipe is writable.
  // X6 ③: the pill TYPES the command (no Enter) and assembles progressively —
  // click 1 restores the permission mode (Claude only), an optional click 2
  // appends the EXACT-session resume; the user presses Enter to run. With no
  // exact binding it opens the agent's session picker (Claude `--resume`, Codex
  // `resume`) rather than the newest conversation in the folder (#1946).
  const resumeHint = useStore((s) =>
    activeSurfacePtyId ? s.resumeHintByPtyId[activeSurfacePtyId] : undefined,
  );
  // The pane's agent is running right now (process truth, OSC 133, or a live
  // agent on its screen, #2408). A hint can outlive the resume it asked for
  // when the daemon outlives an app quit; the pill must not offer a resume
  // into that running agent.
  const resumeAgentLive = useStore((s) =>
    !!activeSurfacePtyId && recoveryAgentLive({
      agentAlive: s.agentAliveByPtyId[activeSurfacePtyId],
      commandRunning: s.commandRunningByPtyId[activeSurfacePtyId],
      agentOnScreen: s.resumeAgentOnScreenByPtyId[activeSurfacePtyId] === true,
    }),
  );
  const resumeBinding = useStore((s) =>
    activeSurfacePtyId ? s.resumeBindingByPtyId[activeSurfacePtyId] : undefined,
  );
  const resumePtyReady = useStore((s) =>
    activeSurfacePtyId ? !!s.ptyReadyByPtyId[activeSurfacePtyId] : false,
  );
  // A chat-v2 conversation that still owns this pane (not handed off) must not
  // be offered for resume in the anchor shell: that would put a second writer
  // on the same conversation. Asked only for panes that offer a resume.
  const chatV2Binding = usePaneChatV2Binding(activeSurfacePtyId || undefined, !!resumeBinding || !!resumeHint);
  const chatV2OwnsPane = !!chatV2Binding && chatV2Binding.status !== 'handed-off';
  // Automatic resume on app start: the terminal the pane draws, focused or not.
  useAutoResume(pane, workspace, splitShownTerminal(pane));
  // The persistent resume chip's "is this pane's agent busy?" gate — and the
  // store-wide `agentClockMs` decay-clock subscription it needs — lives in the
  // <ResumeInfoChipGate> leaf below, NOT here: Pane mounts that leaf only when a
  // resume binding is present, so a clock tick (bumped ~every 2 s by
  // useAgentActivityClock while any agent is active) re-renders just the tiny
  // gate, never the whole Pane body across every mounted pane.
  // Progressive-assembly stage: 0 = nothing typed; 1 = base command (permission
  // flag) typed, awaiting an optional second click to append the session resume.
  const [resumeStage, setResumeStage] = useState(0);
  // --dangerously-skip-permissions toggle for the recovery pill. Claude-only;
  // mirrors the persistent chip's toggle. #1916: this holds only the user's
  // explicit choice. Until they make one, the toggle follows the binding:
  // on only for an exact resume of a session recorded in bypassPermissions
  // mode (defaultResumeSkipPermissions), computed at render because the
  // binding can land after the hint.
  const [resumeSkipOverride, setResumeSkipOverride] = useState<boolean | undefined>(undefined);
  // The lost-folder Copy button's brief "Copied".
  const [resumeCopied, setResumeCopied] = useState(false);
  // Never carry a stale stage/toggle across panes or a re-offer.
  useEffect(() => {
    setResumeStage(0);
    setResumeSkipOverride(undefined);
  }, [activeSurfacePtyId, resumeHint]);

  const handleCloseSurface = useCallback((surfaceId: string) => {
    const surface = pane.surfaces.find((s) => s.id === surfaceId);
    if (surface?.ptyId) {
      window.electronAPI.pty.dispose(surface.ptyId);
    }
    // #1129 — a remote-terminal tab carries no ptyId, so the dispose above is
    // structurally blind to it. Closing the tab must also end the session
    // this desktop minted on the host (and with it the one-shot workspace row
    // derived from it); a tab merely viewing somebody else's session is left
    // alone by destroySurfaceRemoteSession itself.
    destroySurfaceRemoteSession(surface);
    closeSurface(pane.id, surfaceId);

    // 마지막 Surface가 닫히면 Pane도 자동 제거
    if (pane.surfaces.length <= 1) {
      closePane(pane.id);
    }
  }, [pane.id, pane.surfaces, closeSurface, closePane]);

  // The tab strip's X asks first, like the close-tab shortcut. A browser
  // panel closing itself (window.close) goes straight to handleCloseSurface.
  const handleCloseSurfaceFromTab = useCallback((surfaceId: string) => {
    useStore.getState().requestCloseTab({ workspaceId: workspace.id, paneId: pane.id, surfaceId });
  }, [workspace.id, pane.id]);

  return (
    <div
      ref={paneRootRef}
      className={composePaneClassName({ hasUnread, ringState, paneRingEnabled, flashing, completeBlink, finishedFill })}
      style={{
        // #949: dim level for the unread glow — consumed by .pane-ring-glow's
        // `opacity: var(--pane-glow-opacity, 0.6)`. Set unconditionally so a
        // glow that arrives without a re-render still reads the current value.
        ['--pane-glow-opacity' as string]: String(paneGlowOpacity),
        // Design-system cohesion: panes keep a QUIET hairline in both states —
        // focus is signaled by the amber underline on the tab strip (mock's
        // .pane.focused .pane-head treatment), not a loud full border box.
        // Longhand (not the `border` shorthand) so this can coexist with the
        // per-side borderTopWidth override below without React's "mixing
        // shorthand and non-shorthand" dev warning firing on re-render.
        borderStyle: 'solid',
        borderColor: isActive ? 'var(--bg-overlay)' : 'var(--border-soft)',
        // No TOP border: it sat redundantly under the 40px titlebar's own bottom
        // hairline (a double line) AND pushed the tab strip down 1px, so the
        // pane's bottom-hairline seam landed 1px below the deck tabs' — the
        // "the top line doesn't connect" report. Content now starts at the
        // column top, aligned with the deck. The attention ring keeps its other
        // three sides (its border-color override still applies).
        borderTopWidth: 0,
        borderRightWidth: 1,
        borderBottomWidth: 1,
        borderLeftWidth: 1,
      }}
      {...{
        // #645 — hit-test anchors for the pane drag. collectDropRects reads
        // both: the id to address the pane, the workspace to keep a drag
        // inside the tile it started in under multiview.
        'data-pane-root': pane.id,
        'data-pane-workspace': workspace.id,
        // Glass rounds a corner pane's own boxes (ui.css) only when it shows a
        // plain terminal: other surfaces paint their own corners, so the
        // column keeps its clip for them (selectGlassCornerSides).
        'data-corner': corners && isPlainTerminalPane(pane, splitMode, chatViewEnabled) ? corners : undefined,
      }}
      onClick={handleClick}
      data-onboarding-target="pane-area"
      data-wmux-pane-root
      {...tokenAttrs('accent', 'border')}
      data-derived="accentCursor"
    >
      <ErrorBoundary name="pane">
      {/* Plugin badges (B-1 ui.pane-decoration) — host-rendered data only */}
      <PaneDecorations paneId={pane.id} />
      {actionsMode === 'none' && isZoomed && !readOnly && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            useStore.getState().togglePaneZoom(pane.id);
          }}
          title={t('settings.prefix.toggleZoom')}
          aria-label={t('settings.prefix.toggleZoom')}
          style={{
            position: 'absolute',
            top: 4,
            right: PANE_CORNER_GUTTER,
            zIndex: 20,
            padding: '0 5px',
            height: 16,
            fontSize: 12,
            lineHeight: '16px',
            fontFamily: 'ui-monospace, monospace',
            color: 'var(--text-main)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid color-mix(in srgb, var(--text-main) 12%, transparent)',
            borderRadius: 3,
            cursor: 'pointer',
          }}
        >
          ⤡
        </button>
      )}
      {/* Issue #182 discoverability: an un-zoomed pane exposes a quiet maximize
          button (hover-revealed via .wmux-pane-maximize-btn in globals.css) so
          the zoom feature isn't keyboard-only. Clicking it zooms the pane; once
          zoomed, the always-visible ZOOM badge above takes over as the toggle. */}
      {actionsMode === 'none' && !isZoomed && !readOnly && (
        <button
          className="wmux-pane-maximize-btn"
          onClick={(e) => {
            e.stopPropagation();
            useStore.getState().togglePaneZoom(pane.id);
          }}
          title={t('settings.prefix.toggleZoom')}
          aria-label={t('settings.prefix.toggleZoom')}
          style={{
            position: 'absolute',
            top: 4,
            // The corner is unconditional now: the supervision badge that used
            // to own right:6 is laid out in the header strip (SurfaceTabs).
            right: PANE_CORNER_GUTTER,
            zIndex: 20,
            padding: '0 5px',
            height: 16,
            fontSize: 12,
            lineHeight: '16px',
            fontFamily: 'ui-monospace, monospace',
            color: 'var(--text-main)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid color-mix(in srgb, var(--text-main) 12%, transparent)',
            borderRadius: 3,
            cursor: 'pointer',
          }}
        >
          ⤢
        </button>
      )}
      {/* #645 — drop indicator. Drawn by the pane being hovered, not by the
          one being dragged, so it lands in the right coordinate space with no
          overlay layer. A file dragged in from outside outlines the pane that
          will take it the same way (useFileDrop). Steel accent (navigation), a thin edge line, no wash —
          DESIGN.md's two-accent grammar reserves amber for alive/attention. */}
      {dropIndicator && (
        <div
          data-pane-drop-indicator={dropIndicator}
          style={{
            position: 'absolute',
            zIndex: 30,
            pointerEvents: 'none',
            transition: 'all 120ms ease-out',
            ...(dropIndicator === 'swap'
              ? {
                  // A swap has no edge, so outline the whole pane instead.
                  inset: 0,
                  border: '2px solid var(--accent-blue)',
                }
              : dropIndicator === 'left' || dropIndicator === 'right'
                ? { backgroundColor: 'var(--accent-blue)', top: 0, bottom: 0, width: 2, [dropIndicator]: 0 }
                : { backgroundColor: 'var(--accent-blue)', left: 0, right: 0, height: 2, [dropIndicator]: 0 }),
          }}
        />
      )}

      {/* One header line split where the body is: the terminal strip over the
          terminal column, a seam continuing the body's separator, and the work
          strip over the work area. While the work area is expanded the
          terminal strip shrinks to its tabs and the ⋮ (a terminal tab click
          restores the split). */}
      <div
        ref={splitHeaderRef}
        data-pane-header
        className="flex min-w-0 shrink-0"
        style={{ '--wmux-split-term': 50, '--wmux-split-work': 50 } as React.CSSProperties}
      >
      <div
        ref={terminalStripRef}
        className="min-w-0"
        style={{ flex: !split ? '1 1 0px' : workExpanded ? '0 1 auto' : 'var(--wmux-split-term) 1 0px' }}
      >
      <SurfaceTabs
        surfaces={split ? splitTerminals : pane.surfaces}
        activeSurfaceId={stripActiveSurfaceId}
        tabAccent={!split || !workFocused}
        paneSurfaceCount={pane.surfaces.length}
        atPaneCorner={!split}
        ownStrip={split ? 'terminal' : undefined}
        workspace={workspace}
        paneId={pane.id}
        paneActive={isActive}
        actionsMode={actionsMode}
        usageLimitCompact={usageLimitCompact}
        // Persistent per-pane resume affordance — shown whenever this agent pane
        // carries a captured conversation binding but is NOT in the reboot-
        // recovery pill flow below (the pill takes precedence right after a
        // reboot). Reveals the conversation UUID and types the exact resume
        // command into this pane on 복구.
        resumeChip={resumeBinding && !resumeHint && activeSurfacePtyId && !chatV2OwnsPane ? (
          <ResumeInfoChipGate
            ptyId={activeSurfacePtyId}
            binding={resumeBinding}
            roleBinding={paneRoleBinding}
            role={paneRoleName}
            paneCwds={[
              pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.cwd,
              workspace.metadata?.cwd,
            ]}
            compact={resumeChipCompact}
            shell={pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.shell}
          />
        ) : null}
        onSelect={(surfaceId) => setActiveSurface(pane.id, surfaceId, workspace.id)}
        onClose={handleCloseSurfaceFromTab}
        onSplitHorizontal={handleSplitHorizontal}
        onSplitVertical={handleSplitVertical}
        onAddTerminal={handleAddTerminal}
        onAddBrowser={handleAddBrowser}
        onAddPrivateBrowser={handleAddPrivateBrowser}
        onAddRemote={handleAddRemote}
        onSplitHorizontalRemote={handleSplitRemoteHorizontal}
        onSplitVerticalRemote={handleSplitRemoteVertical}
      />
      </div>
      {split && (
        <>
          <div aria-hidden="true" className="w-px shrink-0 self-stretch bg-[var(--border-soft)]" />
          <WorkTabs
            surfaces={split.works}
            shownId={split.shownWorkId}
            paneActive={isActive}
            focused={workFocused}
            expanded={workExpanded}
            readOnly={readOnly}
            tailGap={paneHeaderTailGap({ clusterShown: paneClusterWidth({ mode: actionsMode }) > 0 })}
            style={{ flex: workExpanded ? '1 1 0px' : 'var(--wmux-split-work) 1 0px' }}
            onSelect={(surfaceId) => setActiveSurface(pane.id, surfaceId, workspace.id)}
            onClose={handleCloseSurfaceFromTab}
            onToggleExpanded={toggleWorkExpanded}
            workspaceId={workspace.id}
            paneId={pane.id}
          />
        </>
      )}
      </div>
      {/* A recovered pane whose last agent was one of the operator's custom
          agents: its session picker, opened in a new tab (CustomAgentResumePill). */}
      {!resumeHint && !supervision && activeSurfacePtyId && pane.activeSurfaceId && !chatV2OwnsPane && (
        <CustomAgentResumePill
          paneId={pane.id}
          workspaceId={workspace.id}
          surfaceId={pane.activeSurfaceId}
          ptyId={activeSurfacePtyId}
          cwd={pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.cwd || workspace.metadata?.cwd || undefined}
          shell={pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.shell || undefined}
        />
      )}
      {/* #1464 — the reboot-recovery resume pill gets its own row under the
          tab strip while the offer stands. It used to float over the pane
          top-left, covering the tab title and the first terminal row (the
          row it types the resume command into); the strip itself has no
          room for it on a narrow pane.
          The row is laid out from the moment the hint exists, NOT from
          resumePtyReady: it then takes its height before the recovered pane's
          first fit instead of shrinking the terminal (a resize, a SIGWINCH)
          once the pane is live. Only the button waits for readiness. */}
      {resumeHint && !resumeAgentLive && !supervision && activeSurfacePtyId && !chatV2OwnsPane && (() => {
        const ptyId = activeSurfacePtyId;
        const launcher = resumeHint; // slug doubles as the launcher stem ('claude'/'codex')
        const agentName = launcher.charAt(0).toUpperCase() + launcher.slice(1);
        // cwd-match guard (F7): `--resume <id>` is cwd-scoped, so only offer the
        // exact-session resume when the binding's origin cwd still matches the
        // pane's LIVE cwd. The daemon checks this at recovery, but the shell can
        // `cd` afterwards (OSC 7 updates surface.cwd) — re-validate here so a
        // post-recovery cd drops to the session picker (plan line 220, #1946).
        const normCwd = (p: string | undefined) => {
          // Lowercase ONLY a leading Windows drive letter — drive letters are
          // case-insensitive, but POSIX paths are fully case-sensitive, so a blanket
          // toLowerCase() would treat `/Foo` and `/foo` as equal and wrongly allow
          // `--resume` (CodeRabbit). Mirrors the daemon's normalizeCwd.
          let out = (p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
          if (/^[A-Za-z]:\//.test(out)) out = out[0].toLowerCase() + out.slice(1);
          return out;
        };
        // Candidates, not a single cwd (2026-07-21): surface.cwd goes stale
        // across `cd X; claude` one-liners (no prompt render → no OSC 7), which
        // wrongly downgraded a legitimate exact resume to the fallback. The
        // workspace's hook-reported agent cwd (metadata.cwd) is the second
        // candidate — same rationale as buildPaneResumeCommand (ResumeInfoChip).
        const paneCwdCandidates = [
          pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.cwd,
          workspace.metadata?.cwd,
        ];
        const cwdMatches = !!resumeBinding &&
          paneCwdCandidates.some((c) => !!c && normCwd(resumeBinding.cwd) === normCwd(c));
        // The binding must be for THIS launcher's agent. The pill's slug
        // (resumeHint) and the binding are surfaced independently, and the daemon
        // only fills lastDetectedAgent when empty — so a stale hint for one agent
        // could pair with a binding for another, typing `codex --resume <claude-id>`
        // (codex P2). Gate the exact-session path on an agent match too.
        // The conversation's folder is gone (a removed worktree, lostFolder):
        // the picker here cannot list it, so the row names it and offers its
        // exact line to copy. Nothing is typed (it runs only once the folder
        // is back).
        const { exactOk, lostFolder } = recoveryPillTarget(resumeBinding, launcher, cwdMatches);
        const sessionId = exactOk ? resumeBinding?.sessionId : undefined;
        const lostCommand = lostFolder && resumeBinding
          ? lostFolderResumeCommand(resumeBinding, lostFolderShell(
            window.electronAPI.platform,
            pane.surfaces.find((s) => s.id === pane.activeSurfaceId)?.shell,
          ), paneRoleBinding)
          : null;
        const lostNotice = lostFolder && resumeBinding
          ? (id: string) => t('resume.folderGone', { agent: agentName, id, cwd: resumeBinding.cwd })
          : null;
        const onCopyLost = (e: React.MouseEvent) => {
          e.stopPropagation();
          if (!lostCommand) return;
          void navigator.clipboard?.writeText(lostCommand).then(
            () => {
              setResumeCopied(true);
              window.setTimeout(() => setResumeCopied(false), 1200);
            },
            () => { /* clipboard blocked — the tooltip still shows the line */ },
          );
        };
        // #1916: the skip toggle and the permission flag (see the helper).
        const { canSkip, skipChecked, forceSkip, permFlag } = resolveRecoveryPillPermissions({
          launcher,
          sessionId,
          recordedMode: resumeBinding?.permissionMode,
          skipOverride: resumeSkipOverride,
        });
        // #1916: the folder the typed line will run in (the shell's tracked
        // cwd), so a stale recovered cwd is visible before the click.
        const runCwd = paneCwdCandidates[0] || '';

        // Paste WITHOUT a trailing \r. The user presses Enter to run — so bypass
        // is re-granted only by an explicit keystroke, never automatically (D6).
        // Resolves false when main refused the line: the pill then stays as it was.
        const type = (text: string): Promise<boolean> =>
          window.electronAPI.pty.writeLaunch(ptyId, text, false, 'human').then(
            (res: unknown) => {
              notePaneFenceResult(ptyId, res);
              return true;
            },
            (err: unknown) => {
              console.warn('[wmux:resume] the resume line was not typed', String(err));
              notePaneFenceError(ptyId, err);
              if (!toastPaneFenceRefusal(err)) toastFolderTrustLaunchRefusal(err);
              return false;
            },
          );
        const typeAndClear = (text: string): Promise<boolean> =>
          type(text).then((ok) => {
            if (ok) useStore.getState().clearResumeHint(ptyId);
            return ok;
          });

        // Assemble the exact string the next click types — with the role's
        // bound model re-asserted on the launcher-prefixed variants (mirrors the
        // chip and the input.send path). The permission-restore (click 1) /
        // exact-resume (click 2) staging and the D6 no-auto-submit contract are
        // unchanged; planRecoveryPillType only injects the model where
        // applyRoleBinding's gates allow it. Planned at render so the tooltip
        // can show the very line the click types (#1916).
        const plan = planRecoveryPillType({
          launcher,
          sessionId,
          permFlag,
          forceSkip,
          resumeStage,
          roleBinding: paneRoleBinding,
        });

        const onPrimary = (e: React.MouseEvent) => {
          e.stopPropagation();
          if (!resumePtyReady) return; // EI6: the recovered pipe is not writable yet
          if (!plan) return; // not resumable — pill shouldn't have shown (defensive)
          // The staged first click keeps the hint up; keep automatic resume
          // from appending a second line to what the pill typed.
          markResumePillUsed(ptyId);
          if (plan.rewritten) {
            // Audit trail — a role silently changed what this pill types. Logged
            // at the ACTION so it fires once per real rewrite, not every render.
            console.log('[wmux:role-binding] resume command rewritten', {
              role: paneRoleName,
              agent: launcher,
              after: plan.text,
            });
          }
          const typed = plan.clearHint ? typeAndClear(plan.text) : type(plan.text);
          if (plan.advanceStage) void typed.then((ok) => { if (ok) setResumeStage(1); });
        };

        // The two-stage progressive assembly only applies to the toggle-OFF
        // captured-mode path; with the toggle ON, one click types everything.
        // #1946: without an exact session the click opens the agent's session
        // picker, and the label says so instead of promising a resume.
        const primaryLabel = resumeStage === 1
          ? `+ ${t('resume.addSession')}`
          : sessionId
            ? `▶ ${t('resume.label', { agent: agentName })}`
            : `▶ ${t('resume.pickLabel', { agent: agentName })}`;
        // #1916: the tooltip names the line this click types and the folder it
        // runs in; the picker line also says why it opens a picker and carries
        // no bypass (#1946).
        const primaryTooltip = [
          resumeStage === 1 ? t('resume.addSessionTooltip') : sessionId ? t('resume.tooltip') : t('resume.pickTooltip'),
          plan ? t('resume.typesLine', { command: plan.text.trim() }) : '',
          runCwd ? t('resume.runsIn', { cwd: runCwd }) : '',
          !sessionId ? t('resume.pickerNote') : '',
        ].filter(Boolean).join('\n');

        return (
          <span
            onClick={(e) => e.stopPropagation()}
            style={{
              // Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/app/shell/TitleBar.tsx), MIT License, Copyright (c) 2026 Nick
              // A 40px chrome-module row in flow, so the terminal below gives up
              // the height instead of being drawn over. On a narrow pane the
              // checkbox label ellipsizes; the button never shrinks.
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexShrink: 0,
              height: 40,
              minWidth: 0,
              padding: '0 8px',
              overflow: 'hidden',
              backgroundColor: 'var(--bg-mantle)',
              borderBottom: '1px solid var(--border-soft)',
              boxSizing: 'border-box',
              fontSize: 10,
              fontFamily: 'ui-monospace, monospace',
              fontWeight: 600,
              letterSpacing: '0.04em',
            }}
          >
            {/* --dangerously-skip-permissions toggle (Claude only). Offered only
                for an exact resume, and on by default only when that session
                was recorded in bypassPermissions mode (#1916); the primary
                button types it onto the resume line when checked. */}
            {canSkip && (
              <label
                onClick={(e) => e.stopPropagation()}
                // The flag ellipsizes on a narrow pane; keep it readable on hover.
                title="--dangerously-skip-permissions"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                  fontWeight: 400,
                  color: 'var(--text-sub)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-soft)',
                  borderRadius: 6,
                  padding: '0 6px',
                  height: 24,
                  boxSizing: 'border-box',
                  minWidth: 0,
                  userSelect: 'none',
                }}
              >
                <input
                  type="checkbox"
                  checked={skipChecked}
                  // Locked after the staged first click: the base line is
                  // already typed, so the toggle can no longer change it.
                  disabled={resumeStage === 1}
                  onChange={(e) => setResumeSkipOverride(e.target.checked)}
                  style={{ accentColor: 'var(--accent-cursor)', cursor: 'pointer', margin: 0, flexShrink: 0 }}
                />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>--dangerously-skip-permissions</span>
              </label>
            )}
            {/* Button pill — DESIGN.md: amber never FILLS an area — neutral surface
                pill with a thin amber edge (accent as an outline, not a wash). */}
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                color: 'var(--text-main)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid color-mix(in srgb, var(--accent-cursor) 55%, transparent)',
                borderRadius: 6,
                height: 24,
                boxSizing: 'border-box',
                flexShrink: 0,
                overflow: 'hidden',
              }}
            >
            {lostFolder ? lostCommand && (
              <button
                onClick={onCopyLost}
                title={[t('resume.copyCommandTooltip'), t('resume.copiesLine', { command: lostCommand })].join('\n')}
                aria-label={t('resume.copyCommand')}
                style={{
                  padding: '1px 6px',
                  font: 'inherit',
                  color: 'inherit',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                {resumeCopied ? `✓ ${t('common.copied')}` : `⧉ ${t('resume.copyCommand')}`}
              </button>
            ) : <button
              onClick={onPrimary}
              disabled={!resumePtyReady}
              title={primaryTooltip}
              aria-label={primaryTooltip}
              style={{
                padding: '1px 6px',
                font: 'inherit',
                color: 'inherit',
                background: 'none',
                border: 'none',
                cursor: resumePtyReady ? 'pointer' : 'default',
                opacity: resumePtyReady ? 1 : 0.5,
              }}
            >
              {primaryLabel}
            </button>}
            <button
              onClick={(e) => {
                e.stopPropagation();
                useStore.getState().clearResumeHint(ptyId);
              }}
              title={t('resume.dismiss')}
              aria-label={t('resume.dismiss')}
              style={{
                padding: '1px 5px 1px 0',
                font: 'inherit',
                color: 'inherit',
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                opacity: 0.8,
              }}
            >
              ×
            </button>
            </span>
            {/* #1916: the folder the typed line runs in, so a stale recovered
                cwd is visible before the click. A path, so mono, muted
                metadata with no colour (DESIGN.md); it ellipsizes at the
                START so the folder name stays visible, full path on hover. */}
            {runCwd && !lostFolder && (
              <span
                data-resume-cwd
                title={t('resume.runsIn', { cwd: runCwd })}
                style={{
                  flex: '0 1 auto',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  direction: 'rtl',
                  textAlign: 'left',
                  fontWeight: 400,
                  letterSpacing: 0,
                  color: 'var(--text-muted)',
                }}
              >
                <bdi>{t('resume.inCwd', { cwd: runCwd })}</bdi>
              </span>
            )}
            {/* The lost folder's notice, in place of the run folder: muted
                metadata with no colour; the tooltip has the full UUID. */}
            {lostNotice && resumeBinding && (
              <span
                data-resume-lost-folder
                title={lostNotice(resumeBinding.sessionId)}
                style={{
                  flex: '0 1 auto',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontWeight: 400,
                  letterSpacing: 0,
                  color: 'var(--text-muted)',
                }}
              >
                {lostNotice(resumeBinding.sessionId.slice(0, 8))}
              </span>
            )}
          </span>
        );
      })()}
      {addRemoteModalOpen && (
        <AddRemotePaneModal
          onClose={() => setAddRemoteModalOpen(false)}
          onCreated={handleRemoteCreated}
          // Reading the ref during render is safe here: every handler that
          // opens the modal writes the ref before setAddRemoteModalOpen(true),
          // so by the render that mounts this it already names the flow — and
          // it stays put until handleRemoteCreated/onClose unmounts us.
          title={
            remoteSplitDirectionRef.current === 'horizontal' ? t('pane.splitRightRemote')
            : remoteSplitDirectionRef.current === 'vertical' ? t('pane.splitDownRemote')
            : undefined
          }
        />
      )}

      <SplitSurfaceView
        pane={pane}
        workspaceId={workspace.id}
        activeSurfaceId={pane.activeSurfaceId}
        isWorkspaceVisible={isWorkspaceVisible}
        isZoomHidden={isZoomHidden}
        onCloseSurface={handleCloseSurface}
        onPtyCreated={(surfaceId, ptyId) => {
          // Bind first so Terminal immediately sees a non-empty externalPtyId;
          // then move any staged dead-session resume offer onto the new id.
          updateSurfacePtyId(pane.id, surfaceId, ptyId);
          useStore.getState().completeDeadPaneRecovery(surfaceId, ptyId);
        }}
        emptyMessage={t('pane.empty')}
        split={split}
        bodyProps={bodyDropProps}
      />
      </ErrorBoundary>
    </div>
  );
}

/**
 * A terminal surface and, in Chat view, the chat it shows. Chat v2 lays its
 * view over the anchor terminal and makes the terminal inert, so keys typed
 * into the chat never reach the shell; the terminal-projection chat stays
 * inside Terminal. Choosing a view never creates a PTY.
 */
function TerminalSurface({ surface, paneId, chatViewEnabled, isActive, visible, isWorkspaceVisible, onPtyCreated, workspaceId }: {
  surface: PaneLeaf['surfaces'][number];
  paneId: string;
  chatViewEnabled: boolean;
  isActive: boolean;
  visible?: boolean;
  isWorkspaceVisible: boolean;
  onPtyCreated: (ptyId: string) => void;
  workspaceId: string;
}) {
  const view = useChatSurfaceView(surface.ptyId || undefined, chatViewEnabled, surface.viewMode);
  const chatV2 = view === 'chatv2';
  const shown = visible ?? isActive;
  // The covered terminal still renders its own search bar (above the chat) when
  // the global find chord fires in this pane; chat v2 has its own find.
  const coveredSearch = useStore((s) => chatV2 && isActive && s.searchBarVisible
    && s.workspaces.find((w) => w.id === workspaceId)?.activePaneId === paneId);
  useLayoutEffect(() => {
    if (coveredSearch) useStore.getState().setSearchBarVisible(false);
  }, [coveredSearch]);
  // The surface closed (or its PTY was replaced): forget its chat drafts and binding.
  // A split remounts the same surface, so only a PTY no surface holds any more is forgotten.
  const ptyId = surface.ptyId;
  useEffect(() => () => { if (ptyId) forgetChatV2PaneIfClosed(ptyId, useStore.getState()); }, [ptyId]);
  // A cold-parked mixed workspace: the terminal unmounts, its neighbours stay.
  const parked = useContext(TerminalsParkedContext);
  if (parked) return null;
  return (
    <>
      <div style={{ display: 'contents' }} inert={chatV2 || undefined}>
        <TerminalComponent
          chatView={view === 'projection'}
          ptyId={surface.ptyId || undefined}
          cwd={surface.cwd || undefined}
          isActive={isActive}
          visible={visible}
          isWorkspaceVisible={isWorkspaceVisible}
          onPtyCreated={onPtyCreated}
          scrollbackFile={surface.scrollbackFile}
          workspaceId={workspaceId}
          surfaceId={surface.id}
          pendingRecovery={surface.pendingRecovery}
        />
      </div>
      {chatV2 && shown && isWorkspaceVisible && surface.ptyId && <ChatV2Overlay ptyId={surface.ptyId} surfaceId={surface.id} cwd={surface.cwd} />}
      {view === 'terminal' && shown && isWorkspaceVisible && surface.ptyId && <ChatViewFirstAskCard ptyId={surface.ptyId} surfaceId={surface.id} />}
    </>
  );
}

/** The pane body's two columns while it holds both terminals and work
 *  surfaces. Computed by Pane, which also draws the matching header. */
export interface PaneSplit {
  terminals: Surface[];
  works: Surface[];
  shownTerminalId: string | undefined;
  shownWorkId: string | undefined;
  /** #2140 — the work area fills the pane; the terminal column is hidden. */
  expanded: boolean;
  terminalPanelId: string;
  workPanelId: string;
  onLayoutChange: (layout: Layout) => void;
}

/** Renders a pane's surfaces: stacked when they are all one kind, split into a
 *  terminal column and a work area when both kinds are present. Every body
 *  variant is `relative` and holds the tab-drag edge shields (#3547). */
export function SplitSurfaceView({
  pane,
  workspaceId,
  activeSurfaceId,
  isWorkspaceVisible,
  isZoomHidden,
  onCloseSurface,
  onPtyCreated,
  emptyMessage,
  split,
  bodyProps,
}: {
  pane: PaneLeaf;
  /** Owning workspace id — threaded through to TerminalComponent so PTY
   *  create uses the correct WMUX_WORKSPACE_ID env (Codex P1 2026-05-24). */
  workspaceId: string;
  activeSurfaceId: string;
  isWorkspaceVisible: boolean;
  isZoomHidden?: boolean;
  onCloseSurface: (id: string) => void;
  onPtyCreated: (surfaceId: string, ptyId: string) => void;
  emptyMessage: string;
  split: PaneSplit | null;
  /** Spread on the body's outer element, whichever one renders: it marks the
   *  body and takes a dragged tab on its edge bands (#3547). */
  bodyProps?: PaneBodyDropProps;
}) {
  const chatViewEnabled = useStore((s) => s.chatViewEnabled);
  const updateRemoteSurfaceTitle = useStore((s) => s.updateRemoteSurfaceTitle);
  const t = useT();
  // #2398 — the empty-leaf funnel's create for this leaf, keyed by leaf id.
  const leafCreate = useStore((s) => s.ptyCreateByKey?.[pane.id]);
  useClearRefusalWhenFilled(pane.id, pane.surfaces.length > 0, leafCreate?.state === 'createFailed');

  if (pane.surfaces.length === 0) {
    if (leafCreate?.state === 'createFailed') {
      // A refused create never fires again by itself: the reason, and Retry,
      // which runs the same request again (its seeds were used up by the first
      // attempt), or clears the refusal so the funnel creates once more.
      return (
        <div {...bodyProps} role="alert" className="flex-1 min-h-0 min-w-0 relative overflow-clip flex flex-col items-center justify-center gap-2 p-4 text-sm text-[var(--text-primary)]">
          <TabDragShields workspaceId={workspaceId} />
          <p className="text-center break-words">{t('terminal.createFailed')}</p>
          <p className="text-center break-words text-[var(--text-muted)]">{leafCreate.error}</p>
          <button type="button" onClick={() => { ptyLifecycle.retry(pane.id); }}
            className="rounded border border-[var(--border)] px-3 py-1">
            {t('terminal.retryCreate')}
          </button>
        </div>
      );
    }
    return (
      <div {...bodyProps} className="flex-1 min-h-0 min-w-0 relative overflow-clip flex items-center justify-center text-[var(--text-muted)] text-sm" {...tokenAttrs('textMuted', 'text')}>
        <TabDragShields workspaceId={workspaceId} />
        {emptyMessage}
      </div>
    );
  }

  // `shown` is the split's verdict for this surface's column; undefined in the
  // stacked layout, where the active tab alone is drawn.
  const renderSurface = (surface: PaneLeaf['surfaces'][number], shown?: boolean) => {
    const isActive = surface.id === activeSurfaceId;
    const drawn = shown ?? isActive;
    if (surface.surfaceType === 'editor') {
      return (
        <EditorPanel
          key={surface.id}
          filePath={surface.editorFilePath || ''}
          line={surface.editorLine}
          lineSeq={surface.editorLineSeq}
          isActive={drawn}
          surfaceId={surface.id}
        />
      );
    }
    if (surface.surfaceType === 'preview') {
      return (
        <PreviewPanel
          key={surface.id}
          filePath={surface.previewFilePath || ''}
          isActive={drawn}
          paneId={pane.id}
        />
      );
    }
    if (surface.surfaceType === 'board') {
      return <CompanyBoardPanel key={surface.id} workspaceId={workspaceId} isActive={drawn} visible={isWorkspaceVisible && !isZoomHidden} />;
    }
    if (surface.surfaceType === 'browser') {
      return (
        <BrowserPanel
          key={`${surface.id}:${surface.browserPartition || 'persist:wmux-default'}`}
          surfaceId={surface.id}
          workspaceId={workspaceId}
          initialUrl={surface.browserUrl || 'https://google.com'}
          partition={surface.browserPartition || 'persist:wmux-default'}
          isActive={isActive}
          visible={shown}
          isWorkspaceVisible={isWorkspaceVisible}
          isZoomHidden={isZoomHidden}
          onClose={() => onCloseSurface(surface.id)}
        />
      );
    }
    if (surface.surfaceType === 'diff') {
      // J2 — diff 서피스는 PTY 없음. F1: verifiedWorkspaceId는 태스크 owner(부모)
      // ws id(task.mission.* RPC가 owner 스코프). fan-out이 diff 서피스에 실어둔
      // diffOwnerWorkspaceId를 쓰고, 없으면(구 세션 등) 담고 있는 ws로 폴백.
      // diffRepoPath가 있으면 워크스페이스 diff(읽기 전용, 태스크 결합 없음).
      return (
        <DiffPanel
          key={surface.id}
          source={
            surface.diffRepoPath
              ? { kind: 'workspace', repoPath: surface.diffRepoPath }
              : { kind: 'task', taskId: surface.diffTaskId || '' }
          }
          isActive={drawn}
          focused={isActive}
          surfaceId={surface.id}
          verifiedWorkspaceId={surface.diffOwnerWorkspaceId || workspaceId}
        />
      );
    }
    if (surface.surfaceType === 'placeholder') {
      return (
        <SurfacePlaceholder
          key={surface.id}
          title={surface.title}
          isActive={drawn}
          surfaceId={surface.id}
        />
      );
    }
    if (surface.surfaceType === 'remote-terminal') {
      // #1086/#1091 — a remote session mirrored as an ordinary tab in a LOCAL
      // workspace's pane. No local PTY; it shares the terminal column.
      return (
        <RemotePaneSurface
          key={surface.id}
          hostId={surface.remoteHostId || ''}
          sessionId={surface.remoteSessionId || ''}
          surfaceId={surface.id}
          shell={surface.shell}
          cwd={surface.cwd}
          isActive={drawn}
          onTitleChange={updateRemoteSurfaceTitle}
          fixedFont={isShadowWorkspaceId(workspaceId)}
        />
      );
    }
    return (
      <TerminalSurface
        key={surface.id}
        surface={surface}
        paneId={pane.id}
        chatViewEnabled={chatViewEnabled}
        isActive={isActive}
        visible={shown}
        isWorkspaceVisible={isWorkspaceVisible}
        onPtyCreated={(ptyId) => onPtyCreated(surface.id, ptyId)}
        workspaceId={workspaceId}
      />
    );
  };

  if (!split) {
    return (
      <div {...bodyProps} className="flex-1 min-h-0 min-w-0 relative overflow-clip">
        {pane.surfaces.map((surface) => renderSurface(surface))}
        <TabDragShields workspaceId={workspaceId} />
      </div>
    );
  }

  // Terminal column | work area. Both sides stay visible at once; visibility
  // is decoupled from the pane's single activeSurfaceId (which only drives
  // focus), else focusing one side display:none'd the other (blank-pane bug).
  // While the work area is expanded the terminal column is only hidden: it
  // stays mounted and is treated like a background tab (no fit, so the PTY
  // keeps its size), and the widths come back unchanged.
  const { expanded } = split;
  return (
    <div {...bodyProps} className="flex-1 min-h-0 min-w-0 relative overflow-clip">
      <Group
        orientation="horizontal"
        className={`h-full w-full${expanded ? ' [&>[data-split-terminal]]:!hidden' : ''}`}
        resizeTargetMinimumSize={{ coarse: 37, fine: 16 }}
        onLayoutChange={split.onLayoutChange}
      >
        {/* Hidden through the Group's class while expanded: the library writes
            display:flex inline, so only an !important rule can override it. */}
        <Panel id={split.terminalPanelId} defaultSize={50} minSize={20} data-split-terminal="">
          <div className="h-full w-full min-h-0 min-w-0 relative overflow-clip">
            {split.terminals.map((surface) => renderSurface(surface, !expanded && surface.id === split.shownTerminalId))}
          </div>
        </Panel>

        <Separator
          disabled={expanded}
          className={`w-px bg-[var(--border-soft)] hover:bg-[var(--accent-blue)] transition-colors cursor-col-resize${expanded ? ' hidden' : ''}`}
        />

        <Panel id={split.workPanelId} defaultSize={50} minSize={20} data-split-work="">
          <div className="h-full w-full min-h-0 min-w-0 relative overflow-clip">
            {split.works.map((surface) => renderSurface(surface, surface.id === split.shownWorkId))}
          </div>
        </Panel>
      </Group>
      <TabDragShields workspaceId={workspaceId} />
    </div>
  );
}
