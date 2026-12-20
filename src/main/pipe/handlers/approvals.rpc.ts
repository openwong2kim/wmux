// ─── Approval prompts on a pane: who may type at them, and what a refused ───
// caller is told. The pane-input guards in input.rpc.ts read these helpers.

import type { DaemonClient } from '../../DaemonClient';
import { readFolderTrustScreen } from '../../../daemon/approvals/approvalKeystrokes';
import type { FolderTrustState } from '../../../daemon/folderTrustState';

/** The daemon's approval list, narrowed to what target resolution needs. */
export interface PendingApproval {
  id: string;
  sessionId: string;
  /** The pane's workspace, from the hook envelope. Absent = unclassifiable. */
  workspaceId?: string;
  kind?: string;
  createdAt?: number;
  question?: string;
  toolName?: string;
  /** Set when the agent's own server holds the decision (`native-rpc`). */
  native?: unknown;
}

/**
 * The newest pending record on a pane, or null.
 *
 * Used by the `terminal_send` BLOCK, where "newest" is good enough on purpose:
 * the block's question is "is this pane waiting on anything at all", and the
 * record it picks only supplies the wording of the refusal.
 */
export function pickPendingForPty(
  pending: readonly PendingApproval[],
  ptyId: string,
): PendingApproval | null {
  const mine = pending.filter((r) => r.sessionId === ptyId);
  if (mine.length === 0) return null;
  return mine.reduce((newest, r) => ((r.createdAt ?? 0) >= (newest.createdAt ?? 0) ? r : newest));
}

/** What a caller refused at an approval prompt is told to do instead. A paired
 *  phone lists every pending record; Fleet's approvals tab lists only Claude's
 *  plan dialogs (its Plan cards, see `isPlanRecord`), so only those name it. */
function humanAnswersIt(record: PendingApproval): string {
  const where =
    record.kind === 'terminal_prompt' && record.toolName === 'ExitPlanMode' && !record.native
      ? "in the pane, from its Plan card in Fleet's approvals tab, or from a paired phone"
      : 'in the pane or from a paired phone';
  return `A human answers it — ${where}. If you need it answered, tell your user; do not type at it.`;
}

// ─── Policy refusals go to a human; raw input follows live state ────────────────
//
// `terminal_send` / `terminal_send_key` are blocked on a pane holding an
// approval record: a keystroke there answers whatever happens to be on
// screen. When the OPERATOR'S POLICY refuses automated answers
// (autonomy off, approval pressing off), the answer is the operator's to give:
// the caller tells its user, and a human answers it. A refusal unlocks nothing.
//
// A record is not the only sign of an approval. A gate record expires when the
// gate defers to the agent's own dialog, and that dialog can be on screen with
// no record at all. So the raw-input guard also asks, at the moment of the
// write, whether the pane's workspace policy lets an automated caller answer
// approvals, and — only when it does not — whether an approval dialog is on
// the pane's screen right now. That is live state, not an event: when the
// human answers the dialog it leaves the screen and typing works again at once.

/** Whether a workspace's live policy lets an automated caller answer approvals. */
export type AnswerPolicy =
  | { allowed: true }
  | { allowed: false; reason: 'autonomy-off' | 'press-capability-off' | 'workspace-unknown' };

/**
 * The policy for a pane's workspace, from its stored (effective) autonomy
 * entry. No workspace, or no entry, reads as not allowed: the product default
 * is autonomy off, and a missing fact must never read as permission.
 */
export function answerPolicyFor(
  workspaceId: string | null,
  entry: { mode?: string; approvalPress?: boolean } | undefined,
): AnswerPolicy {
  if (!workspaceId) return { allowed: false, reason: 'workspace-unknown' };
  if (!entry?.mode || entry.mode === 'off') return { allowed: false, reason: 'autonomy-off' };
  if (entry.approvalPress !== true) return { allowed: false, reason: 'press-capability-off' };
  return { allowed: true };
}

export { approvalOnScreen } from '../../../daemon/approvals/approvalOnScreen';

/**
 * Is an agent's folder-trust dialog on this screen right now? Unlike an
 * approval, no workspace policy lets an automated caller answer it: whether an
 * agent may work in a folder is the person's decision. Same tail as above,
 * and the same verdicts as the daemon's (folderTrustState): a trust question
 * over choices cut too short to read is 'unknown', not 'clear'.
 */
export function folderTrustOnScreen(screenText: string): FolderTrustState {
  const onScreen = readFolderTrustScreen(screenText.split('\n').slice(-60));
  return onScreen === 'trust' ? 'trust' : onScreen === 'unreadable' ? 'unknown' : 'clear';
}

/** The refusal raw input gets while a folder-trust dialog is on screen. */
export function folderTrustGateMessage(op: string, ptyId: string): string {
  return `${op}: pane "${ptyId}" is on a folder-trust prompt; answer it in the pane.`;
}

/** The refusal a delivery gets while a folder-trust dialog is on screen: the
 *  dialog would take the pasted text and its Enter as its answer. */
export function folderTrustDeliveryMessage(ptyId: string): string {
  return (
    `delivery: pane "${ptyId}" is on a folder-trust prompt, which would take the text and its Enter as its answer, ` +
    "so it was not typed. Answer the prompt in the pane, or, when the owner setting is 'all', its task's orchestrator can send the keys there."
  );
}

/** The refusal when neither the renderer nor the daemon could say whether a folder-trust prompt is up,
 *  or the screen shows a trust question over choices too narrow to read. `read`: where the verdict
 *  came from, the screen text main had, or the daemon's read of the session's output for a pane with
 *  no terminal on screen (`parked`) or no screen read at all (`output`). `reason`: the daemon's tag for
 *  why its read could not decide, when it sent one. */
export function folderTrustUnknownMessage(op: string, ptyId: string, read: 'screen' | 'parked' | 'output' = 'screen', reason?: string): string {
  // A read cut at its deadline leaves the daemon's whole-ring parse running, and its verdict answers
  // the next request; any other 'unknown' from a whole read is kept until the pane prints or resizes,
  // so a timed retry does not change it.
  const next = reason === 'timeout'
    ? 'A retry in a few seconds may get past it; if this repeats, show the pane.'
    : 'If this repeats, show the pane, or wait until it prints again.';
  const why = reason ? ` (${reason})` : '';
  if (read === 'parked') {
    return `${op}: pane "${ptyId}" is not on screen (it is stashed, or its workspace was unloaded while hidden), and its screen could not be read whole from its output${why}, so a folder-trust prompt cannot be ruled out. ${next}`;
  }
  if (read === 'output') {
    return `${op}: pane "${ptyId}" gave no screen to read, and its screen could not be read whole from its output${why}, so a folder-trust prompt cannot be ruled out. ${next}`;
  }
  return `${op}: pane "${ptyId}" has no screen that reads whole (none was read, or a trust question's choices are cut too short), so a folder-trust prompt cannot be ruled out; retry once the pane is shown wide enough.`;
}

/** The refusal raw input gets when an approval is on screen and policy is off.
 *  No approval record backs this prompt, so it is in no approvals list: only
 *  the pane answers it. */
export function approvalGateMessage(op: string, ptyId: string, reason: string): string {
  return (
    `${op}: pane "${ptyId}" is showing an approval prompt, and this workspace's policy ` +
    `(${reason}) does not let an automated caller answer it — refusing raw input. ` +
    'A human answers it in the pane. If you need it answered, tell your user; do not type at it. ' +
    'ctrl+c and escape still stop the worker.'
  );
}

/**
 * Make a fragment of the RECORD safe to put inside an error string.
 *
 * `question` and `toolName` come from the worker's own screen and its hook
 * envelope — text an agent under test wrote — and this message is handed
 * straight to the BRAIN as a tool error, i.e. into its context. Unquoted and
 * unbounded, a question containing newlines and something shaped like an
 * instruction reads there as a line of its own rather than as data. So:
 * control characters (newlines included) collapse to spaces, the result is
 * length-capped, and the caller wraps it in quotes.
 */
export function safeRecordText(raw: string, max = 80): string {
  const flat = raw
    // eslint-disable-next-line no-control-regex -- matching them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The pending approval a `terminal_send` to this pane would be typing over, or
 * null.
 *
 * Every "cannot tell" answer is null — no daemon, a list that threw, no record.
 * wmux only holds a record for a prompt a HOOK reported, so a worker whose
 * hooks are not installed has none and must keep its typed path; and a guard
 * that refused writes because it could not reach the daemon would break every
 * ordinary send the moment the daemon hiccuped.
 */
export async function pendingApprovalOnPane(
  getDaemonClient: (() => DaemonClient | null) | undefined,
  ptyId: string,
): Promise<PendingApproval | null> {
  const dc = getDaemonClient?.();
  if (!dc?.isConnected) return null;
  try {
    const listed = (await dc.rpc('daemon.approvals.list', {})) as
      | { pending?: PendingApproval[] }
      | undefined;
    return pickPendingForPty(listed?.pending ?? [], ptyId);
  } catch {
    return null;
  }
}

/**
 * The refusal a blocked `terminal_send` gets. Says who answers the prompt.
 *
 * Both record fields are UNTRUSTED — a tool name off the hook envelope and a
 * question the worker's agent printed — and this string lands in the CALLER's
 * context. They go through `safeRecordText` and are quoted, so the worst a
 * hostile question can do is occupy 80 characters inside a pair of quotes on
 * one line.
 */
export function approvalBlockMessage(op: string, ptyId: string, record: PendingApproval): string {
  // The agent's own terminal dialog is a human's to answer; no automated
  // press reaches it (`answer-in-terminal`).
  if (record.kind === 'terminal_prompt') {
    const tool = safeRecordText(record.toolName ?? '', 40);
    return (
      `${op}: pane "${ptyId}" is showing the agent's own permission dialog` +
      `${tool ? ` for tool "${tool}"` : ''} — refusing to type at it. No tool presses it. ` +
      humanAnswersIt(record)
    );
  }
  const toolName = safeRecordText(record.toolName ?? '', 40);
  const question = safeRecordText(record.question ?? '');
  const what = toolName
    ? `a permission gate for tool "${toolName}"`
    : question
      ? `a question ("${question}")`
      : 'an approval prompt';
  return (
    `${op}: pane "${ptyId}" is waiting on ${what} — refusing to type at an approval prompt. ` +
    humanAnswersIt(record)
  );
}
