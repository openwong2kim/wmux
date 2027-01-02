// M2 — ApprovalRegistry: the daemon is the process of record for approvals.
//
// M1 made the daemon the hook authority: with the GUI closed a Claude Code
// `AskUserQuestion` PreToolUse still lands here as an `agent.awaiting_input`
// with the full envelope. This module turns that signal into a REQUEST a human
// can answer from somewhere that is not the desktop, and owns the one dangerous
// step that follows — putting a keystroke into somebody's terminal.
//
// ASCII flow:
//
//   Claude Code AskUserQuestion (PreToolUse)
//      │  wmux-bridge.mjs → daemon.hooks.signal
//      ▼
//   HookIngest.handle → decision 'emit', source 'hook'
//      │  noteHookAwaitingInput(...)          [dedup'd signals never get here]
//      ▼
//   ApprovalRegistry   ── create ──▶ approvals.json + 'create' event
//      ▲                                          │
//      │ resolve({id, decision, resolvedBy})      ▼
//   daemon.approvals.resolve / POST /api/approvals/:id     SSE 'approval'
//      │
//      ├─ CAS on (id, state==='pending')  ──▶ 'already-resolved' for the loser
//      ├─ keystroke map (claude only)     ──▶ 'unsupported-agent'
//      ├─ re-read the pane's screen       ──▶ 'prompt-gone' (and EXPIRE it)
//      └─ ONE keystroke into the PTY      ──▶ state 'resolved'
//
// Three rules carry all the safety:
//
//  1. HOOK-ONLY CREATION. A request exists only for `source:'hook'` +
//     `agent.awaiting_input` + `decision:'emit'`. Detector (regex) awaiting_input
//     creates nothing — that is the CommanderEventCoalescer bar (a regex match
//     is a suspicion, and this surface writes bytes), enforced here rather than
//     described in a prompt.
//
//     ONE EXCEPTION: `kind:'terminal_prompt'`, the agent's own terminal dialog
//     (Claude Code's "Do you want to proceed?"). It is created from the
//     PermissionRequest hook AND from a confirmed detector attention, and it
//     does not need the hook bar, because its ANSWER never trusts its origin:
//     a remote answer is honoured only from a capable web client, only as a
//     plain Yes/No option, and only after the live screen is re-read, re-parsed
//     and found to be the same active dialog (fingerprint), with the pane
//     unchanged between that read and the one-byte write (see
//     resolveTerminalPrompt). A record whose parse was not whole carries no
//     choices and can never be answered; `resolve` refuses it with
//     `answer-in-terminal` and writes nothing.
//  2. ONE MUTATION CHAIN. Every state change funnels through `this.chain`, so a
//     read-modify-write can never interleave with another one across the awaits
//     in resolve() (the screen re-read is seconds long). This is the
//     deckDecisionStore lesson: two concurrent resolvers both reading 'pending'
//     is how a human's answer gets lost, and it is a race you cannot test your
//     way out of after the fact.
//  3. NEVER BLIND BYTES. The state says 'pending', but the state is a memory of
//     something that was true when the hook fired. Before writing we re-read the
//     actual screen and refuse unless the thing the keystroke acts on is still
//     visible (see looksLikeApprovalPrompt — biased to refuse).

import crypto from 'node:crypto';
import { hasCriticalRisk } from '../../shared/criticalPatterns';
import {
  boundRecordText,
  isClaudeFamilyAgent,
  TERMINAL_PROMPT_COOLDOWN_MS,
  TERMINAL_PROMPT_SUMMARY_MAX,
  TERMINAL_PROMPT_TOOL_NAME_MAX,
} from './terminalPrompt';
import {
  decisionForChoiceLabel,
  dialogMatchesToolCall,
  mayBeDialogOf,
  normalizePromptText,
  parsePlanPrompt,
  parseTerminalPrompt,
  terminalPromptAnswerability,
  hasKnownDialog,
  mayEndIn,
  shownEnd,
  titleFromSubagent,
  titleSaysUnsandboxed,
  toolOfDialog,
  webSearchDetail,
  type ParsedTerminalPrompt,
  type PromptParseOpts,
} from './terminalPromptParse';
import { endsWithScreen } from '../tallLook';
import type { SessionToolUses } from '../transcript/agentToolUses';
import { commandOfToolInput, type PendingToolUse } from '../transcript/pendingToolUse';
import { screenShowsActiveDialog, screenShowsPermissionDialog } from '../transcript/chatScreenGate';
import { terminalPromptTextRisk } from '../push/approvalRisk';
import {
  encodeAnswerKey,
  keystrokesForAgent,
  looksLikeApprovalPrompt,
  questionOnScreen,
  type QuestionScreenProof,
} from './approvalKeystrokes';
import {
  formatScreenTail,
  loadApprovalState,
  saveApprovalState,
  sanitizeResolvedBy,
  trimHistory,
  type ApprovalPersistedState,
} from './approvalStore';
import type {
  ApprovalDecision,
  ApprovalEvent,
  ApprovalEventType,
  ApprovalExpiryReason,
  ApprovalHookSink,
  ApprovalListResult,
  ApprovalRegistryApi,
  ApprovalRequest,
  ApprovalResolveFailure,
  ApprovalResolveParams,
  ApprovalResolveResult,
  AnswerRefusalReason,
  DecisionAnswer,
  DecisionChannel,
  DecisionForm,
  NativeDecisionOutcome,
  NativeDecisionRef,
  NativeDecisionReply,
  TerminalPromptDetail,
  TerminalPromptNote,
} from './types';
import {
  DECISION_V2_WEB_ANSWER,
  NATIVE_ANSWER_TIMEOUT_MS,
  isNativeDecision,
  REMOTE_DECISION_V2_ANSWER,
  REMOTE_TERMINAL_PROMPT_ANSWER,
  REMOTE_TERMINAL_PROMPT_DECLINE,
  TERMINAL_PROMPT_DETAIL_MAX_BYTES,
  TERMINAL_PROMPT_WEB_ANSWER,
  TERMINAL_PROMPT_WEB_DECLINE,
} from './types';
import { MAX_QUESTION_CHARS, type QuestionShape } from './askUserQuestion';
import {
  answerLabels,
  answerListMatches,
  answersConfirmed,
  askAnswerSteps,
  askDeclinedOnScreen,
  askOtherMaxWidth,
  askPickerOnScreen,
  askPickerUntouchedRead,
  askScreenShape,
  askConfirmBaseline,
  askReviewOf,
  askScreenMeets,
  type AskConfirmBaseline,
  isFreeTextPlaceholder,
  parseAskPicker,
  readsAsCheckbox,
  type AskAnswer,
  type AskFormQuestion,
  type AskStep,
} from './askPicker';
import { showsScreenReaderKeyRow } from './screenReaderKeyRow';
import type { PhoneDecisionsConfig } from './decisionConfig';
import { boundDecisionForm, nativeV2Answer } from './decisionForm';
import { sanitizeNewPackages, type NewPackageNote } from './installPackageLookup';
import { deskPick, optionScope, ruleFromLabel, type DeskAnswer, type DeskDialogOption, type DeskDialogRead, type RuleSuggestion } from './deskAnswer';

/**
 * The inputs of a shell call that its dialog or its card show, or that change
 * nothing about what runs or where. A call with any other one is allowed from
 * a phone only while its dialog's title is on screen.
 */
const SHOWN_COMMAND_INPUTS: ReadonlySet<string> = new Set(['command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox']);

/**
 * questionOnScreen, for the dialog that is up. `match` only when the picker
 * Claude draws at the grid's bottom asks the record's question with its
 * options. A permission or plan dialog there instead: `absent`, whatever rows
 * its command or plan shows. Anything else under rows that read like the
 * question: `changed`.
 *
 * `cancel`: for the Esc of a deny, a picker read less strictly (a row under its
 * key hint, a cell of it unseen) is enough, as long as it is the last one drawn.
 */
function questionProof(rows: readonly string[], record: ApprovalRequest, cancel = false): QuestionScreenProof {
  const shown = questionOnScreen(rows, record);
  if (shown === 'unprovable' || shown === 'absent') return shown;
  // The picker first: a question may use a permission dialog's own words.
  const picker = parseAskPicker(rows);
  if (!picker && (parseTerminalPrompt(rows)?.active || parsePlanPrompt(rows)?.active)) return 'absent';
  // A question one key cannot answer can only be cancelled (`needs-v2`).
  if (shown === 'match' && !picker && (cancel || record.questionShape) && questionDrawnLast(rows, record)) return 'match';
  if (shown !== 'match' || picker?.view !== 'question') return 'changed';
  const same = picker.question.replace(/\s+/g, '').startsWith(askedText(record))
    && (record.choices ?? []).every((c) => picker.options.some((o) => o.key === c.key));
  return same ? 'match' : 'changed';
}

/** The record's question, which may be cut for the card, without the spaces a pane wraps it at. */
function askedText(record: ApprovalRequest): string {
  return (record.question ?? '').replace(/…$/, '').replace(/\s+/g, '');
}

const OPTION_KEY = /^\s*(?:❯\s*)?(\d{1,2})\.\s/;
const FREE_TEXT_OPTION = /^\s*(?:❯\s*)?\d{1,2}\.\s+(?:\[[^\]]*\]\s*)?Type something(?:\.| else)?\s*$/;
/** A row that starts as the picker's key hint does. */
const PICKER_HINT = /^\s*(?:enter to (?:select|submit|confirm) · |↑\/↓ to navigate · |←\/→ to switch · |space to toggle · |esc to cancel\s*$)/i;
/** Under the free-text row: a multi-select's Submit row, the rule, the chat row, then the hint. */
const HINT_WITHIN_ROWS = 4;
/** The picker's top rule, some of it perhaps unseen. */
const PICKER_RULE = /^(?=(?: *─){10})[─ ]+$/;
/** The picker's tab bar or `Ask` header. */
const PICKER_HEAD = /^(?:←? *[☐☒] | {2}Ask(?: · | {2}))/;

/**
 * Are the question and its options the last ones on the grid? The free-text row,
 * not behind the gutter of a shown command, has the picker's key hint close
 * under it and no row that starts another list of options; above option 1, up to
 * the picker's header, is the record's whole question and nothing else.
 */
function questionDrawnLast(rows: readonly string[], record: ApprovalRequest): boolean {
  let at = rows.length - 1;
  while (at >= 0 && !FREE_TEXT_OPTION.test(rows[at]!)) at--;
  let first = at;
  while (first >= 0 && OPTION_KEY.exec(rows[first]!)?.[1] !== '1') first--;
  if (first < 0) return false;
  const last = Number(OPTION_KEY.exec(rows[at]!)![1]);
  const below = rows.slice(at + 1);
  if (last <= (record.choices?.length ?? 0)
    || below.some((row) => Number(OPTION_KEY.exec(row)?.[1] ?? Infinity) <= last)
    || !below.filter((row) => row.trim()).slice(0, HINT_WITHIN_ROWS).some((row) => PICKER_HINT.test(row))) return false;
  let start = first;
  while (start > 0 && !PICKER_RULE.test(rows[start - 1]!)) start--;
  let question = rows.slice(start, first);
  // Under the rule comes the header, then a blank row. With the rule off the
  // screen, the first row may be either: only one that looks like a header is.
  if (start > 0 || PICKER_HEAD.test(question[0] ?? '')) question = question.slice(Math.max(1, question.findIndex((row) => !row.trim())));
  const drawn = question.map((row) => row.replace(/^\s*│/, '')).join('').replace(/\s+/g, '').replace(/…$/, '');
  const asked = askedText(record);
  // A card's question is cut at MAX_QUESTION_CHARS.
  return (record.question ?? '').length >= MAX_QUESTION_CHARS ? drawn.startsWith(asked) : drawn === asked;
}

/** The pane's state at one instant: output bytes, key-carrying input, the PTY incarnation. */
export interface PromptScreenMark {
  bytes: number;
  /** The ring's geometryGeneration: a resize moves rows before the agent has drawn a byte. */
  geometry?: number;
  keyInputRevision: number;
  incarnation: string | null;
}

/**
 * The pane's state now, against the read a key is about to be typed over:
 * `moved` (another PTY incarnation, or a key typed since the read), `retry`
 * (only output or a resize since: read again before writing), or `same`. Checked in the
 * same synchronous block as the write.
 */
export function markSince(now: PromptScreenMark | null, revision: number, incarnation: string | null, read: PromptScreenMark): 'moved' | 'retry' | 'same' {
  if (!now || (now.incarnation ?? '') !== (incarnation ?? '') || now.keyInputRevision !== revision) return 'moved';
  return redrawn(now, read) ? 'retry' : 'same';
}

/** Output or a resize since the read: what it saw may be somewhere else now. */
const redrawn = (now: PromptScreenMark, read: PromptScreenMark): boolean => now.bytes !== read.bytes || now.geometry !== read.geometry;

/**
 * After the key that may close an AskUserQuestion picker: does the screen
 * confirm the answer within ASK_CONFIRM_WAIT_MS? Another PTY incarnation is a
 * no; a failed read is looked at again until the window ends; one more look
 * after the window, then no.
 */
export async function awaitAnswerConfirmed(opts: {
  read: () => Promise<{ rows: readonly string[]; mark: PromptScreenMark } | null>;
  baseline: AskConfirmBaseline;
  questions: readonly AskFormQuestion[];
  answers: readonly AskAnswer[];
  incarnation: string;
  now: () => number;
  delay: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const until = opts.now() + ASK_CONFIRM_WAIT_MS;
  let lastLook = false;
  for (;;) {
    const screen = await opts.read();
    // A key typed after the answer does not change what the screen shows of it.
    if (screen && (screen.mark.incarnation ?? '') !== opts.incarnation) return false;
    if (screen && answersConfirmed(screen.rows, opts.baseline, opts.questions, opts.answers)) return true;
    if (lastLook) return false;
    if (opts.now() >= until) lastLook = true;
    await opts.delay(STEP_POLL_MS);
  }
}

/** No remote answer to a `terminal_prompt` this soon after it appeared (reflex / script guard). */
export const TERMINAL_PROMPT_MIN_ANSWER_AGE_MS = 1_500;
/** Dialog reads kept for desk answers (see dialogReads): far more than ever pend at once. */
const DIALOG_READS_MAX = 256;
/** How long after a dialog key at the desk a dismissed question's record is looked for (see noteDialogKey). */
export const QUESTION_DISMISS_CHECK_MS = 2_000;
/** Renders an answer may take when the pane keeps moving under it. */
export const TERMINAL_PROMPT_ANSWER_ATTEMPTS = 2;
/** Creation-time screen reads (the hook can land before the dialog is drawn), and the gap between them. */
export const TERMINAL_PROMPT_CREATE_READS = 3;
export const TERMINAL_PROMPT_CREATE_READ_GAP_MS = 400;
/**
 * A record created without a whole parse gets this many later looks, this far
 * apart: the PermissionRequest hook can land well before the dialog is drawn,
 * and a first read that missed it must not leave the whole episode
 * unanswerable.
 */
export const TERMINAL_PROMPT_UPGRADE_READS = 2;
export const TERMINAL_PROMPT_UPGRADE_GAP_MS = 1_500;
/** Most pending native decisions one pane may hold at once. */
export const NATIVE_DECISIONS_PER_SESSION_MAX = 16;
/**
 * Expiry reasons inferred from the pane's SCREEN or keys. A `native-rpc`
 * record is settled by the agent's own server, so none of these may touch it:
 * a key in an OpenCode pane or a cleared Claude-style dialog says nothing
 * about a request the agent is still holding.
 */
const SCREEN_INFERRED_EXPIRY: ReadonlySet<ApprovalExpiryReason> = new Set<ApprovalExpiryReason>([
  'answered-locally',
  'screen-cleared',
  'prompt-submitted',
  'prompt-gone',
]);
const isNative = (r: ApprovalRequest): boolean => isNativeDecision(r);
/** How long a settled native request is remembered, so a late re-notify cannot resurrect its card. */
const NATIVE_SETTLED_MEMORY_MS = 10 * 60_000;
const NATIVE_SETTLED_MEMORY_MAX = 1024;
/** Grid rows whose shape is logged when a questions answer finds no readable picker. */
const ASK_SHAPE_LOG_ROWS = 24;
/**
 * One agent request's identity. Codex request ids are small integers that
 * every pane on an account server shares and that restart at 0 with it, so a
 * Codex key also names the relay (its incarnation) and the thread. An OpenCode
 * ref carries neither and keeps its `adapter|requestId` key.
 */
const nativeKey = (native: NativeDecisionRef): string => `${native.adapter}|${native.requestId}`
  + (native.relayId !== undefined ? `|r:${native.relayId}` : '')
  + (native.threadId !== undefined ? `|t:${native.threadId}` : '');
/** What a device's decline of a `viewOnly` permission answers. */
const VIEW_ONLY_FORM: DecisionForm = { v: 1, kind: 'permission', actions: [{ id: 'deny', label: 'No' }] };
/**
 * The stepwise driver (feedback on the plan dialog): the longest one step
 * waits for the screen to show what its key should have drawn, how often it
 * looks, and the bounds on one whole answer.
 */
export const STEP_RENDER_WAIT_MS = 1_500;
export const STEP_POLL_MS = 100;
export const STEP_TOTAL_MS = 20_000;
export const STEP_MAX_KEYS = 40;
/** Extra render wait per 100 columns of pasted text. */
export const STEP_RENDER_WAIT_PER_100_MS = 200;
/** The feedback width allowed when the pane's width is unknown (measured to fit at 100x40). */
export const PLAN_FEEDBACK_FALLBACK_WIDTH = 300;
/**
 * After an AskUserQuestion answer's last key: how long the driver waits for
 * the screen to confirm it (see answersConfirmed) before calling it uncertain.
 */
export const ASK_CONFIRM_WAIT_MS = 5_000;

/**
 * Columns a text takes on screen: 2 for a wide (East Asian / emoji) code
 * point, 1 otherwise. An approximation that errs wide.
 */
export function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += (ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1;
  return width;
}

/**
 * The widest feedback the plan dialog's field can show whole on a
 * `cols`x`rows` pane, so the driver can read it back before Enter: the
 * field's rows (the grid less the question, options, hint and footer) times
 * its width (the grid less the option indent). Capped by the answer limit.
 */
export function planFeedbackMaxWidth(cols: number | undefined, rows: number | undefined): number {
  if (!cols || !rows) return PLAN_FEEDBACK_FALLBACK_WIDTH;
  return Math.min(2000, Math.max(0, cols - 12) * Math.max(0, rows - 14));
}

/**
 * Text that can go inside one bracketed paste and stay text: no C0 control
 * (ESC, CR and LF included), no DEL, no C1 control, no Unicode line or
 * paragraph separator.
 */
export function isPasteSafeText(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- refusing them is the point
  return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text);
}
/** The ExitPlanMode dialog's form actions. */
export const PLAN_ACTION_APPROVE = 'approve-manual';
export const PLAN_ACTION_FEEDBACK = 'feedback';
/** Quiet time after a key/click before an overtaken record is refreshed. */
export const TERMINAL_PROMPT_REFRESH_SETTLE_MS = 600;
/** At most one refresh per record this often: key auto-repeat must not flood SSE. */
export const TERMINAL_PROMPT_REFRESH_MIN_GAP_MS = 2_000;

/** One screen read (ApprovalRegistryDeps.readPromptScreen). */
interface PromptScreen { rows: readonly string[]; mark: PromptScreenMark; cols?: number; unknown?: readonly string[] }

/** What a dialog is parsed with: a read that could not see every cell must say so. */
const parseOptsOf = (screen: PromptScreen): PromptParseOpts => ({
  ...(screen.cols ? { cols: screen.cols } : {}),
  ...(screen.unknown ? { unknown: screen.unknown } : {}),
});

/** A screen read, parsed: the active dialog and the pane's state at the read. */
interface DialogRead {
  parsed: ParsedTerminalPrompt;
  mark: PromptScreenMark;
  /** The grid's width and height at the read, when known. */
  cols?: number;
  height?: number;
  /**
   * When the read began: the ring is captured before the render's first
   * await, so this is when the screen showed what was parsed, however long
   * the render then queued.
   */
  readAt?: number;
  /**
   * `parsed` is the whole dialog, read on a taller screen (wholeDialog), and
   * this is the part the pane shows. All else is the pane's.
   */
  shown?: ParsedTerminalPrompt;
}

/** The tool call a dialog is bound to (transcript, or the PermissionRequest hook). */
interface ToolCallBinding {
  /** The transcript `tool_use` id; absent for a hook binding. */
  id?: string;
  /** The subagent whose call it is (the hook's `agent_id`); `id` is then from its own transcript. */
  agentId?: string;
  name: string;
  input: Record<string, unknown>;
  /** Transcript bindings: unanswered `tool_use` blocks in the window (see PendingToolUse). */
  unanswered?: number;
  /** Hook bindings: the hook's `prompt_id`, an extra discriminator. */
  promptId?: string;
  /** A note's own input with no evidence behind it: summary and label only. */
  unbindable?: boolean;
  /** Everybody else's waiting calls, where one of them could be the dialog's; null when not all are known. */
  rivals?: readonly PendingToolUse[] | null;
}

/** JSON with object keys sorted, so the same input hashes the same from any source. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A tool call as its dialog draws it (dialogMatchesToolCall), with its WHOLE
 * command; null for one that binds nothing. `description` is the dialog's second
 * field: a shell call's (Bash, PowerShell) description, a WebFetch call's prompt,
 * a WebSearch call's domain filter as its box draws it (null: a shape not
 * measured). `unsandboxed`: only a call that asked to run outside the sandbox
 * may bind a dialog titled `(unsandboxed)`.
 */
function dialogCallOf(name: string, input: Record<string, unknown>): { name: string; command: string; description?: string; unsandboxed?: true } | null {
  const command = commandOfToolInput(name, input);
  const detail = name === 'WebSearch' ? webSearchDetail(input) : input[name === 'WebFetch' ? 'prompt' : 'description'];
  if (!command || detail === null) return null;
  return {
    name,
    command,
    ...(typeof detail === 'string' && detail ? { description: detail } : {}),
    ...(input['dangerouslyDisableSandbox'] === true ? { unsandboxed: true as const } : {}),
  };
}

/** sha256 (hex) of a tool call's WHOLE input — every field, untruncated. */
function toolInputHash(input: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalJson(input)).digest('hex');
}

/**
 * A dialog's fingerprint bound to one tool call instance — its `tool_use` id
 * AND a hash of its whole input, so a command longer than anything the
 * screen or the record shows is still covered in full — and to the pane's
 * input epoch (the fence revision it was read at). A key or click since the
 * phone's read therefore always shows up as a different fingerprint: the
 * refreshed record the phone must re-confirm.
 */
function bindFingerprint(
  screen: string,
  toolUseId: string | undefined,
  keyRevision: number | undefined,
  inputHash: string | undefined,
): string {
  return crypto
    .createHash('sha256')
    .update(`${screen}|${toolUseId ?? ''}|${keyRevision ?? ''}|${inputHash ?? ''}`)
    .digest('hex')
    .slice(0, screen.length);
}

/**
 * What a `terminal_prompt` record was minted from, kept on EVERY such record
 * (answerable or not) under a Symbol key: it lives exactly as long as the
 * record in daemon memory and never reaches JSON — approvals.json, the pipe
 * RPC, SSE and the push payload all serialize without it. A daemon restart
 * expires every pending record, so nothing is lost with it.
 */
const IDENTITY: unique symbol = Symbol('terminal-prompt-identity');
/** Stands for the id of a subagent that is not known; no `agent_id` is this. */
const SOME_AGENT = '*';
interface TerminalPromptIdentity {
  /** The screen hash of the dialog read at creation; absent when none was read. */
  screenFp?: string;
  /** The fingerprint of the part the pane showed, when the dialog was read whole on a taller screen. */
  shownFp?: string;
  /** The pane at the instant the record was minted (the read, else the mint). */
  mark?: { keyInputRevision: number; incarnation: string | null };
  /**
   * The tool call the record was bound to, with its whole input's hash: by
   * its transcript id, or (no id) by the PermissionRequest hook's evidence.
   * `agentId`: a subagent's call, its id from that subagent's transcript.
   */
  call?: { id?: string; agentId?: string; name: string; command: string; description?: string; unsandboxed?: true; inputHash: string; promptId?: string; inputKeys?: string[] };
  /** The subagent whose PermissionRequest raised the record, bound or not; SOME_AGENT when only its title says so. */
  askedBy?: string;
  /** The `seq` of the PermissionRequest its dialog was bound with. */
  evidence?: number;
  /** The dialog read at creation spelled exactly that call's command. */
  matched: boolean;
  /** Matched with its top scrolled off (see buildTerminalPrompt). */
  topCut: boolean;
  /**
   * The rule the bound call's PermissionRequest hook offered
   * (TerminalPromptNote.ruleSuggestion). Display-only (savedRule).
   */
  ruleSuggestion?: RuleSuggestion;
}
type WithIdentity = ApprovalRequest & { [IDENTITY]?: TerminalPromptIdentity };
const identityOf = (r: ApprovalRequest): TerminalPromptIdentity | undefined => (r as WithIdentity)[IDENTITY];

/** A resolve from a paired PC: it carries one of the REMOTE_* markers. */
function remoteMarked(params: ApprovalResolveParams): boolean {
  return params.terminalPromptAnswer === REMOTE_TERMINAL_PROMPT_ANSWER
    || params.terminalPromptDecline === REMOTE_TERMINAL_PROMPT_DECLINE
    || params.decisionV2Answer === REMOTE_DECISION_V2_ANSWER;
}

/**
 * What an approval from a paired PC decides on, for a pending
 * `terminal_prompt` record (a2aRemote/remoteApproval.ts). `call` is the bound
 * call's tool and whole command: the caller redacts and caps it before any of
 * it leaves this PC.
 */
export interface RemoteApprovalRecordFacts {
  id: string;
  sessionId: string;
  agent: string;
  toolName?: string;
  /** A key was already written for it, or a stepwise answer started. */
  answered: boolean;
  native: boolean;
  toolUseId?: string;
  promptFingerprint?: string;
  formFingerprint?: string;
  keyRevisionAtCreate?: number;
  risk?: 'critical';
  autoDenyAt?: string;
  /** The plain Yes this record offers, when it offers one. */
  yesKey?: string;
  /** A plan dialog answered by fenced keys (`form.kind: 'plan'`, channel `fenced-keys`). */
  fencedPlan: boolean;
  /** Bound at creation: the dialog spelled the call (TerminalPromptIdentity.matched). */
  matched: boolean;
  /** The bound call: its tool, whole command, and the keys of its whole input (undefined: not known). */
  call?: { name: string; command: string; inputKeys?: string[] };
}

/**
 * The PermissionRequest hook's word that a call is waiting on its dialog: the
 * call's tool and whole input (and its hash), the hook's `prompt_id`, and the
 * pane's key revision / PTY incarnation when it arrived. Kept per pane from
 * the hook until the pane's records are swept; two at once means two calls
 * waiting, and then none of them proves anything.
 */
interface PermissionEvidence {
  name: string;
  input: Record<string, unknown>;
  inputHash: string;
  promptId?: string;
  /** The subagent that asks (TerminalPromptNote.agentId); absent for the lead. */
  agentId?: string;
  mark: { keyInputRevision: number; incarnation: string | null } | null;
  /** When the hook arrived (registry clock). */
  at: number;
  /** Counts up over all requests. */
  seq: number;
  /** See TerminalPromptNote.ruleSuggestion. */
  ruleSuggestion?: RuleSuggestion;
}

/**
 * The waiting calls of everybody but one: the lead's, every subagent's, and the
 * others of that one itself. Null when they are not all known.
 */
function rivalsOf(uses: SessionToolUses, agentId: string | undefined, callId: string | undefined): readonly PendingToolUse[] | null {
  if (uses.lead === 'unreadable' || uses.agents === 'unreadable') return null;
  const all: PendingToolUse[] = uses.lead.waiting.filter((c) => agentId !== undefined || c.id !== callId);
  for (const [id, calls] of uses.agents) {
    if (calls === 'unreadable') return null;
    all.push(...calls.waiting.filter((c) => id !== agentId || c.id !== callId));
  }
  return all;
}

/**
 * Can this dialog be nobody's but the bound call's? A title gives a subagent's
 * name or type at most, which two may share, and the hook of another call may be
 * late or lost. So every other waiting call must be proven not to fit, which
 * without the title none is (mayBeDialogOf). `undefined`: the lead's, under its title.
 *
 * For a dialog read on a taller screen the pane itself shows only the end, and the
 * key goes to the pane: some of the call's own command must be seen there, and no
 * other waiting call may end in the same rows.
 */
function nobodyElseFits({ parsed, shown }: Pick<DialogRead, 'parsed' | 'shown'>, command: string, rivals: readonly PendingToolUse[] | null | undefined): boolean {
  if (shown) {
    const end = shownEnd(shown, command);
    if (!end || !rivals || rivals.some((c) => mayEndIn(shown, end, c.name, c.input))) return false;
  }
  return rivals === undefined || (rivals !== null && !rivals.some((c) => mayBeDialogOf(parsed, c.name, c.input)));
}

/** Is this the call a PermissionRequest was for, by its tool and whole input? */
const sameRequest = (call: PendingToolUse, e: PermissionEvidence): boolean => call.name === e.name && toolInputHash(call.input) === e.inputHash;

/**
 * The call a subagent's PermissionRequest names: the one call waiting in that
 * subagent's own transcript with the hook's tool and whole input, by its id. A
 * transcript without it, or one that cannot be read, binds nothing. Only where
 * there is no such transcript at all is the call the hook's alone (no id), which
 * binds under a title that names its tool.
 */
function agentBinding(evidence: PermissionEvidence, agentId: string, uses: SessionToolUses | null): ToolCallBinding {
  const own = !uses || uses.agents === 'unreadable' ? 'unreadable' : uses.agents.get(agentId);
  const same = own === undefined || own === 'unreadable' ? [] : own.waiting.filter((c) => sameRequest(c, evidence));
  const id = same.length === 1 ? same[0]!.id : undefined;
  return {
    name: evidence.name,
    input: evidence.input,
    agentId,
    ...(evidence.promptId ? { promptId: evidence.promptId } : {}),
    ...(own === undefined ? {} : id !== undefined ? { id } : { unbindable: true }),
    rivals: uses ? rivalsOf(uses, agentId, id) : null,
  };
}

/** How often a dialog is drawn taller for a card before it is taken for one that does not come out whole. */
const TALL_LOOKS_MAX = 3;
/** A card whose dialog was not read whole yet tries again after this long, and after some tries after the longer time. */
const TALL_RETRY_MS = 5_000;
const TALL_RETRY_SLOW_MS = 30_000;
const TALL_TRIES_OFTEN = 5;
/** How often it asks whether the pane is calm. */
const TALL_POLL_MS = 1_000;
/** A request younger than this may not have its dialog drawn yet. */
const REQUEST_DRAWN_MS = 5_000;

/** One line of log-safe text: control characters gone, capped. */
function logText(raw: string | undefined, max = 160): string {
  // eslint-disable-next-line no-control-regex -- stripping them is the point
  const flat = (raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Copy a record for handing OUT (list results, event payloads). A spread alone
 * is not enough now that `options` is an array: a shallow copy would share it,
 * and a consumer that sorted or pushed to the options it got from `list()`
 * would be editing registry state through the back door.
 */
function copyRequest(r: ApprovalRequest): ApprovalRequest {
  return {
    ...r,
    ...(r.options ? { options: [...r.options] } : {}),
    ...(r.choices ? { choices: r.choices.map((c) => ({ ...c })) } : {}),
    ...(r.native ? { native: { ...r.native } } : {}),
    ...(r.form ? { form: structuredClone(r.form) } : {}),
    ...(r.step ? { step: { ...r.step } } : {}),
    ...(r.answerDigest ? { answerDigest: { ...r.answerDigest } } : {}),
    ...(r.newPackages ? { newPackages: r.newPackages.map((p) => ({ ...p })) } : {}),
  };
}

/** How far a re-read countdown may land from the deadline a replaced record showed and still be the same one. */
export const AUTO_DENY_JITTER_MS = 5_000;

/**
 * A record replacing another for the same dialog (the same `dialogKey`: screen
 * hash and bound call) keeps the auto-deny deadline the phone was already
 * shown: each read lands up to a second apart (the screen shows whole
 * seconds), and a deadline that moved on every refresh would make the card's
 * countdown jump. A read more than AUTO_DENY_JITTER_MS off is another
 * countdown and keeps its own value.
 */
function keepAutoDenyAt(fresh: ApprovalRequest, previous: ApprovalRequest): void {
  if (!fresh.autoDenyAt || !previous.autoDenyAt || fresh.dialogKey !== previous.dialogKey) return;
  if (Math.abs(Date.parse(fresh.autoDenyAt) - Date.parse(previous.autoDenyAt)) <= AUTO_DENY_JITTER_MS) {
    fresh.autoDenyAt = previous.autoDenyAt;
  }
}

/** Cap on `localAnswer` (an option label; labels are capped far below this). */
const LOCAL_ANSWER_MAX = 200;

/**
 * The answer Claude reported for this record's question: the only entry when
 * there is one, else the entry keyed by the record's question text. A
 * multi-question prompt with no exact match yields nothing.
 */
function localAnswerFor(r: ApprovalRequest, answered: Readonly<Record<string, string>>): string | undefined {
  const entries = Object.entries(answered);
  const hit = entries.length === 1
    ? entries[0]?.[1]
    : r.question !== undefined && Object.prototype.hasOwnProperty.call(answered, r.question) ? answered[r.question] : undefined;
  return boundRecordText(hit, LOCAL_ANSWER_MAX);
}

/** A refusal that wrote nothing because the screen is not what the answer was for. */
function changedResult(r: ApprovalRequest): ApprovalResolveResult {
  return { ok: false, reason: 'prompt-changed', request: copyRequest(r) };
}

/**
 * A question whose stepwise answer is still typing keys that cannot have
 * submitted it yet (see driveQuestions). Replacing it now would stop the
 * answer with the picker half-typed, so a supersede is held until the answer
 * stops; once a key that may submit it is typed, nothing is held any more.
 */
function typingAnswer(r: ApprovalRequest): boolean {
  return r.kind === 'awaiting_input' && r.step?.status === 'running' && !r.step.mayBeSubmitted;
}

export interface ApprovalRegistryDeps {
  /** Suffix-aware wmux data dir — where approvals.json lives. */
  wmuxDir: string;
  /**
   * Plain-text rows of a session's VISIBLE grid, newest last, or null when the
   * session is gone / could not be read. The daemon backs this with the same
   * headless-terminal parse `daemon.readSessionText` uses: the ring buffer is
   * raw PTY bytes and a TUI redraws in place, so stripping ANSI off the ring
   * would describe a screen that never existed. `null` is treated as "no
   * evidence" and refuses the resolve.
   */
  readScreenTail: (sessionId: string) => Promise<string[] | null>;
  /**
   * Write bytes to a live session's PTY. Returns false when the session is gone
   * or the write failed — the registry then refuses rather than claiming a
   * delivery it did not make.
   */
  writeToSession: (sessionId: string, data: string) => boolean;
  /**
   * The pane's input is parsed as win32-input-mode key records (a ConPTY pane
   * on Windows), so a key with no byte of its own — Esc — is written as a key
   * record instead (see `encodeAnswerKey`). Absent or false: the bytes go out
   * as they are.
   */
  win32Input?: (sessionId: string) => boolean;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** Injected for test determinism. */
  now?: () => number;
  /**
   * Upper bound on one `authorize` call (see ApprovalResolveParams). It runs
   * inside the single mutation link, so a check that never settles would stall
   * every resolve, hook and expiry behind it. Default 2000 ms.
   */
  authorizeTimeoutMs?: number;
  /** Injected for test determinism. */
  newId?: () => string;
  /**
   * #783 — wake the GateBroker waiter when a `kind:'awaiting_permission'`
   * record is resolved. The broker holds the bridge RPC response open; this
   * call is what closes it. Optional: tests that don't exercise the gate path
   * leave it absent, and a gate resolve without a broker is a no-op for the
   * waiter (the record still flips to 'resolved' for /api/approvals).
   */
  notifyGateResolved?: (gateId: string, decision: 'approve' | 'deny') => void;
  /**
   * #783 — cancel the GateBroker waiter when a gate record is expired or
   * superseded (turn ended, session died, newer gate superseded this one, etc).
   * The waiter would otherwise hang until its own deadline; this tells it to
   * defer immediately so the bridge falls back to the local permission flow.
   */
  notifyGateDropped?: (gateId: string) => void;
  /**
   * `terminal_prompt` — the pane's visible grid, with the pane's state
   * captured at the SAME instant the grid was read. Null when the pane is gone
   * or the grid cannot be read at its live geometry. Absent ⇒ records are
   * created without a parse and can never be answered.
   */
  readPromptScreen?: (
    sessionId: string,
  ) => Promise<{ rows: readonly string[]; mark: PromptScreenMark; cols?: number; unknown?: readonly string[] } | null>;
  /**
   * `terminal_prompt` — what the agent draws on a screen tall enough for its
   * whole dialog: the pane's program gets that size for a moment, and has the
   * pane's own again when this resolves. `bytes`: the pane's output count (as in
   * PromptScreenMark) right then. `busy`: not now, nothing was touched.
   * Absent where that cannot be done.
   */
  readTallPrompt?: (sessionId: string) => Promise<{ rows: readonly string[]; cols: number; bytes: number } | 'busy' | null>;
  /**
   * `terminal_prompt` — what readTallPrompt would do now, without reading
   * anything. `never`: it cannot be done with this pane's program as it runs, and
   * a dialog goes by the part of it on screen. Absent: always `ready`.
   */
  tallPromptState?: (sessionId: string) => 'ready' | 'busy' | 'never';
  /**
   * `terminal_prompt` — the latest `tool_use` in the pane's own transcript
   * that has no `tool_result` yet, or null. A record is answerable only when
   * its dialog binds to this call (or to the PermissionRequest hook's input).
   */
  pendingToolUse?: (sessionId: string) => PendingToolUse | null;
  /** Every call that waits in the pane's Claude session, by the transcripts of the lead and its subagents; null when it has none. */
  sessionToolUses?: (sessionId: string, asking: ReadonlySet<string>) => Promise<SessionToolUses | null>;
  /**
   * The pane's own Claude session id (its transcript's basename), or null when
   * unknown. A PermissionRequest hook counts as evidence for this pane only
   * when its `session_id` is this one.
   */
  agentSessionId?: (sessionId: string) => string | null;
  /** `terminal_prompt` — the pane's state right now, read synchronously just before the write. */
  promptScreenMark?: (sessionId: string) => PromptScreenMark | null;
  /**
   * The stepwise driver's own key: write `data` to the PTY and return the
   * pane's new key revision, synchronously, or null when nothing was written.
   * The pane does not count it as a human key (no fence refresh, no
   * "answered"), so the driver can tell its own keys from a human's by the
   * revision alone. Absent ⇒ no stepwise answer.
   */
  writeStepKey?: (sessionId: string, data: string) => number | null;
  /** After the stepwise driver's last key: the pane's turn resumes (once). */
  noteSubmitted?: (sessionId: string) => void;
  /** Injected for tests: the wait between creation-time screen reads. */
  promptReadDelay?: (ms: number) => Promise<void>;
  /**
   * `native-rpc` — hand one answer to the agent's own server (the OpenCode TUI
   * plugin, the Codex relay). Must return `unavailable` only when nothing was
   * delivered. Absent ⇒ a native record cannot be answered from here.
   */
  answerNative?: (native: NativeDecisionRef, reply: NativeDecisionReply, sessionId: string) => Promise<NativeDecisionOutcome>;
  /** The `phoneDecisions` kill switch, read on every use. Absent ⇒ both on. */
  phoneDecisions?: () => PhoneDecisionsConfig;
  /** Upper bound on one `answerNative` call. Default NATIVE_ANSWER_TIMEOUT_MS. */
  nativeAnswerTimeoutMs?: number;
  /**
   * Injected for tests: the timer behind the refresh after a key/click. `fn`
   * settles once that refresh has fully landed (read, persist, events), so a
   * fake timer can await it instead of guessing how long the disk write takes.
   */
  schedule?: (fn: () => Promise<void>, ms: number) => () => void;
}

export class ApprovalRegistry implements ApprovalRegistryApi, ApprovalHookSink {
  private readonly deps: ApprovalRegistryDeps;
  private readonly now: () => number;
  private readonly newId: () => string;
  private requests: ApprovalRequest[];
  private readonly listeners = new Set<(event: ApprovalEvent) => void>();
  /** `nativeRequestText`, by record id, while it is pending. */
  private readonly phoneTexts = new Map<string, string>();
  /**
   * The single mutation chain. Every mutator appends to it, so mutations run
   * one at a time in call order even though each one awaits I/O. Kept alive
   * across a rejection so one failure can never wedge every later mutation.
   */
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * Per pane: the dialog the screen check just released, and until when a
   * detector-found `terminal_prompt` for that SAME dialog is not re-created. A
   * different dialog (another fingerprint or tool_use) is not affected, and the
   * PermissionRequest hook path is exempt. In memory only.
   */
  private readonly terminalPromptQuiet = new Map<string, { until: number; dialogKey: string }>();
  /** Panes with a `terminal_prompt` creation (screen read) in flight. */
  private readonly terminalPromptReads = new Set<string>();
  /**
   * Per pane, bumped by every `expireForSession` (pane-gone included — never
   * deleted, so a creation that straddled the pane's death can never match
   * again). A creation whose screen read straddled a sweep is dropped rather
   * than raising a card for a dialog that is already gone.
   */
  private readonly sweepSeq = new Map<string, number>();
  /** The same for the sweeps that leave a subagent's dialog alone (endTurnBehindAgents). */
  private readonly turnSeq = new Map<string, number>();
  /** Per pane: the pending refresh after a key/click (see noteFenceInput). */
  private readonly refreshTimers = new Map<string, () => void>();
  /**
   * Per pane: the last PermissionRequest hook's call (see PermissionEvidence).
   * Set by a hook note, dropped by every sweep of the pane's records.
   */
  private readonly permissionEvidence = new Map<string, PermissionEvidence[]>();
  private evidenceSeq = 0;
  /** Per pane, the dialog last read on a taller screen (wholeDialog), or the looks that did not get it. */
  private readonly tallReads = new Map<string, { of: string; looks: number; whole?: ParsedTerminalPrompt }>();
  /** The cards an upgradeTerminalPromptLater loop runs for, by id. */
  private readonly upgrades = new Map<string, { note: TerminalPromptNote; anew: boolean }>();
  /** When the last look was made, if it showed no dialog (dialogGoneFromScreen). */
  private readonly noDialogAt = new Map<string, number>();
  /** The calls whose PermissionRequest is gone already, by id. */
  private readonly settledCalls = new Set<string>();
  /**
   * Per pending `terminal_prompt` record: the dialog read it was built from,
   * options and mark, so a key typed into the pane can be read against it
   * (deskAnswer.ts). In memory only; dropped when the record settles.
   */
  private readonly dialogReads = new Map<string, DeskDialogRead>();
  /**
   * Native requests (`adapter|requestId`) whose answer is on its way to the
   * agent's server. Keyed by the agent's request, not the record, so two
   * records for one request can never both reply. In memory only.
   */
  private readonly nativeClaims = new Set<string>();
  /**
   * A sweep that reached a record while its stepwise answer was running: held
   * (the driver's own keys make the screen look answered) and applied if the
   * answer stops partway. Record id → the sweep's reason. In memory only.
   */
  private readonly deferredExpiry = new Map<string, ApprovalExpiryReason>();
  /** With a held `answered-locally`: the answers Claude reported. Record id → answers. In memory only. */
  private readonly deferredAnswered = new Map<string, Readonly<Record<string, string>>>();
  /**
   * An AskUserQuestion answer the driver typed, kept while its record is
   * pending: Claude's own report settles an unconfirmed answer as this one
   * only when it lists these answers. Record id → form questions and answers.
   * In memory only (a restart expires such a record anyway).
   */
  private readonly typedAnswers = new Map<string, { questions: readonly AskFormQuestion[]; answers: readonly AskAnswer[] }>();
  /**
   * Questions a newer prompt or gate on their pane would have superseded while
   * their stepwise answer was still typing (typingAnswer): superseded when the
   * answer stops, dropped when it lands. Record ids. In memory only.
   */
  private readonly deferredSupersede = new Set<string>();
  /** Native requests that left `pending` recently (`adapter|requestId` → when). */
  private readonly nativeSettled = new Map<string, number>();

  constructor(deps: ApprovalRegistryDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID());

    // Load + INVALIDATE. Every pending request that survived to disk is stale
    // by definition: we only get here on a daemon start, the panes are being
    // recovered around us, and a recovered session is a brand-new PTY with a
    // brand-new agent process. Pressing a remembered approval into it would
    // deliver a keystroke to a program that never asked the question. So the
    // recovery rule is unconditional — expire them all, keep them as history.
    //
    // Keep it unconditional. A "the PTY survived, keep the pending" optimisation
    // would look harmless and would quietly remove the guarantee two other things
    // lean on: that a create lost to a crash before its write landed is harmless
    // (the survivor set is emptied anyway), and that no remembered keystroke can
    // ever reach a process that did not ask the question.
    const loaded = loadApprovalState(deps.wmuxDir);
    let invalidated = 0;
    this.requests = trimHistory(
      loaded.requests.map((r) => {
        if (r.state !== 'pending') return r;
        invalidated++;
        // A stepwise answer cut off by the restart: some of its keys may have
        // landed. Expired (no `pressedAt`), and said so.
        if (r.step) deps.log?.('info', `[approvals] expired ${r.id} with its answer at step ${r.step.index}/${r.step.total} (partial-at-restart)`);
        // A terminal_prompt whose answer was already written counts as
        // resolved: the key reached the old PTY.
        return {
          ...r,
          // A step the restart cut off mid-run: some keys may have landed.
          ...(r.step?.status === 'running' ? { step: { ...r.step, status: 'partial' as const } } : {}),
          state: r.pressedAt !== undefined ? 'resolved' as const : 'expired' as const,
          resolvedAt: this.now(),
        };
      }),
    );
    if (invalidated > 0) {
      this.deps.log?.(
        'info',
        `[approvals] invalidated ${invalidated} pending request(s) — a restarted daemon has new PTYs`,
      );
      // No 'expire' events: construction happens before anything can subscribe,
      // and a phone reconnecting fetches the list anyway. Pushed onto the chain
      // rather than fired directly so it cannot race the first real mutation's
      // write over the same file.
      this.chain = this.chain.then(() => this.persist()).catch(() => undefined);
    }
  }

  // ── Reads ────────────────────────────────────────────────────────────────

  list(): ApprovalListResult {
    const pending: ApprovalRequest[] = [];
    const terminal: ApprovalRequest[] = [];
    for (const r of this.requests) {
      (r.state === 'pending' ? pending : terminal).push(copyRequest(r));
    }
    pending.sort((a, b) => a.createdAt - b.createdAt);
    terminal.sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
    return { pending, recentlyResolved: terminal };
  }

  /**
   * The full command a PENDING bound `terminal_prompt` is about, for
   * `GET /api/approvals/:id/detail`. Null for anything else.
   */
  terminalPromptDetail(id: string): TerminalPromptDetail | null {
    const record = this.requests.find((r) => r.id === id);
    if (!record || record.kind !== 'terminal_prompt' || record.state !== 'pending' || isNative(record)) return null;
    const call = record.promptFingerprint ? identityOf(record)?.call : undefined;
    if (!call) return null;
    const full = Buffer.from(call.command, 'utf8');
    let command = call.command;
    const truncated = full.length > TERMINAL_PROMPT_DETAIL_MAX_BYTES;
    if (truncated) {
      // Cut on a character boundary: drop a partial trailing UTF-8 sequence.
      command = full.subarray(0, TERMINAL_PROMPT_DETAIL_MAX_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
    }
    return {
      id: record.id,
      ...(record.toolName ? { toolName: record.toolName } : {}),
      command,
      commandHash: crypto.createHash('sha256').update(full).digest('hex'),
      commandBytes: full.length,
      truncated,
    };
  }

  /** RemoteApprovalRecordFacts of a pending `terminal_prompt` record; null for anything else. Reads only. */
  remoteApprovalFacts(id: string): RemoteApprovalRecordFacts | null {
    const record = this.requests.find((r) => r.id === id);
    if (!record || record.kind !== 'terminal_prompt' || record.state !== 'pending') return null;
    const identity = identityOf(record);
    const yes = record.choices?.find((c) => decisionForChoiceLabel(c.label) === 'approve');
    return {
      id: record.id,
      sessionId: record.sessionId,
      agent: record.agent,
      ...(record.toolName !== undefined ? { toolName: record.toolName } : {}),
      answered: record.pressedAt !== undefined || record.step !== undefined,
      native: isNative(record),
      ...(record.toolUseId !== undefined ? { toolUseId: record.toolUseId } : {}),
      ...(record.promptFingerprint !== undefined ? { promptFingerprint: record.promptFingerprint } : {}),
      ...(record.formFingerprint !== undefined ? { formFingerprint: record.formFingerprint } : {}),
      ...(record.keyRevisionAtCreate !== undefined ? { keyRevisionAtCreate: record.keyRevisionAtCreate } : {}),
      ...(record.risk ? { risk: record.risk } : {}),
      ...(record.autoDenyAt !== undefined ? { autoDenyAt: record.autoDenyAt } : {}),
      ...(yes ? { yesKey: yes.key } : {}),
      fencedPlan: record.form?.kind === 'plan' && record.channel === 'fenced-keys',
      matched: identity?.matched === true,
      ...(identity?.call
        ? { call: { name: identity.call.name, command: identity.call.command, ...(identity.call.inputKeys ? { inputKeys: [...identity.call.inputKeys] } : {}) } }
        : {}),
    };
  }

  /** The whole text of a pending native request, for the device that opens its card. Never on the record: lists, events, pushes and the disk have `summary`. */
  nativeRequestText(id: string): string | undefined {
    return this.phoneTexts.get(id);
  }

  /** Count only — skips the copy+sort `list()` does for callers that just need a number. */
  pendingCount(): number {
    let count = 0;
    for (const r of this.requests) if (r.state === 'pending') count++;
    return count;
  }

  onEvent(listener: (event: ApprovalEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ── Hook-sourced lifecycle (called by HookIngest) ─────────────────────────

  /**
   * A hook said this pane is waiting on a human. Fire-and-forget by contract:
   * the caller is on the hook bridge's 2 s budget and must not wait for our
   * disk write. Enqueued on the mutation chain, so it is still strictly
   * ordered against every resolve/expire.
   *
   * One pending request per session: an existing one is SUPERSEDED rather than
   * left beside the new one. A second question on the same pane means the first
   * is no longer what is on screen, and two pending records for one pane would
   * let a phone answer the wrong one.
   *
   * Returns the settled promise ONLY so tests and the dynamic harness can wait
   * for the disk write; `ApprovalHookSink` types it as `void` because no
   * production caller may depend on it (the hook path must not block).
   */
  noteHookAwaitingInput(input: {
    sessionId: string;
    agent: string;
    workspaceId?: string;
    question?: string;
    options?: string[];
    choices?: Array<{ key: string; label: string }>;
    questionShape?: QuestionShape;
    /** The agent's own request id behind this card (OpenCode `permId`). */
    requestId?: string;
    /** Claude's AskUserQuestion as a `questions` form (see claudeQuestionsForm). */
    form?: DecisionForm;
    attribution?: 'exact' | 'inexact';
  }): Promise<void> {
    // Snapshot BEFORE queuing. `mutate` runs the body after the chain drains,
    // which can be seconds later (a resolve ahead of it is holding the chain
    // through a screen re-read), and the body closed over the caller's object —
    // so a caller that reused or mutated it in the meantime could have this
    // record persisted against the wrong pane or question. Nothing does that
    // today; the contract should not depend on that staying true.
    const snapshot = {
      sessionId: input.sessionId,
      agent: input.agent,
      workspaceId: input.workspaceId,
      question: input.question,
      options: input.options ? [...input.options] : undefined,
      choices: input.choices ? input.choices.map((c) => ({ ...c })) : undefined,
      questionShape: input.questionShape,
      requestId: input.requestId,
      form: input.form && input.form.kind === 'questions' ? boundDecisionForm(input.form) : null,
      attribution: input.attribution,
    };
    return this.mutate(() => {
      // A Codex pane whose approval is already up as a native decision: the
      // hook's question-less card would be a second card for the same prompt.
      if (!snapshot.question && this.shadowsCodexDecision(snapshot.sessionId, snapshot.agent)) return [];
      // A native decision is the agent's own request, settled by its server:
      // a screen-backed question on the same pane never replaces it. Nor
      // does it replace a question whose answer is still typing: held (see
      // typingAnswer), and then not what this one replaces.
      this.holdSupersede(snapshot.sessionId);
      const superseded = this.requests.find(
        (r) => r.state === 'pending' && r.sessionId === snapshot.sessionId && !isNative(r) && !typingAnswer(r),
      );
      const events: ApprovalEvent[] = [];
      if (superseded) {
        superseded.state = 'superseded';
        superseded.resolvedAt = this.now();
        if (superseded.kind === 'awaiting_permission') {
          this.deps.notifyGateDropped?.(superseded.id);
        }
        events.push({ type: 'supersede', request: copyRequest(superseded) });
      }
      const id = this.newId();
      // A `decision-v2` client answers the whole prompt through the stepwise
      // driver (answerQuestions) — only while that channel is on, and only
      // when this daemon can type a driver key. The v1 fields stay as they
      // are either way.
      const form = snapshot.form && this.decisionChannels().stepwise && this.deps.writeStepKey ? snapshot.form : null;
      const created: ApprovalRequest = {
        id,
        sessionId: snapshot.sessionId,
        ...(snapshot.workspaceId ? { workspaceId: snapshot.workspaceId } : {}),
        agent: snapshot.agent,
        kind: 'awaiting_input',
        // A4 — the question the operator is being asked to answer. Absent when
        // the envelope carried no usable shape; never a reason to skip the
        // request.
        ...(snapshot.question ? { question: snapshot.question } : {}),
        ...(snapshot.options && snapshot.options.length > 0 ? { options: [...snapshot.options] } : {}),
        ...(snapshot.choices && snapshot.choices.length > 0 ? { choices: snapshot.choices.map((c) => ({ ...c })) } : {}),
        ...(snapshot.questionShape ? { questionShape: snapshot.questionShape } : {}),
        ...(snapshot.requestId ? { hookRequestId: snapshot.requestId } : {}),
        ...(snapshot.attribution ? { attribution: snapshot.attribution } : {}),
        ...(form
          ? {
              channel: 'fenced-keys' as const,
              form,
              // Per record: the same prompt asked again is a new card to answer.
              formFingerprint: crypto.createHash('sha256').update(`${id}|${canonicalJson(form)}`).digest('hex').slice(0, 32),
            }
          : {}),
        // Danger HINT for UI step-up, computed once at creation from the same
        // pattern list the PTY critical-action scanner uses. A miss or a false
        // positive changes nothing about whether this request can be answered.
        ...(hasCriticalRisk(snapshot.question, ...(snapshot.options ?? []))
          ? { risk: 'critical' as const }
          : {}),
        createdAt: this.now(),
        state: 'pending',
      };
      this.requests.push(created);
      events.push({ type: 'create', request: copyRequest(created) });
      return events;
    });
  }

  /**
   * #783 — create a pending permission-gate record. Same supersede rule as
   * `noteHookAwaitingInput`: one pending record per session, so a new gate
   * supersedes an existing one (the old tool call is moot once a new one is
   * pending). Returns the id SYNCHRONOUSLY so the caller can register the
   * GateBroker waiter before the mutation even reaches disk.
   */
  noteGateAwaiting(input: {
    sessionId: string;
    agent: string;
    workspaceId?: string;
    toolName: string;
    toolInputSummary?: string;
    newPackages?: NewPackageNote[];
    /** The ingest's verdict on the call's FULL input (the summary is cut). */
    risk?: 'critical';
    attribution?: 'exact' | 'inexact';
  }): string {
    const id = this.newId();
    const snapshot = {
      id,
      sessionId: input.sessionId,
      agent: input.agent,
      workspaceId: input.workspaceId,
      toolName: input.toolName,
      toolInputSummary: input.toolInputSummary,
      newPackages: sanitizeNewPackages(input.newPackages),
    };
    // The same pattern list every other record kind uses; the summary is
    // scanned too so a caller that passed no verdict still gets one.
    const critical = input.risk === 'critical' || hasCriticalRisk(input.toolInputSummary);
    this.mutate(() => {
      // One-pending-per-session holds for SCREEN-backed prompts: a pane shows
      // one question at a time, so a newer one replaced the older. Gates are
      // different — the agent can call several gated tools in one turn, and
      // each blocks its own bridge process. Superseding one would silently drop
      // that tool to the local prompt while the phone operator, watching only
      // the phone, sees nothing (review: Claude). So a gate never supersedes
      // another gate; it only replaces a screen-backed prompt — and a question
      // whose answer is still typing only once that answer stops (typingAnswer).
      this.holdSupersede(snapshot.sessionId);
      const superseded = this.requests.find(
        (r) => r.state === 'pending'
          && r.sessionId === snapshot.sessionId
          && r.kind !== 'awaiting_permission'
          && !isNative(r)
          && !typingAnswer(r),
      );
      const events: ApprovalEvent[] = [];
      if (superseded) {
        superseded.state = 'superseded';
        superseded.resolvedAt = this.now();
        events.push({ type: 'supersede', request: copyRequest(superseded) });
      }
      const created: ApprovalRequest = {
        id: snapshot.id,
        sessionId: snapshot.sessionId,
        ...(snapshot.workspaceId ? { workspaceId: snapshot.workspaceId } : {}),
        agent: snapshot.agent,
        kind: 'awaiting_permission',
        toolName: snapshot.toolName,
        ...(snapshot.toolInputSummary ? { toolInputSummary: snapshot.toolInputSummary } : {}),
        ...(snapshot.newPackages ? { newPackages: snapshot.newPackages } : {}),
        ...(critical ? { risk: 'critical' as const } : {}),
        ...(input.attribution ? { attribution: input.attribution } : {}),
        createdAt: this.now(),
        // No `deadlineAt` here on purpose. The record is created BEFORE the
        // broker arms its timer, and that timer runs for min(the bridge's own
        // remaining budget, the cap) — so a deadline invented here would be a
        // countdown to a moment nothing happens at. The broker reports the real
        // one through `noteGateDeadline`.
        state: 'pending',
      };
      this.requests.push(created);
      events.push({ type: 'create', request: copyRequest(created) });
      return events;
    });
    return id;
  }

  /**
   * Record a decision the agent's OWN server holds (an OpenCode permission or
   * question, a Codex approval) as a `native-rpc` record. Its answer goes back
   * to that server through `answerNative`, never into the pane.
   *
   * Idempotent per `(sessionId, adapter, requestId)`: the same request again
   * with the same form is a no-op, with a changed form it replaces the record
   * (`create` carries `replaces`). It never supersedes a screen-backed record
   * and is never superseded by one. At most NATIVE_DECISIONS_PER_SESSION_MAX
   * pending per pane. With the `native` kill switch off the record is created
   * on the `none` channel: an informational card, answered at the terminal.
   *
   * v1 projection (a client without `decision-v2`): a permission is a
   * `terminal_prompt` whose choices are exactly Yes/No and whose
   * `promptFingerprint` is the form's, so a shipped phone can answer it; a
   * question is an `awaiting_input` (one single-select question keeps its
   * choices, anything else carries `questionShape`). A `plan` form is never
   * native. Resolves to the record id, or null when nothing was recorded.
   *
   * The OpenCode reconcile (openCodeDecisions.ts) produces these; the Codex
   * relay does not yet.
   */
  noteNativeDecision(input: {
    sessionId: string;
    agent: string;
    workspaceId?: string;
    native: NativeDecisionRef;
    form: DecisionForm;
    /** The permission's own question line (a permission form needs one). */
    question?: string;
    toolName?: string;
    summary?: string;
    /** The caller's verdict on the whole request, which `summary` is a cut line of. */
    critical?: boolean;
    /** The request as a device that can answer it is sent it (`nativeText`): kept beside the record, which has the short `summary`. */
    phoneText?: string;
    /** A device may see this card and deny it, never allow it: it goes on the `none` channel. */
    viewOnly?: boolean;
  }): Promise<string | null> {
    const bounded = boundDecisionForm(input.form);
    const snapshot = {
      ...input,
      native: { ...input.native },
      question: boundRecordText(input.question, TERMINAL_PROMPT_SUMMARY_MAX),
      toolName: boundRecordText(input.toolName, TERMINAL_PROMPT_TOOL_NAME_MAX),
      summary: boundRecordText(input.summary, TERMINAL_PROMPT_SUMMARY_MAX),
    };
    return this.mutate<string | null>(() => {
      const { native } = snapshot;
      const form = bounded;
      if (!form) {
        this.deps.log?.('warn', `[approvals] native decision form out of bounds on ${snapshot.sessionId}`);
        return { result: null };
      }
      if (form.kind === 'plan') return { result: null };
      const question = form.kind === 'permission' ? snapshot.question : form.questions?.[0]?.text;
      if (!question) return { result: null };
      // Answered or gone a moment ago: a late re-notify (a reconcile racing
      // the answer) must not bring the card back.
      const settledAt = this.nativeSettled.get(nativeKey(native));
      if (settledAt !== undefined && this.now() - settledAt < NATIVE_SETTLED_MEMORY_MS) return { result: null };
      // Everything the card shows, and the agent's own hash of the whole
      // request: the same id asking something else is a different card.
      const formFingerprint = crypto.createHash('sha256')
        .update(`${nativeKey(native)}|${native.digest ?? ''}|${canonicalJson({
          form, question, toolName: snapshot.toolName ?? null, summary: snapshot.summary ?? null,
          ...(snapshot.phoneText !== undefined ? { phoneText: snapshot.phoneText } : {}),
          ...(snapshot.viewOnly ? { viewOnly: true } : {}),
        })}`)
        .digest('hex')
        .slice(0, 32);
      const existing = this.requests.find((r) => r.state === 'pending' && r.sessionId === snapshot.sessionId
        && r.native !== undefined && nativeKey(r.native) === nativeKey(native));
      if (existing && existing.formFingerprint === formFingerprint) return { result: existing.id };
      const switchedOn = this.decisionChannels().native;
      const enabled = switchedOn && !snapshot.viewOnly;
      if (!existing && this.requests.filter(
        (r) => r.state === 'pending' && r.sessionId === snapshot.sessionId && r.native !== undefined,
      ).length >= NATIVE_DECISIONS_PER_SESSION_MAX) {
        this.deps.log?.('warn', `[approvals] native decision cap reached on ${snapshot.sessionId}`);
        return { result: null };
      }
      const single = form.kind === 'questions' && form.questions?.length === 1 && !form.questions[0]!.multiSelect;
      // A shipped phone sends a 1–2 digit `choiceKey`; options keyed otherwise
      // are offered to a `decision-v2` client only.
      const digitKeys = single && form.questions![0]!.options.length > 0
        && form.questions![0]!.options.every((o) => /^\d{1,2}$/.test(o.key));
      const shape: QuestionShape | undefined = form.kind !== 'questions' || single
        ? undefined
        : (form.questions?.length ?? 0) > 1 ? 'multi-question' : 'multi-select';
      const created: ApprovalRequest = {
        id: this.newId(),
        sessionId: snapshot.sessionId,
        ...(snapshot.workspaceId ? { workspaceId: snapshot.workspaceId } : {}),
        agent: snapshot.agent,
        kind: form.kind === 'permission' ? 'terminal_prompt' : 'awaiting_input',
        ...(snapshot.toolName ? { toolName: snapshot.toolName } : {}),
        ...(snapshot.summary ? { summary: snapshot.summary } : {}),
        ...(snapshot.critical || hasCriticalRisk(question, snapshot.summary) ? { risk: 'critical' as const } : {}),
        native,
        // Kept on every native record, switch on or off: it is what makes a
        // re-notify of the same request a no-op instead of a new card.
        formFingerprint,
        ...(enabled
          ? {
              channel: 'native-rpc' as const,
              form,
              question,
              ...(form.kind === 'permission'
                ? { choices: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }], promptFingerprint: formFingerprint }
                : digitKeys
                  ? { choices: form.questions![0]!.options.map((o) => ({ ...o })) }
                  : { ...(shape ? { questionShape: shape } : {}) }),
            }
          : { channel: 'none' as const, ...(switchedOn ? { viewOnly: true as const } : {}) }),
        createdAt: this.now(),
        state: 'pending',
      };
      const events: ApprovalEvent[] = [];
      if (existing) {
        existing.state = 'superseded';
        existing.resolvedAt = this.now();
        events.push({ type: 'supersede', request: copyRequest(existing) });
      }
      // Codex's PermissionRequest hook runs before its server asks: the
      // question-less card it left for this same prompt is replaced.
      if (native.adapter === 'codex' && switchedOn) {
        for (const r of this.requests) {
          if (r.state !== 'pending' || r.sessionId !== snapshot.sessionId || !this.isCodexHookCard(r)) continue;
          r.state = 'superseded';
          r.resolvedAt = this.now();
          events.push({ type: 'supersede', request: copyRequest(r) });
        }
      }
      this.requests.push(created);
      if (snapshot.phoneText !== undefined) this.phoneTexts.set(created.id, snapshot.phoneText);
      events.push({ type: 'create', request: copyRequest(created), ...(existing ? { replaces: existing.id } : {}) });
      return { events, result: created.id };
    });
  }

  /**
   * A newer prompt or gate arrived on this pane: a question whose stepwise
   * answer is still typing is superseded only if that answer stops (see
   * driveQuestions), never in the middle of its keys. Inside a mutation.
   */
  private holdSupersede(sessionId: string): void {
    for (const r of this.requests) {
      if (r.state === 'pending' && r.sessionId === sessionId && typingAnswer(r)) this.deferredSupersede.add(r.id);
    }
  }

  /** A Codex hook's `awaiting_input` card: no question, nothing native. */
  private isCodexHookCard(r: ApprovalRequest): boolean {
    return r.kind === 'awaiting_input' && r.agent === 'codex' && !isNative(r) && !r.question;
  }

  /** A Codex hook card here would duplicate a pending native Codex decision. */
  private shadowsCodexDecision(sessionId: string, agent: string): boolean {
    return agent === 'codex' && this.requests.some((r) => r.state === 'pending' && r.sessionId === sessionId
      && r.native?.adapter === 'codex' && (r.channel === 'native-rpc' || r.viewOnly));
  }

  /**
   * The agent's own server says these requests are no longer open (answered
   * in its terminal, or gone): the reconcile's list form of `expireNative`,
   * keyed by request id within one adapter. Unlike the screen-inferred
   * reasons this is the agent's word about its own request, so it settles
   * native records — and only those. Resolves to how many were expired.
   */
  expireNativeRequests(sessionId: string, adapter: NativeDecisionRef['adapter'], requestIds: readonly string[]): Promise<number> {
    const ids = new Set(requestIds);
    return this.mutate<number>(() => {
      const events: ApprovalEvent[] = [];
      for (const r of this.requests) {
        if (r.state !== 'pending' || r.sessionId !== sessionId || r.native?.adapter !== adapter || !ids.has(r.native.requestId)) continue;
        r.state = 'expired';
        r.resolvedAt = this.now();
        events.push({ type: 'expire', request: copyRequest(r) });
      }
      if (events.length > 0) {
        this.deps.log?.('info', `[approvals] expired ${events.length} native request(s) the agent no longer holds on ${sessionId}`);
      }
      return { events, result: events.length };
    });
  }

  /**
   * Expire a pane's informational `awaiting_input` cards (never a native
   * record) for these agent request ids — the agent answered them, or a native
   * record now stands for them. `unkeyed` also takes cards that carry no id
   * (an older bridge sent none). Resolves to how many were expired.
   */
  expireHookAwaiting(sessionId: string, requestIds: readonly string[], unkeyed = false): Promise<number> {
    const ids = new Set(requestIds);
    return this.mutate<number>(() => {
      const events = this.expirePendingWhere(
        (r) => r.sessionId === sessionId && r.kind === 'awaiting_input' && !isNative(r)
          && (r.hookRequestId !== undefined ? ids.has(r.hookRequestId) : unkeyed),
        'answered-locally',
      );
      return { events, result: events.length };
    });
  }

  /**
   * The pane left `awaiting_input` at the terminal (a recognised answer key,
   * Esc included, or the screen check found the dialog gone). Expire its
   * question-less `awaiting_input` cards: a card that only said "this pane is
   * waiting on you" is false once the pane is not waiting.
   *
   * #1918: GitHub Copilot CLI fires no hook when its permission prompt is
   * cancelled with Esc, so its card stayed pending until the next prompt and
   * refused every automated key into the pane meanwhile.
   *
   * Only cards with nothing to answer. A card carrying a question, choices or
   * a form is an AskUserQuestion picker: one key can release the pane while
   * the picker is still up, and the agent reports what was answered
   * (`agent.input_answered`), which a screen-inferred expiry here would beat
   * to the record. A card keyed to the agent's own request id (OpenCode) is
   * settled by that agent's report, and a native record by its server.
   */
  expireAnsweredInformational(sessionId: string, reason: 'answered-locally' | 'screen-cleared'): Promise<number> {
    return this.mutate<number>(() => {
      const events = this.expirePendingWhere(
        (r) => r.sessionId === sessionId
          && r.kind === 'awaiting_input'
          && !isNative(r)
          && r.hookRequestId === undefined
          && !r.question
          && !r.form
          && !(r.choices && r.choices.length > 0)
          && !(r.options && r.options.length > 0),
        reason,
      );
      return { events, result: events.length };
    });
  }

  private decisionChannels(): PhoneDecisionsConfig {
    try {
      return this.deps.phoneDecisions?.() ?? { native: true, stepwise: true };
    } catch {
      // An unreadable config must not turn on a channel the operator turned off.
      return { native: false, stepwise: false };
    }
  }

  /**
   * The agent's own terminal dialog is on this pane (Claude Code's permission
   * prompt — a PermissionRequest hook, or detector attention that survived its
   * confirmation window). Reads the screen, parses the dialog, binds it to the
   * tool call it is for, and records it as `kind:'terminal_prompt'`.
   *
   * ANSWERABLE only when all of it lines up: a whole, active dialog with a
   * plain Yes, bound to the pane's pending tool call — the transcript's latest
   * unanswered `tool_use` (or the PermissionRequest hook's own input) with the
   * same tool and exactly the command the dialog shows. Then the record carries
   * `question`, `reason`, the plain Yes/No `choices` and a `promptFingerprint`
   * that includes the `tool_use` id. Anything else — detector-only with no
   * binding, a command that does not match — is informational for everyone.
   *
   * Created only when nothing is pending on the pane, with one exception (see
   * `staleQuestionFor`): a hook-reported dialog for another tool supersedes a
   * pending AskUserQuestion record, which it proves is no longer on screen. A
   * detector-found record is also refused for the same dialog the screen check
   * released within the cooldown. Never rejects: failures are logged.
   */
  async noteTerminalPrompt(input: TerminalPromptNote): Promise<void> {
    try {
      await this.noteTerminalPromptInner({ ...input });
    } catch (err) {
      this.deps.log?.('warn', `[approvals] terminal prompt record failed for ${input.sessionId}: ${String(err)}`);
    }
  }

  private async noteTerminalPromptInner(input: TerminalPromptNote): Promise<void> {
    let note = input;
    const { sessionId } = note;
    if (!isClaudeFamilyAgent(note.agent)) return;
    if (note.source === 'hook' && this.notePermissionEvidence(note)) {
      // A record already up for this dialog (the detector saw it first, or the
      // transcript lagged) gets another look now that the hook's proof is in.
      const stale = this.requests.find((r) => r.state === 'pending' && r.sessionId === sessionId
        && r.kind === 'terminal_prompt' && !r.promptFingerprint && r.pressedAt === undefined && !isNative(r));
      if (stale && this.deps.readPromptScreen) {
        this.upgradeTerminalPromptLater(note, stale.id).catch((err: unknown) => {
          this.deps.log?.('warn', `[approvals] terminal prompt upgrade failed for ${sessionId}: ${String(err)}`);
        });
      }
    }
    if (this.terminalPromptReads.has(sessionId)) return;
    // Pinned BEFORE any await: only this record may be superseded below. A
    // question created while the screen is read is a new one, not stale.
    const staleId = this.staleQuestionFor(note)?.id;
    if (this.hasPending(sessionId) && !staleId) return;
    this.terminalPromptReads.add(sessionId);
    const swept = (): number => (this.sweepSeq.get(sessionId) ?? 0) + (note.agentId ? 0 : this.turnSeq.get(sessionId) ?? 0);
    const seq = swept();
    try {
      const [read, packageCheck] = await Promise.all([
        this.readDialogForCreation(sessionId).then((shown) => shown && this.wholeDialog(sessionId, shown)),
        note.packageCheckPending?.catch(() => undefined),
      ]);
      if (packageCheck) note = { ...note, packageCheck };
      let binding = this.bindingFor(sessionId, note, read, await this.toolUsesFor(sessionId, read));
      // A subagent's call is written to its transcript a moment after the hook.
      const delay = this.deps.promptReadDelay
        ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
      for (let attempt = 1; attempt < TERMINAL_PROMPT_CREATE_READS && binding?.agentId && binding.unbindable; attempt++) {
        await delay(TERMINAL_PROMPT_CREATE_READ_GAP_MS);
        binding = this.bindingFor(sessionId, note, read, await this.toolUsesFor(sessionId, read));
      }
      // The question must be proven gone from the screen, not just outlived by
      // a hook: a subagent's permission request can arrive while the lead
      // turn's question is still up.
      const staleGone = staleId ? await this.questionGone(sessionId, staleId) : false;
      let created: ApprovalRequest | null = null;
      await this.mutate(() => {
        const candidate = this.staleQuestionFor(note);
        const stale = candidate && candidate.id === staleId && staleGone ? candidate : undefined;
        if (this.hasPending(sessionId) && !stale) return [];
        if (swept() !== seq) return [];
        // The pane must still be alive at the moment the record is minted.
        if (this.deps.promptScreenMark && this.deps.promptScreenMark(sessionId) === null) return [];
        const record = this.buildTerminalPrompt(note, read, binding);
        if (note.source !== 'hook' && this.inCooldown(sessionId, record.dialogKey)) return [];
        const events: ApprovalEvent[] = [];
        if (stale) {
          stale.state = 'superseded';
          stale.resolvedAt = this.now();
          events.push({ type: 'supersede', request: copyRequest(stale) });
          this.deps.log?.(
            'info',
            `[approvals] superseded stale question ${stale.id} on ${sessionId}: ` +
              `a ${logText(note.toolName ?? 'permission', 40)} dialog replaced it`,
          );
        }
        this.requests.push(record);
        created = record;
        events.push({ type: 'create', request: copyRequest(record) });
        return events;
      });
      const record: ApprovalRequest | null = created;
      if (record && !(record as ApprovalRequest).promptFingerprint && this.deps.readPromptScreen) {
        this.upgradeTerminalPromptLater(note, (record as ApprovalRequest).id).catch((err: unknown) => {
          this.deps.log?.('warn', `[approvals] terminal prompt upgrade failed for ${sessionId}: ${String(err)}`);
        });
      }
    } finally {
      this.terminalPromptReads.delete(sessionId);
    }
  }

  /**
   * Remember that the PermissionRequest hook fired for this call — only when
   * its Claude `session_id` is the pane's own agent session. Returns whether
   * it was kept.
   */
  private notePermissionEvidence(note: TerminalPromptNote): boolean {
    // A question is no permission: it has a dialog, and a record, of its own.
    if (!note.toolInput || !note.toolName || !note.hookSessionId || note.toolName === 'AskUserQuestion') return false;
    let own: string | null = null;
    try {
      own = this.deps.agentSessionId?.(note.sessionId) ?? null;
    } catch {
      own = null;
    }
    if (!own || own !== note.hookSessionId) return false;
    const mark = this.deps.promptScreenMark?.(note.sessionId) ?? null;
    const list = this.permissionEvidence.get(note.sessionId) ?? [];
    list.push({
      seq: ++this.evidenceSeq,
      name: note.toolName,
      input: note.toolInput,
      inputHash: toolInputHash(note.toolInput),
      ...(note.promptId ? { promptId: note.promptId } : {}),
      ...(note.agentId ? { agentId: note.agentId } : {}),
      mark: mark ? { keyInputRevision: mark.keyInputRevision, incarnation: mark.incarnation } : null,
      at: this.now(),
      ...(note.ruleSuggestion ? { ruleSuggestion: note.ruleSuggestion } : {}),
    });
    this.permissionEvidence.set(note.sessionId, list);
    return true;
  }

  /**
   * A `terminal_prompt` record settled: its PermissionRequest is no longer
   * pending. Only that one goes, and only when the dialog was proven to be its:
   * another one's may be up now, and a request dropped then would leave the next
   * one to look like the only one. Any other goes by the transcripts (dropSettled).
   */
  private pruneEvidence(record: ApprovalRequest): void {
    this.tallReads.delete(record.sessionId);
    const identity = identityOf(record);
    if (!identity?.matched) return;
    const own = (this.permissionEvidence.get(record.sessionId) ?? []).find((e) => (identity.evidence !== undefined
      ? e.seq === identity.evidence
      // Its hook came after the record was made.
      : e.inputHash === identity.call?.inputHash && e.agentId === identity.call?.agentId));
    if (own) this.keepEvidence(record.sessionId, (e) => e !== own);
    if (identity.call?.id) this.settledCalls.add(identity.call.id);
  }

  /** Drop the pane's evidence but what `keep` says. */
  private keepEvidence(sessionId: string, keep: (e: PermissionEvidence) => boolean): void {
    const kept = (this.permissionEvidence.get(sessionId) ?? []).filter(keep);
    if (kept.length > 0) this.permissionEvidence.set(sessionId, kept);
    else this.permissionEvidence.delete(sessionId);
  }

  /** Which PermissionRequests are pending on this pane. */
  private askedNow(sessionId: string): string {
    return (this.permissionEvidence.get(sessionId) ?? []).map((e) => e.seq).join();
  }

  /** The ONE pending PermissionRequest on this pane, or null (none, or two at once). */
  private soleEvidence(sessionId: string): PermissionEvidence | null {
    const list = this.permissionEvidence.get(sessionId) ?? [];
    return list.length === 1 ? list[0]! : null;
  }

  /** Does the pane's one pending PermissionRequest name exactly this call? */
  private evidenceAgrees(sessionId: string, binding: { name: string; input: Record<string, unknown> }): boolean {
    const evidence = this.soleEvidence(sessionId);
    return !!evidence && evidence.name === binding.name && evidence.inputHash === toolInputHash(binding.input);
  }

  /**
   * Look again at a pane whose record was created without an answerable
   * parse: the PermissionRequest hook can land before the dialog is drawn.
   * When it is now answerable, the record is replaced — `create` with
   * `replaces`, so the push carries over rather than firing twice.
   *
   * One loop for a card: a later request on it hands its note to the loop that
   * runs, which then starts anew.
   */
  private async upgradeTerminalPromptLater(note: TerminalPromptNote, id: string): Promise<void> {
    const running = this.upgrades.get(id);
    if (running) {
      running.note = note;
      running.anew = true;
      return;
    }
    const loop = { note, anew: false };
    this.upgrades.set(id, loop);
    try {
      do {
        loop.anew = false;
        await this.upgradeTerminalPrompt(loop, id);
      } while (loop.anew);
    } finally {
      this.upgrades.delete(id);
    }
  }

  private async upgradeTerminalPrompt(loop: { note: TerminalPromptNote; anew: boolean }, id: string): Promise<void> {
    const { sessionId } = loop.note;
    const delay = this.deps.promptReadDelay
      ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    const stillStale = (): ApprovalRequest | undefined => this.requests.find(
      (r) => r.id === id && r.state === 'pending' && !r.promptFingerprint && r.pressedAt === undefined,
    );
    /**
     * Its dialog does not fit the pane, and was not read whole yet: somebody typed,
     * or output was running. Or it was, and another call waits that could end in
     * the same rows: that one may be over soon.
     */
    const waitsForLook = (): boolean => {
      const known = this.tallReads.get(sessionId);
      return !!known && this.tallState(sessionId) !== 'never' && (!!known.whole || known.looks < TALL_LOOKS_MAX);
    };
    const ready = (): boolean => this.tallState(sessionId) === 'ready';
    let told = false;
    for (let attempt = 0; attempt < TERMINAL_PROMPT_UPGRADE_READS || waitsForLook(); attempt++) {
      if (attempt < TERMINAL_PROMPT_UPGRADE_READS) await delay(TERMINAL_PROMPT_UPGRADE_GAP_MS);
      else {
        // The pane is only asked whether it is calm, so the button comes soon after
        // it is. One that is, and still gives no look, is tried less and less often.
        const gap = attempt < TERMINAL_PROMPT_UPGRADE_READS + TALL_TRIES_OFTEN ? TALL_RETRY_MS : TALL_RETRY_SLOW_MS;
        for (let waited = 0; stillStale() && !loop.anew && (waited < gap || !ready()); waited += TALL_POLL_MS) await delay(TALL_POLL_MS);
      }
      if (!stillStale() || loop.anew) return;
      const { note } = loop;
      const shown = await this.readActiveDialog(sessionId);
      const read = shown && await this.wholeDialog(sessionId, shown);
      if (!read) continue;
      const fresh = this.buildTerminalPrompt(note, read, this.bindingFor(note.sessionId, note, read, await this.toolUsesFor(note.sessionId, read)));
      if (!fresh.promptFingerprint) {
        if (read.shown && !told) await this.logUnanswerable(note, id);
        told ||= !!read.shown;
        continue;
      }
      await this.mutate(() => {
        const stale = stillStale();
        if (!stale) return [];
        stale.state = 'superseded';
        stale.resolvedAt = this.now();
        fresh.createdAt = this.now();
        this.requests.push(fresh);
        return [
          { type: 'supersede', request: copyRequest(stale) },
          { type: 'create', request: copyRequest(fresh), replaces: stale.id },
        ];
      });
      return;
    }
    if (!told && stillStale()) await this.logUnanswerable(loop.note, id);
  }

  /**
   * Why a permission record stayed without an answer a phone can give, from one
   * more look: what failed and the screen as shapes, never its text.
   */
  private async logUnanswerable(note: TerminalPromptNote, id: string): Promise<void> {
    const screen = await this.readPromptScreenSafely(note.sessionId);
    if (!screen) return;
    const parsed = parseTerminalPrompt(screen.rows, parseOptsOf(screen)) ?? parsePlanPrompt(screen.rows, parseOptsOf(screen));
    const binding = this.bindingFor(note.sessionId, note, parsed && { parsed }, await this.toolUsesFor(note.sessionId, parsed && { parsed }));
    const why = !parsed ? 'no-dialog'
      : !parsed.active ? 'not-active'
        : !binding ? 'no-call'
          : !identityOf(this.buildTerminalPrompt(note, { parsed, mark: screen.mark, ...(screen.cols ? { cols: screen.cols } : {}), height: screen.rows.length }, binding))?.matched
            ? 'not-bound' : 'not-offered';
    this.deps.log?.(
      'info',
      `[approvals] terminal prompt screen shape outcome=${why} record=${id} session=${note.sessionId} `
        + (parsed ? `plan=${!!parsed.plan} top=${parsed.topRuleFound} boxed=${parsed.commandBoxed === true} cut=${parsed.cut} ` : '')
        + `drawn=${screen.rows.length} cols=${screen.cols ?? '-'} tail=[${askScreenShape(screen.rows, ASK_SHAPE_LOG_ROWS)}]`,
    );
  }

  /**
   * A key, click, release or wheel reached this pane. A pending answerable
   * `terminal_prompt` it overtook is refreshed once the input settles, so the
   * phone's list is current BEFORE anyone taps: a new record (new id, new
   * fingerprint, the reflex guard restarted) replaces it, provided the same
   * dialog is still up. At most one refresh per record every
   * TERMINAL_PROMPT_REFRESH_MIN_GAP_MS, so key auto-repeat cannot flood SSE.
   * Cheap for every other pane: one scan of the pending records.
   */
  noteFenceInput(sessionId: string): void {
    if (!this.answerablePrompt(sessionId)) return;
    this.scheduleRefresh(sessionId, TERMINAL_PROMPT_REFRESH_SETTLE_MS);
  }

  private answerablePrompt(sessionId: string): ApprovalRequest | undefined {
    return this.requests.find((r) => r.state === 'pending' && r.sessionId === sessionId
      && r.kind === 'terminal_prompt' && !!r.promptFingerprint && r.pressedAt === undefined && !r.step && !isNative(r));
  }

  private scheduleRefresh(sessionId: string, delayMs: number): void {
    this.refreshTimers.get(sessionId)?.();
    const schedule = this.deps.schedule ?? ((fn: () => Promise<void>, ms: number) => {
      const t = setTimeout(() => { void fn(); }, ms);
      t.unref?.();
      return () => clearTimeout(t);
    });
    this.refreshTimers.set(sessionId, schedule(() => {
      this.refreshTimers.delete(sessionId);
      return this.refreshTerminalPrompt(sessionId).catch((err: unknown) => {
        this.deps.log?.('warn', `[approvals] terminal prompt refresh failed for ${sessionId}: ${String(err)}`);
      });
    }, delayMs));
  }

  private async refreshTerminalPrompt(sessionId: string): Promise<void> {
    const record = this.answerablePrompt(sessionId);
    if (!record) return;
    const age = this.now() - record.createdAt;
    if (age < TERMINAL_PROMPT_REFRESH_MIN_GAP_MS) {
      this.scheduleRefresh(sessionId, TERMINAL_PROMPT_REFRESH_MIN_GAP_MS - age);
      return;
    }
    const current = this.deps.promptScreenMark?.(sessionId) ?? null;
    if (!current || current.keyInputRevision === record.keyRevisionAtCreate) return;
    // Only a dialog still up is refreshed; one the input dismissed is left to
    // the answered path and the screen check, as before.
    const live = await this.readActiveDialog(sessionId);
    if (!live) return;
    await this.supersedeWithFresh(record, await this.wholeDialog(sessionId, live));
  }

  /**
   * The pane's lone pending AskUserQuestion record, as a CANDIDATE for being
   * retired by another dialog — never retired on this alone.
   *
   * Esc on an AskUserQuestion rejects the tool: Claude Code sends no
   * PostToolUse for it and no Stop for the interrupt, so its `awaiting_input`
   * record stayed pending for the rest of the session (measured on 2.1.283),
   * and the next permission dialog found the pane "pending" and got no record.
   * A candidate is superseded only when a screen read proves its question is
   * gone (`questionGone`), so a subagent's permission request that lands while
   * the question is still up changes nothing.
   *
   * Only a lone `awaiting_input` qualifies — a gate or another terminal prompt
   * keeps today's first-record-wins rule — and never for the question's own
   * PermissionRequest (Claude fires it ~50 ms after the question's PreToolUse).
   */
  private staleQuestionFor(note: TerminalPromptNote): ApprovalRequest | undefined {
    if (note.toolName === 'AskUserQuestion') return undefined;
    const pending = this.requests.filter((r) => r.state === 'pending' && r.sessionId === note.sessionId && !isNative(r));
    // A question the stepwise driver is still typing into: its own keys take
    // the question off the screen (the review screen, the next tab). Once the
    // key that may submit it is in, a dialog for another tool is the proof
    // that the question is over, as for any other question.
    return pending.length === 1 && pending[0].kind === 'awaiting_input' && !typingAnswer(pending[0])
      ? pending[0]
      : undefined;
  }

  /**
   * True only when a fresh screen read shows the record's question is NOT on
   * screen (`questionOnScreen` → `absent`) and no picker is up at all
   * (askPickerOnScreen: a short pane can scroll the question's own rows off a
   * live picker, and a review screen draws the questions differently).
   * `declined`: the screen must also show Claude's report that a question was
   * declined. Unreadable, unprovable, or still there → false: a live question
   * is never retired on a guess.
   */
  private async questionGone(sessionId: string, id: string, opts: { declined?: boolean } = {}): Promise<boolean> {
    const record = this.requests.find((r) => r.id === id);
    if (!record || record.state !== 'pending') return false;
    const rows = await this.safeReadScreen(sessionId);
    return !!rows && rows.length > 0 && questionProof(rows, record) === 'absent' && !askPickerOnScreen(rows)
      && (!opts.declined || askDeclinedOnScreen(rows));
  }

  /**
   * Retire the pane's pending AskUserQuestion record when its question has
   * left the screen. HookIngest calls this when the agent starts another tool
   * (the permission gate's PreToolUse): that tool may belong to a subagent
   * while the question is still up, so the screen decides. Never rejects.
   */
  async retireStaleQuestion(sessionId: string): Promise<void> {
    try {
      const candidate = this.staleQuestionFor({ sessionId, agent: '', source: 'hook' });
      if (!candidate) return;
      const id = candidate.id;
      if (!(await this.questionGone(sessionId, id))) return;
      await this.mutate(() => this.expirePendingWhere((r) => r.id === id, 'prompt-gone'));
    } catch (err) {
      this.deps.log?.('warn', `[approvals] stale question check failed for ${sessionId}: ${String(err)}`);
    }
  }

  /**
   * Retire question record `id` (pinned when the key arrived) once the screen
   * shows it declined and gone. Only while nothing is answering it: a remote
   * answer owns its record from its first key, also once every key is typed,
   * and is checked again in the same synchronous block as the expiry.
   */
  private async retireDismissedQuestion(sessionId: string, id: string): Promise<void> {
    const untouched = (r: ApprovalRequest): boolean => r.id === id && r.state === 'pending' && !r.step && r.pressedAt === undefined;
    try {
      const candidate = this.staleQuestionFor({ sessionId, agent: '', source: 'hook' });
      if (!candidate || !untouched(candidate)) return;
      if (!(await this.questionGone(sessionId, id, { declined: true }))) return;
      await this.mutate(() => this.expirePendingWhere(untouched, 'prompt-gone'));
    } catch (err) {
      this.deps.log?.('warn', `[approvals] dismissed question check failed for ${sessionId}: ${String(err)}`);
    }
  }

  /**
   * A key that can close a dialog (a digit, Esc, Enter) reached the pane at the
   * desk. Esc on an AskUserQuestion sends no hook at all (no PostToolUse, no
   * Stop: measured on 2.1.283 and again on 2.1.296), so its record stayed
   * pending until another tool started, a card every phone answer only learns
   * is gone. A moment later (QUESTION_DISMISS_CHECK_MS), the question record
   * that was pending when the key arrived is retired when the screen shows it
   * declined and gone (retireDismissedQuestion). An answer at the desk draws
   * "User answered" instead and is left to its own PostToolUse.
   */
  noteDialogKey(sessionId: string): void {
    const pending = this.requests.find((r) => r.state === 'pending' && r.sessionId === sessionId && r.kind === 'awaiting_input');
    if (!pending) return;
    const id = pending.id;
    const schedule = this.deps.schedule ?? ((fn: () => Promise<void>, ms: number) => {
      const t = setTimeout(() => { void fn(); }, ms);
      t.unref?.();
      return () => clearTimeout(t);
    });
    schedule(() => this.retireDismissedQuestion(sessionId, id), QUESTION_DISMISS_CHECK_MS);
  }

  /** Screen-backed records only: a native decision does not hold the pane's screen. */
  private hasPending(sessionId: string): boolean {
    return this.requests.some((r) => r.state === 'pending' && r.sessionId === sessionId && !isNative(r));
  }

  private inCooldown(sessionId: string, dialogKey: string | undefined): boolean {
    const quiet = this.terminalPromptQuiet.get(sessionId);
    return !!quiet && this.now() < quiet.until && quiet.dialogKey === (dialogKey ?? '');
  }

  /**
   * The tool call the dialog should be for: the transcript's pending
   * `tool_use` first (it is the agent's own record, and its id binds one
   * dialog instance), else the pane's ONE pending PermissionRequest (the
   * hook's `tool_input`; Claude Code 2.1.283 often writes the `tool_use` to
   * the transcript only after the dialog is answered). A note's own input
   * that is not such evidence (another session, two pending) is a label for
   * the card, never a binding.
   *
   * A subagent's dialog (`parsed`: its title says so, or its title is off the
   * screen) is the exception when the hook named the subagent: its call is in
   * that subagent's own transcript, never in the lead's (agentBinding).
   */
  private bindingFor(sessionId: string, note: TerminalPromptNote, read: Pick<DialogRead, 'parsed' | 'shown'> | null, uses: SessionToolUses | null): ToolCallBinding | null {
    const parsed = read?.parsed ?? null;
    const evidence = this.soleEvidence(sessionId);
    const fromAgent = !!parsed && !parsed.plan && parsed.topRuleFound && titleFromSubagent(parsed.title);
    if (evidence?.agentId && fromAgent) return agentBinding(evidence, evidence.agentId, uses);
    let pending: PendingToolUse | null = null;
    try {
      pending = this.deps.pendingToolUse?.(sessionId) ?? null;
    } catch (err) {
      this.deps.log?.('warn', `[approvals] transcript read failed for ${sessionId}: ${String(err)}`);
    }
    // Parallel calls: the newest pending call need not be the one the dialog
    // asks about. When the hook names another tool, the record takes the
    // hook's name (it labelled a Grep dialog with the MCP call made beside it)
    // but is never answerable: the hook's own evidence cannot be tied to a
    // call by id while another unanswered call stands, and a re-proof would
    // fail on that call and loop. The supersede path builds through here too.
    if (pending && note.toolName && pending.name !== note.toolName) {
      return { name: note.toolName, input: note.toolInput ?? {}, unbindable: true };
    }
    if (pending) {
      return {
        id: pending.id,
        name: pending.name,
        input: pending.input,
        ...(pending.unanswered !== undefined ? { unanswered: pending.unanswered } : {}),
        // Without its title, the dialog may be a subagent's.
        ...(uses && (!parsed?.topRuleFound || read?.shown) ? { rivals: rivalsOf(uses, undefined, pending.id) } : {}),
      };
    }
    if (evidence) {
      return {
        name: evidence.name,
        input: evidence.input,
        ...(evidence.promptId ? { promptId: evidence.promptId } : {}),
        // The dialog is the lead's, or does not show whose it is; the request is a subagent's.
        // Or the dialog is a subagent's, and the request names none.
        ...(parsed && (evidence.agentId || fromAgent) ? { unbindable: true } : {}),
        ...(read?.shown ? { rivals: uses && rivalsOf(uses, undefined, undefined) } : {}),
      };
    }
    if (note.toolInput && note.toolName) return { name: note.toolName, input: note.toolInput, unbindable: true };
    return null;
  }

  /**
   * What waits in the pane's Claude session, read now: for a subagent's dialog,
   * or one whose title is off the screen, or with more than one request pending.
   * Null where nothing rests on it. On the way, requests that are over go (dropSettled).
   */
  private async toolUsesFor(sessionId: string, read: Pick<DialogRead, 'parsed' | 'shown'> | null): Promise<SessionToolUses | null> {
    const asked = this.permissionEvidence.get(sessionId) ?? [];
    const needed = asked.length > 1 || asked.some((e) => e.agentId) || (read !== null && !read.parsed.plan && (!read.parsed.topRuleFound || read.shown !== undefined));
    if (!needed || !this.deps.sessionToolUses) return null;
    let uses: SessionToolUses | null = null;
    try {
      uses = await this.deps.sessionToolUses(sessionId, new Set(asked.flatMap((e) => e.agentId ?? [])));
    } catch (err) {
      this.deps.log?.('warn', `[approvals] transcripts of ${sessionId} could not be read: ${String(err)}`);
    }
    if (uses) this.dropSettled(sessionId, uses);
    return uses ?? { lead: 'unreadable', agents: 'unreadable' };
  }

  /**
   * Drop the requests that are over: not every one had a card that was proven to
   * be its and settled, and left here it would be a second pending request for
   * good. Over is only what the asker's own transcript says: a result for that
   * very call, or a message begun after the request. A call that is not in it may
   * not be written yet (2.1.283 writes some only once they are answered).
   */
  private dropSettled(sessionId: string, uses: SessionToolUses): void {
    const gone = new Set<PermissionEvidence>();
    const asked = this.permissionEvidence.get(sessionId) ?? [];
    for (const e of asked) {
      const calls = !e.agentId ? uses.lead : uses.agents === 'unreadable' ? 'unreadable' : uses.agents.get(e.agentId);
      if (gone.has(e) || !calls || calls === 'unreadable') continue;
      // The same call may have been asked for twice: each result ends one.
      const twins = asked.filter((t) => !gone.has(t) && t.agentId === e.agentId && t.inputHash === e.inputHash && t.name === e.name);
      const waiting = calls.waiting.filter((c) => sameRequest(c, e)).length;
      const results = calls.done.filter((c) => sameRequest(c, e) && c.at !== undefined && c.at > e.at && !this.settledCalls.has(c.id));
      const over = calls.since !== undefined && calls.since > e.at;
      if (twins.length <= waiting || (!over && results.length === 0)) continue;
      gone.add(e);
      if (!over) this.settledCalls.add(results[0]!.id);
    }
    if (gone.size > 0) this.keepEvidence(sessionId, (e) => !gone.has(e));
  }

  /**
   * The ACTIVE dialog on the pane's screen, or null. Read a few times: the
   * PermissionRequest hook can land before the dialog is drawn.
   *
   * With no active dialog on any read, an ExitPlanMode dialog the parser does
   * not read as active (its footer wrapped onto a third row, a status row
   * drawn under it) is returned instead. The record built from it names
   * ExitPlanMode and is never answerable, so typed keys stay locked: a record
   * that names no tool would let a lone Enter land on the dialog's first row,
   * which switches the session's permission mode.
   */
  private async readDialogForCreation(sessionId: string): Promise<DialogRead | null> {
    if (!this.deps.readPromptScreen) return null;
    const delay = this.deps.promptReadDelay
      ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    let shownPlan: DialogRead | null = null;
    for (let attempt = 1; attempt <= TERMINAL_PROMPT_CREATE_READS; attempt++) {
      const readAt = this.now();
      const screen = await this.readPromptScreenSafely(sessionId);
      const read = screen ? this.parseActiveDialog(screen) : null;
      if (read) return { ...read, readAt };
      const plan = screen ? parsePlanPrompt(screen.rows, parseOptsOf(screen)) : null;
      // A later read that shows no plan: it is gone. An unreadable one tells nothing.
      if (screen) shownPlan = plan ? { parsed: plan, mark: screen.mark, ...(screen.cols ? { cols: screen.cols } : {}), height: screen.rows.length, readAt } : null;
      if (attempt < TERMINAL_PROMPT_CREATE_READS) await delay(TERMINAL_PROMPT_CREATE_READ_GAP_MS);
    }
    return shownPlan;
  }

  private tallState(sessionId: string): 'ready' | 'busy' | 'never' {
    return this.deps.readTallPrompt ? this.deps.tallPromptState?.(sessionId) ?? 'ready' : 'never';
  }

  /**
   * The same dialog read whole. Where its top is scrolled off, the agent draws
   * it on a taller screen for a moment: only for a pending request a dialog can be
   * bound to (no Edit), once for a card, and again right before a key (`again`), which never rests on an
   * earlier look. The pane has its size back when this resolves, and must still
   * show the very screen the whole dialog ends with. Any doubt: as it was read.
   */
  private async wholeDialog(sessionId: string, read: DialogRead, opts: { again?: true } = {}): Promise<DialogRead> {
    const { parsed, mark } = read;
    const asked = this.askedNow(sessionId);
    if (!this.deps.readTallPrompt || this.tallState(sessionId) === 'never' || parsed.plan || parsed.topRuleFound
      || !(this.permissionEvidence.get(sessionId) ?? []).some((e) => hasKnownDialog(e.name))) return read;
    const of = [parsed.fingerprint, mark.incarnation, read.cols, read.height, asked].join('|');
    let known = this.tallReads.get(sessionId);
    if (known?.of !== of) {
      known = { of, looks: 0 };
      this.tallReads.set(sessionId, known);
    }
    if (!opts.again && known.whole) return { ...read, parsed: known.whole, shown: parsed };
    if (!opts.again && known.looks >= TALL_LOOKS_MAX) return read;
    const before = await this.readPromptScreenSafely(sessionId);
    if (!before || this.parseActiveDialog(before)?.parsed.fingerprint !== parsed.fingerprint) return read;
    let tall: Awaited<ReturnType<NonNullable<ApprovalRegistryDeps['readTallPrompt']>>> = null;
    try {
      tall = await this.deps.readTallPrompt(sessionId);
    } catch (err) {
      this.deps.log?.('warn', `[approvals] whole dialog of ${sessionId} could not be read: ${String(err)}`);
    }
    if (tall === 'busy') return read;
    known.looks++;
    const readAt = this.now();
    const after = await this.readPromptScreenSafely(sessionId);
    const shown = after && this.parseActiveDialog(after);
    const whole = tall && parseTerminalPrompt(tall.rows, { cols: tall.cols });
    if (!tall || !after || !shown || !whole?.active || !whole.topRuleFound || whole.plan
      || shown.parsed.fingerprint !== parsed.fingerprint || this.askedNow(sessionId) !== asked
      // Nothing was drawn since the pane had its size back: it is still that dialog's end.
      || after.mark.bytes !== tall.bytes
      || after.mark.incarnation !== mark.incarnation || after.mark.keyInputRevision !== mark.keyInputRevision
      || !endsWithScreen(tall.rows, before.rows) || !endsWithScreen(tall.rows, after.rows)) {
      this.deps.log?.('info', `[approvals] the dialog on ${sessionId} did not come out whole on a taller screen (look ${known.looks})`);
      return shown ? { ...shown, readAt } : read;
    }
    this.deps.log?.('info', `[approvals] the dialog on ${sessionId} was read whole on a taller screen (${opts.again ? 'before a key' : 'for its card'})`);
    known.whole = whole;
    return { ...shown, readAt, parsed: whole, shown: shown.parsed };
  }

  /** One screen read, parsed. Outside the mutation chain: a render can take seconds. */
  private async readActiveDialog(sessionId: string): Promise<DialogRead | null> {
    const readAt = this.now();
    const screen = await this.readPromptScreenSafely(sessionId);
    const read = screen ? this.parseActiveDialog(screen) : null;
    return read ? { ...read, readAt } : null;
  }

  /**
   * For a watch over a pane that is not awaiting (nothing else tells it that a
   * dialog was answered): when the dialog on screen is another one than the
   * pane's card is for, the card becomes that one's. One whose answer was sent
   * is settled, and the dialog there now gets a card of its own.
   */
  async followReplacedPrompt(sessionId: string): Promise<void> {
    const record = this.requests.find((r) => r.state === 'pending' && r.sessionId === sessionId && r.kind === 'terminal_prompt' && !isNative(r));
    const identity = record && identityOf(record);
    if (!record || !identity?.screenFp) return;
    const live = await this.readActiveDialog(sessionId);
    if (!live || [identity.screenFp, identity.shownFp].includes(live.parsed.fingerprint) || record.state !== 'pending') return;
    if (record.pressedAt === undefined) {
      await this.supersedeWithFresh(record, await this.wholeDialog(sessionId, live));
      return;
    }
    await this.expireForSession(sessionId, 'screen-cleared', 'terminal_prompt');
    await this.noteTerminalPrompt({
      sessionId, agent: record.agent, ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}), source: 'detector',
    });
  }

  /**
   * True only when a fresh read of the pane shows readable rows and no dialog
   * on them. An unreadable or blank screen is not evidence: false.
   * For a caller that learned a dialog closed from something other than the
   * screen (the Moa pane's main-side flag) and must not expire on that alone.
   *
   * Presence, not answerability: a dialog the parser does not read as active
   * (its footer wrapped, a status row drawn under it) is still up while its
   * cursor row owns the bottom of the screen, so the looser screen checks the
   * awaiting-state verifier uses count too. One read is one sample; the caller
   * wants a few in a row before it believes the dialog is gone.
   */
  async dialogGoneFromScreen(sessionId: string): Promise<boolean> {
    const at = this.now();
    const screen = await this.readPromptScreenSafely(sessionId);
    if (!screen || !screen.rows.some((row) => row.trim().length > 0)) return false;
    const gone = this.parseActiveDialog(screen) === null && !screenShowsActiveDialog(screen.rows) && !screenShowsPermissionDialog(screen.rows);
    const before = this.noDialogAt.get(sessionId);
    if (gone) {
      this.noDialogAt.set(sessionId, at);
      this.tallReads.delete(sessionId);
    }
    else this.noDialogAt.delete(sessionId);
    // Twice in a row: whoever asked well before the first of the two no longer
    // waits. No hook tells that a subagent was stopped, or that its dialog was
    // answered at the desk, and its request would stand in the way of every
    // later Allow. (A transcript cannot tell either: an allowed call that runs
    // looks like one that waits.)
    if (gone && before !== undefined) this.keepEvidence(sessionId, (e) => e.at > before - REQUEST_DRAWN_MS);
    return gone;
  }

  /** Is a PermissionRequest of a subagent pending on this pane? Nothing but the screen may tell its end (dialogGoneFromScreen). */
  subagentAsks(sessionId: string): boolean {
    return (this.permissionEvidence.get(sessionId) ?? []).some((e) => e.agentId !== undefined);
  }

  /** This subagent's run is over (its SubagentStop): it waits for nothing. */
  endAgent(sessionId: string, agentId: string): void {
    this.keepEvidence(sessionId, (e) => e.agentId !== agentId);
  }

  /** The bytes that press `key` in this pane (a win32 Esc record on Windows, #1915). */
  private answerBytes(sessionId: string, key: string): string {
    return encodeAnswerKey(key, this.deps.win32Input?.(sessionId) === true);
  }

  private async readPromptScreenSafely(
    sessionId: string,
  ): Promise<PromptScreen | null> {
    try {
      return (await this.deps.readPromptScreen?.(sessionId)) ?? null;
    } catch (err) {
      this.deps.log?.('warn', `[approvals] prompt screen read failed for ${sessionId}: ${String(err)}`);
      return null;
    }
  }

  private parseActiveDialog(screen: PromptScreen): DialogRead | null {
    const opts = parseOptsOf(screen);
    const parsed = parseTerminalPrompt(screen.rows, opts);
    const geometry = { ...(screen.cols ? { cols: screen.cols } : {}), height: screen.rows.length };
    if (parsed && parsed.active) return { parsed, mark: screen.mark, ...geometry };
    // Claude's ExitPlanMode dialog has a shape of its own (see parsePlanPrompt).
    const plan = parsePlanPrompt(screen.rows, opts);
    return plan && plan.active ? { parsed: plan, mark: screen.mark, ...geometry } : null;
  }

  /** A fresh `terminal_prompt` record from what was read and what it binds to. */
  private buildTerminalPrompt(
    note: TerminalPromptNote,
    read: DialogRead | null,
    binding: ToolCallBinding | null,
  ): ApprovalRequest {
    if (read?.parsed.plan) return this.buildPlanPrompt(note, read, binding);
    const parsed = read?.parsed ?? null;
    const command = binding ? commandOfToolInput(binding.name, binding.input) : undefined;
    const webSearch = binding?.name === 'WebSearch' ? webSearchDetail(binding.input) : undefined;
    const toolName = binding?.name ?? note.toolName ?? (parsed ? toolOfDialog(parsed) : undefined);
    const sandboxInput = binding?.input['dangerouslyDisableSandbox'];
    const call = binding && !binding.unbindable ? dialogCallOf(binding.name, binding.input) : null;
    const topCut = !!parsed && !parsed.topRuleFound;
    const mark = read?.mark ?? this.deps.promptScreenMark?.(note.sessionId) ?? null;
    const hookMark = this.soleEvidence(note.sessionId)?.mark;
    const bound = !!read && !!parsed && !!binding && !!call && nobodyElseFits(read, call.command, binding.rivals) && (binding.id && binding.agentId
      // By the id of the call in the subagent's own transcript, which the pane's
      // ONE pending PermissionRequest names (agentBinding), on the same PTY. The
      // dialog is on screen whole: its title says that a subagent asks and for
      // which tool, its rows spell the whole command.
      ? this.evidenceAgrees(note.sessionId, binding)
        && !!mark && hookMark?.incarnation === mark.incarnation
        && toolOfDialog(parsed) === binding.name
        && dialogMatchesToolCall(parsed, call)
      : binding.id
      // By the transcript's own call id. The hook's evidence, when there is
      // any, must name the same call. A dialog whose top scrolled off also
      // needs that evidence and the call to be provably the only one pending:
      // an unanswered tool_use is also what a RUNNING tool looks like, and its
      // output can print a question, options and a footer under its tail.
      // The transcript is the lead's: a subagent's dialog never binds to its
      // call, however alike the two calls are.
      ? !titleFromSubagent(parsed.title)
        && ((this.permissionEvidence.get(note.sessionId) ?? []).length === 0 || this.evidenceAgrees(note.sessionId, binding))
        && (parsed.topRuleFound
          ? dialogMatchesToolCall(parsed, call)
          : binding.unanswered === 1
            && this.evidenceAgrees(note.sessionId, binding)
            && dialogMatchesToolCall(parsed, call, { topCut: true }))
      // By the pane's ONE pending PermissionRequest (bindingFor): the dialog's
      // title names its tool, no key reached the pane and the PTY is the same
      // since the hook arrived, and the rows spell the hook's whole command.
      : this.evidenceAgrees(note.sessionId, binding)
        && !!mark && !!this.soleEvidence(note.sessionId)?.mark
        && this.soleEvidence(note.sessionId)!.mark!.keyInputRevision === mark.keyInputRevision
        && this.soleEvidence(note.sessionId)!.mark!.incarnation === mark.incarnation
        && toolOfDialog(parsed) === binding.name
        && dialogMatchesToolCall(parsed, call, { topCut })
    );
    // The title says where a command runs. With it off the screen, only a call
    // whose every input is known says it instead; another one can be declined.
    const placeKnown = !topCut || Object.keys(binding?.input ?? {}).every((key) => SHOWN_COMMAND_INPUTS.has(key));
    // Where a dialog can be read whole, one that was not gets no key but Esc.
    const seenWhole = !topCut || this.tallState(note.sessionId) === 'never';
    const answer = bound && placeKnown && seenWhole ? terminalPromptAnswerability(parsed) : null;
    const answerable = !!answer?.answerable;
    // The bound call's own input is the source of the summary. A WebSearch
    // domain filter shows next to its query. Unbound, the card must show what
    // the screen shows: typed keys answer that screen, and the call the note
    // names may be another one (a second subagent's). The screen's rows are
    // read as a command only when the dialog names its tool; the note's input
    // and summary are the fallbacks.
    const callSummary = boundRecordText(command && webSearch ? `${command} (${webSearch})` : command, TERMINAL_PROMPT_SUMMARY_MAX);
    const screenSummary = parsed ? boundRecordText(parsed.commandText, TERMINAL_PROMPT_SUMMARY_MAX) : undefined;
    const summaryFromCall = bound || !parsed || toolOfDialog(parsed) === undefined;
    const summary = (summaryFromCall
      ? callSummary ?? screenSummary
      : screenSummary ?? callSummary)
      ?? note.summary;
    // The phone card shows no title: a dialog that runs the call outside the
    // sandbox is flagged critical, so the approver gets the louder treatment
    // the terminal's "(unsandboxed)" title gives the person at the desk. With
    // that title off the screen, the call's own input says it.
    const risky = terminalPromptTextRisk(command, summary, parsed?.reason) || titleSaysUnsandboxed(parsed?.title)
      || (topCut && sandboxInput !== undefined && sandboxInput !== false);
    // The hook's package line, only on a record whose card shows the call the
    // line was read from: an unbound dialog's summary is the screen's, which
    // may be another call's.
    const newPackages = summaryFromCall && callSummary !== undefined && note.packageCheck
      && command !== undefined && command === note.packageCheck.command
      ? sanitizeNewPackages(note.packageCheck.newPackages)
      : undefined;
    const inputHash = binding && !binding.unbindable ? toolInputHash(binding.input) : undefined;
    // An unbound dialog need not be the pending request's: with no hook of its
    // own, all that is known is that some subagent asks.
    const askedBy = (bound ? binding?.agentId : undefined) ?? note.agentId
      ?? (parsed?.title !== undefined && titleFromSubagent(parsed.title) ? SOME_AGENT : binding?.agentId);
    const evidence = bound ? this.soleEvidence(note.sessionId)?.seq : undefined;
    const record: WithIdentity = {
      id: this.newId(),
      sessionId: note.sessionId,
      ...(note.workspaceId ? { workspaceId: note.workspaceId } : {}),
      agent: note.agent,
      kind: 'terminal_prompt',
      ...(toolName ? { toolName } : {}),
      ...(summary ? { summary } : {}),
      ...(newPackages ? { newPackages } : {}),
      ...(risky ? { risk: 'critical' as const } : {}),
      ...(answerable && parsed && read
        ? {
            // Only on a record a key at the desk refreshes (noteFenceInput):
            // that key stops Claude's countdown, and the refresh drops it.
            ...(parsed.autoDenyRemainingMs !== undefined
              ? { autoDenyAt: new Date((read.readAt ?? this.now()) + parsed.autoDenyRemainingMs).toISOString() }
              : {}),
            question: parsed.question,
            ...(parsed.reason ? { reason: parsed.reason } : {}),
            choices: answer!.choices,
            promptFingerprint: bindFingerprint(parsed.fingerprint, binding?.id, read.mark.keyInputRevision, inputHash),
            ...(binding?.id ? { toolUseId: binding.id } : {}),
            keyRevisionAtCreate: read.mark.keyInputRevision,
          }
        : {}),
      dialogKey: `${parsed?.fingerprint ?? '-'}|${binding?.id ?? '-'}`,
      createdAt: this.now(),
      state: 'pending',
    };
    // Non-enumerable: a spread copy (list results, event payloads) never
    // carries it, so the full command stays inside the registry.
    const identity: TerminalPromptIdentity = {
      ...(parsed ? { screenFp: parsed.fingerprint } : {}),
      ...(read?.shown ? { shownFp: read.shown.fingerprint } : {}),
      ...(mark ? { mark: { keyInputRevision: mark.keyInputRevision, incarnation: mark.incarnation } } : {}),
      ...(call && inputHash
        ? {
            call: {
              ...call,
              ...(binding?.id ? { id: binding.id } : {}),
              ...(binding?.agentId ? { agentId: binding.agentId } : {}),
              ...(binding?.promptId ? { promptId: binding.promptId } : {}),
              inputHash,
              ...(binding ? { inputKeys: Object.keys(binding.input) } : {}),
            },
          }
        : {}),
      ...(askedBy ? { askedBy } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      matched: bound,
      topCut: bound && topCut,
      ...(bound && binding && this.evidenceAgrees(note.sessionId, binding) && this.soleEvidence(note.sessionId)?.ruleSuggestion
        ? { ruleSuggestion: this.soleEvidence(note.sessionId)!.ruleSuggestion }
        : {}),
    };
    Object.defineProperty(record, IDENTITY, { value: identity, enumerable: false });
    if (parsed && read && parsed.options.length > 0) this.rememberDialogRead(record.id, parsed.options, read.mark);
    return record;
  }

  /** Keep the dialog read a record was built from (see dialogReads), bounded. */
  private rememberDialogRead(id: string, options: readonly DeskDialogOption[], mark: PromptScreenMark): void {
    this.dialogReads.set(id, {
      options: options.map((o) => ({ key: o.key, label: o.label, selected: o.selected, ...(o.cut ? { cut: true as const } : {}) })),
      mark: { bytes: mark.bytes, keyInputRevision: mark.keyInputRevision, incarnation: mark.incarnation },
    });
    if (this.dialogReads.size > DIALOG_READS_MAX) this.dialogReads.delete(this.dialogReads.keys().next().value as string);
  }

  /**
   * A key typed into the pane answered `r`: it says so (`settledBy`), and
   * which option the key picked when that is known (deskPick). Never a guess.
   */
  private settleAtDesk(r: ApprovalRequest, desk: DeskAnswer): void {
    r.settledBy = 'desk';
    const pick = deskPick(desk, this.dialogReads.get(r.id));
    if (!pick) return;
    if (pick.declined) {
      r.choiceScope = 'deny';
      return;
    }
    if (pick.key) this.recordChoice(r, pick.key, pick.label, pick.cut);
  }

  /** The picked option on the record: its key, label, scope and rule. Display-only. */
  private recordChoice(r: ApprovalRequest, key: string, label: string | undefined, cut?: boolean): void {
    r.selectedChoiceKey = key;
    const shown = boundRecordText(label, TERMINAL_PROMPT_SUMMARY_MAX);
    if (shown) r.choiceLabel = shown;
    let scope = optionScope(label, r.agent, cut);
    // Claude's own offer for the bound call decides where the rule goes: one
    // it holds for the session only is not a saved rule, whatever the label.
    const offered = identityOf(r)?.ruleSuggestion;
    if (scope === 'rule' && offered?.sessionOnly) scope = 'session';
    if (scope) r.choiceScope = scope;
    if (scope !== 'rule') return;
    const rule = offered ? offered.rule : ruleFromLabel(label, cut);
    if (rule) r.savedRule = rule;
  }

  /**
   * A `terminal_prompt` for Claude's ExitPlanMode dialog. Bound like a
   * permission dialog — to the transcript's pending `ExitPlanMode` call (the
   * hook's evidence, when there is any, naming the same call), or to the
   * pane's one pending PermissionRequest for it with no key since it arrived
   * — but the screen is not asked to spell the plan: the dialog shows it
   * rendered, and the call's whole input is in the fingerprint instead.
   *
   * Answerable (a `plan` form for `decision-v2` clients) only when bound, the
   * dialog was read whole and active, both the manual-approve row and the
   * feedback row are on it, no row would switch the session to bypass
   * permissions, and the `stepwise` channel is on. Never any `choices`: a
   * shipped phone keeps the informational card (and its decline).
   */
  private buildPlanPrompt(note: TerminalPromptNote, read: DialogRead, binding: ToolCallBinding | null): ApprovalRequest {
    const { parsed, mark } = read;
    const plan = parsed.plan!;
    const planText = typeof binding?.input['plan'] === 'string' ? binding.input['plan'] : undefined;
    const summary = boundRecordText(planText?.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, ''), TERMINAL_PROMPT_SUMMARY_MAX)
      ?? note.summary;
    const planCall = !!binding && !binding.unbindable && binding.name === 'ExitPlanMode';
    const evidence = this.soleEvidence(note.sessionId);
    const bound = planCall && (binding.id
      ? (this.permissionEvidence.get(note.sessionId) ?? []).length === 0 || this.evidenceAgrees(note.sessionId, binding)
      : this.evidenceAgrees(note.sessionId, binding)
        && !!evidence?.mark
        && evidence.mark.keyInputRevision === mark.keyInputRevision
        && evidence.mark.incarnation === mark.incarnation);
    const inputHash = planCall ? toolInputHash(binding.input) : undefined;
    // The phone shows the plan from the call (Claude puts the text of its plan
    // file there): without it there is nothing a person could approve.
    const answerable = bound && !!planText?.trim() && parsed.active && !parsed.cut && !!plan.approve && !!plan.feedback && !plan.bypass
      && this.decisionChannels().stepwise;
    const fingerprint = answerable ? bindFingerprint(parsed.fingerprint, binding?.id, mark.keyInputRevision, inputHash) : undefined;
    const record: WithIdentity = {
      id: this.newId(),
      sessionId: note.sessionId,
      ...(note.workspaceId ? { workspaceId: note.workspaceId } : {}),
      agent: note.agent,
      kind: 'terminal_prompt',
      // The screen is a plan dialog, whatever call it failed to bind to.
      toolName: 'ExitPlanMode',
      ...(summary ? { summary } : {}),
      ...(answerable && fingerprint
        ? {
            question: parsed.question,
            channel: 'fenced-keys' as const,
            form: {
              v: 1 as const,
              kind: 'plan' as const,
              actions: [
                { id: PLAN_ACTION_APPROVE, label: plan.approve!.label },
                { id: PLAN_ACTION_FEEDBACK, label: plan.feedback!.label, needsText: true as const },
              ],
            },
            formFingerprint: fingerprint,
            // The same hash, so the paths that key on `promptFingerprint`
            // (the refresh after a key, decline's echo) treat it as bound.
            promptFingerprint: fingerprint,
            ...(binding?.id ? { toolUseId: binding.id } : {}),
            keyRevisionAtCreate: mark.keyInputRevision,
          }
        : {}),
      dialogKey: `${parsed.fingerprint}|${binding?.id ?? '-'}`,
      createdAt: this.now(),
      state: 'pending',
    };
    const identity: TerminalPromptIdentity = {
      screenFp: parsed.fingerprint,
      mark: { keyInputRevision: mark.keyInputRevision, incarnation: mark.incarnation },
      ...(planCall && inputHash
        ? {
            call: {
              name: binding.name,
              // The whole plan: what `GET /api/approvals/:id/detail` serves.
              command: planText ?? '',
              ...(binding.id ? { id: binding.id } : {}),
              ...(binding.promptId ? { promptId: binding.promptId } : {}),
              inputHash,
              inputKeys: Object.keys(binding.input),
            },
          }
        : {}),
      matched: bound,
      topCut: false,
    };
    Object.defineProperty(record, IDENTITY, { value: identity, enumerable: false });
    // A key typed into the pane is read against this read too (deskAnswer.ts).
    if (parsed.options.length > 0) this.rememberDialogRead(record.id, parsed.options, mark);
    return record;
  }

  /**
   * The turn this pane was blocked on is over (hook `agent.stop`), the pane
   * started a fresh session (`agent.session_start`), or the pane is gone. Any
   * pending request on it is answered-or-abandoned either way — nobody is
   * waiting on that keystroke anymore.
   *
   * `agent.subagent_stop` deliberately does NOT expire: a subagent finishing
   * says nothing about the main agent's question still sitting on screen.
   *
   * `kind` narrows the sweep to one record kind. A locally answered
   * AskUserQuestion says nothing about a permission gate the same turn opened
   * in parallel, and expiring one drops its waiter (see expirePendingWhere) —
   * the tool falls back to the local prompt while the phone operator, watching
   * only the phone, sees the card vanish. That is the exact harm the supersede
   * rule in noteHookAwaitingInput already refuses to cause; the sweep has to
   * refuse it too. Omitted ⇒ every kind, which is what the turn/pane-lifecycle
   * callers want.
   *
   * Returns the settled promise for the same reason noteHookAwaitingInput does.
   */
  expireForSession(
    sessionId: string,
    reason: ApprovalExpiryReason,
    kind?: ApprovalRequest['kind'],
    answered?: Readonly<Record<string, string>>,
    desk?: DeskAnswer,
  ): Promise<void> {
    // Stamped at call time. The cooldown remembers WHICH dialog was released,
    // so only a repeat of that same dialog is held back.
    const seqs = reason === 'prompt-submitted' ? this.turnSeq : this.sweepSeq;
    seqs.set(sessionId, (seqs.get(sessionId) ?? 0) + 1);
    // The turn, the session or the pane is over: no PermissionRequest from it
    // is pending any more. (A dialog leaving the screen settles its record,
    // which prunes that record's own evidence — see pruneEvidence.) A prompt
    // ends only what the lead asked: Claude Code also submits one by itself, to
    // tell the lead that a subagent ended, with another one's dialog up.
    if (reason === 'prompt-submitted') {
      this.keepEvidence(sessionId, (e) => e.agentId !== undefined);
    } else if (reason !== 'screen-cleared' && reason !== 'answered-locally' && reason !== 'prompt-gone') {
      this.permissionEvidence.delete(sessionId);
    }
    if (reason === 'screen-cleared') {
      const released = this.requests.find(
        (r) => r.state === 'pending' && r.sessionId === sessionId && r.kind === 'terminal_prompt' && !isNative(r),
      );
      const previous = this.terminalPromptQuiet.get(sessionId);
      const stillQuiet = previous && this.now() < previous.until ? previous.dialogKey : undefined;
      this.terminalPromptQuiet.set(sessionId, {
        until: this.now() + TERMINAL_PROMPT_COOLDOWN_MS,
        // No record to name (its re-creation was the one held back): keep the
        // dialog the window is already about.
        dialogKey: released?.dialogKey ?? stillQuiet ?? '',
      });
    } else if (reason === 'pane-gone') {
      this.terminalPromptQuiet.delete(sessionId);
      this.refreshTimers.get(sessionId)?.();
      this.refreshTimers.delete(sessionId);
    }
    return this.mutate(() => this.expirePendingWhere(
      (r) => r.sessionId === sessionId && (kind === undefined || r.kind === kind),
      reason,
      answered,
      reason === 'answered-locally' ? desk : undefined,
    ));
  }

  /**
   * The lead's turn is over while these subagents (the Stop hook's
   * `background_tasks`) still run: everything of the pane expires as at any
   * turn's end, but not what one of them asks. Its dialog stays up, and its
   * PermissionRequest is sent only once. True when such a card stays, or is
   * still being made: whoever called watches the screen for its end, as no turn
   * of the lead says it.
   */
  endTurnBehindAgents(sessionId: string, running: readonly string[]): boolean {
    // Not by `running`: it need not name a subagent's own subagents (dropSettled).
    this.keepEvidence(sessionId, (e) => e.agentId !== undefined);
    this.turnSeq.set(sessionId, (this.turnSeq.get(sessionId) ?? 0) + 1);
    const stays = (r: ApprovalRequest): boolean => r.pressedAt === undefined && [SOME_AGENT, ...running].includes(identityOf(r)?.askedBy ?? '');
    void this.mutate(() => this.expirePendingWhere((r) => r.sessionId === sessionId && !stays(r), 'turn-ended'));
    return this.subagentAsks(sessionId) || this.requests.some((r) => r.state === 'pending' && r.sessionId === sessionId && stays(r));
  }

  /**
   * Expire ONE record by id. The gate broker calls this when it defers a gate
   * (#783): the tool has already fallen through to the local prompt, so the
   * card must stop being answerable — otherwise a late tap gets a success
   * receipt for a decision that changed nothing. Runs through the same
   * serialized CAS, so a phone answer that already won finds nothing pending.
   */
  expireById(id: string, reason: ApprovalExpiryReason): Promise<void> {
    return this.mutate(() => this.expirePendingWhere((r) => r.id === id, reason));
  }

  /**
   * The desktop answered a card on the `none` channel, straight to the agent
   * (chat v2's `answerDesktopOnly`). A `viewOnly` one is resolved by the
   * desktop, as `answerNativeFromDesktop` leaves any other; one made while
   * native decisions were off expires.
   */
  settleFromDesktop(sessionId: string, native: NativeDecisionRef, decision: ApprovalDecision): Promise<void> {
    const key = nativeKey(native);
    const record = this.requests.find((r) => r.state === 'pending' && r.viewOnly && r.sessionId === sessionId && r.native && nativeKey(r.native) === key);
    if (!record) return this.expireNative(sessionId, native, 'answered-locally');
    return this.mutate(() => {
      if (record.state !== 'pending') return [];
      record.state = 'resolved';
      record.decision = decision;
      record.resolvedBy = 'desktop';
      record.resolvedAt = this.now();
      this.deps.log?.('info', `[approvals] native answer outcome=answered record=${record.id} session=${sessionId} adapter=${native.adapter} via=desktop by="desktop" fp=${(record.formFingerprint ?? '').slice(0, 8) || '-'}`);
      return [{ type: 'resolve', request: copyRequest(record) }];
    });
  }

  /**
   * The agent's own server reports that one native request is settled — it
   * was answered somewhere other than through this registry, its turn ended,
   * or the channel to it is gone. The one path that expires a native record
   * for `answered-locally`: `expireForSession` never does, because there that
   * reason is inferred from the screen.
   */
  expireNative(sessionId: string, native: NativeDecisionRef, reason: ApprovalExpiryReason): Promise<void> {
    const key = nativeKey(native);
    return this.mutate(() => {
      const events: ApprovalEvent[] = [];
      for (const r of this.requests) {
        if (r.state !== 'pending' || r.sessionId !== sessionId || !r.native || nativeKey(r.native) !== key) continue;
        r.state = 'expired';
        r.resolvedAt = this.now();
        events.push({ type: 'expire', request: copyRequest(r) });
      }
      if (events.length > 0) this.deps.log?.('info', `[approvals] expired a native decision on ${sessionId} (${reason})`);
      return events;
    });
  }

  /**
   * The channel of a pending native record, or null when no such record is
   * pending. The chat-v2 host reads it right after `noteNativeDecision` to fail
   * closed on a record that landed on `none` (native decisions switched off).
   */
  nativeDecisionChannel(id: string): DecisionChannel | null {
    const record = this.requests.find((r) => r.id === id && r.state === 'pending' && r.native !== undefined);
    return record ? record.channel ?? null : null;
  }

  /**
   * The first-party desktop answer to a native decision: the main app's own
   * chat view, a person at this machine. It goes through the same checks as a
   * `decision-v2` phone answer (the form, its fingerprint, the answer age, the
   * one-answer-in-flight claim) and the same adapter call; only the web marker
   * is replaced by this entry point, which only the first-party chat-v2 host
   * reaches (no MCP tool does).
   * `answers`: questions only, one entry per form question in order.
   */
  answerNativeFromDesktop(input: {
    sessionId: string;
    native: NativeDecisionRef;
    decision: ApprovalDecision;
    answers?: Array<{ keys: string[]; other?: string }>;
  }): Promise<ApprovalResolveResult> {
    const key = nativeKey(input.native);
    const matching = this.requests.filter((r) => r.sessionId === input.sessionId && r.native !== undefined
      && nativeKey(r.native) === key);
    // The pending one, else the latest settled one (answered elsewhere → already-resolved).
    const record = matching.find((r) => r.state === 'pending') ?? matching[matching.length - 1];
    if (!record) return Promise.resolve({ ok: false, reason: 'not-found' });
    const questions = record.form?.questions ?? [];
    const decisionAnswer: DecisionAnswer = {
      formFingerprint: record.formFingerprint ?? '',
      clientAnswerId: 'desktop',
      ...(record.form?.kind === 'questions' && input.decision === 'approve'
        ? {
            action: 'submit',
            answers: (input.answers ?? []).map((answer, index) => ({
              questionId: questions[index]?.id ?? `q${index}`,
              keys: [...answer.keys],
              ...(answer.other !== undefined ? { other: answer.other } : {}),
            })),
          }
        : { action: input.decision }),
    };
    return this.resolveNative(
      { id: record.id, decision: input.decision, resolvedBy: 'desktop', resolver: 'human', decisionAnswer },
      record,
      'desktop',
    );
  }

  /**
   * The first-party desktop answer to Claude's ExitPlanMode dialog (a `plan`
   * form): the main app's Fleet approvals tab, a person at this machine. The
   * same path as a `decision-v2` phone answer (answerPlan: the form, its
   * fingerprint, the answer age, the screen re-read and the fences); only the
   * web marker is replaced by this entry point, which the first-party pipe
   * RPC `daemon.approvals.answerPlan` reaches and no MCP tool does.
   */
  answerPlanFromDesktop(input: { id: string; answer: DecisionAnswer }): Promise<ApprovalResolveResult> {
    const record = this.requests.find((r) => r.id === input.id);
    if (!record || record.kind !== 'terminal_prompt' || isNative(record)) {
      return Promise.resolve({ ok: false, reason: 'not-found' });
    }
    if (record.state === 'pending' && record.form?.kind !== 'plan') {
      return Promise.resolve({
        ok: false, reason: 'answer-in-terminal', answerRefusal: 'unsupported-shape', request: copyRequest(record),
      });
    }
    return this.answerPlan(
      { id: record.id, decision: 'approve', resolvedBy: 'desktop', resolver: 'human', decisionAnswer: input.answer },
      record,
      'desktop',
    );
  }

  /**
   * Stamp the deadline the GateBroker ACTUALLY armed onto a gate record, so a
   * surface can count down to the moment the tool really gives up rather than
   * to an invented one (see `ApprovalRequest.deadlineAt`).
   *
   * Goes through `mutate` for ORDERING, not for durability: `noteGateAwaiting`
   * queues the record's creation on the same chain, so a deadline reported in
   * the very next statement would otherwise land before the record exists. It
   * returns no events on purpose — this is an advisory annotation on a record
   * whose creation was already persisted, and the broker's timer does not
   * survive a restart either, so a re-write to disk would buy nothing.
   *
   * A no-op for an unknown or already-settled id.
   */
  noteGateDeadline(id: string, deadlineAt: number): Promise<void> {
    return this.mutate(() => {
      const record = this.requests.find((r) => r.id === id && r.state === 'pending');
      if (record) record.deadlineAt = deadlineAt;
      return [];
    });
  }

  // ── Resolution ───────────────────────────────────────────────────────────

  async resolve(params: ApprovalResolveParams): Promise<ApprovalResolveResult> {
    // The agent's own terminal dialog: its screen read happens OUTSIDE the
    // mutation chain (a render can take seconds and would hold every other
    // resolve, hook and expiry); only the CAS, the fence and the write run in it.
    const peek = this.requests.find((r) => r.id === params.id);
    // A paired PC's approval: only the three remote branches below, each with
    // its re-checks, and never the generic tail, a gate or a native adapter.
    if (remoteMarked(params)) {
      const refused = this.refuseRemoteShape(params, peek);
      if (refused) return refused;
    }
    // A native decision is answered by the agent's own server — before the
    // kind is even looked at, so it can never reach a screen read, a fence or
    // a keystroke.
    if (peek && isNative(peek)) return this.resolveNative(params, peek);
    // A v2 answer: the plan dialog's form is answered by keys behind the
    // fences; every other record refuses it.
    if (params.decisionAnswer !== undefined || params.decisionV2Answer !== undefined) {
      if (peek?.kind === 'terminal_prompt' && peek.form?.kind === 'plan') return this.answerPlan(params, peek);
      if (peek?.kind === 'awaiting_input' && peek.form?.kind === 'questions') return this.answerQuestions(params, peek);
      return this.refuseDecisionAnswer(params, peek);
    }
    if (peek?.kind === 'terminal_prompt') return this.resolveTerminalPrompt(params, peek);
    // The WHOLE decision runs inside one link of the chain — CAS, screen
    // re-read, PTY write and the state flip. A concurrent resolver waits for
    // this to finish and then reads a state that is no longer 'pending', which
    // is exactly the 409 the second phone should get.
    return this.mutate(async () => {
      const record = this.requests.find((r) => r.id === params.id);
      if (!record) return { result: { ok: false, reason: 'not-found' } as ApprovalResolveResult };

      // CAS on (id, state === 'pending').
      if (record.state !== 'pending') {
        const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
        return {
          result: {
            ok: false,
            reason,
            ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
            request: copyRequest(record),
          } as ApprovalResolveResult,
        };
      }
      // A question the stepwise driver started answering (see
      // answerQuestions) is its own from the first key: a key typed here
      // could land between two of its keys.
      if (record.step) {
        return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } as ApprovalResolveResult };
      }

      // The caller's authority, re-checked inside the chain before ANY
      // mutation — including the prompt-gone expiry below.
      const refusedEarly = await this.reauthorize(params, record);
      if (refusedEarly) return { result: refusedEarly };

      // #783 — gate records resolve through the GateBroker, not the PTY. There
      // is no screen to re-read (the gate blocks inside the bridge process, not
      // on the pane's TUI) and no keystroke to send. The CAS above already
      // guarantees first-write-wins; notifyGateResolved wakes the waiter and
      // the bridge returns the verdict to Claude Code.
      if (record.kind === 'awaiting_permission') {
        // choiceKey is meaningless for a gate — there are no on-screen options.
        if (params.choiceKey !== undefined) {
          return {
            result: {
              ok: false,
              reason: 'invalid-choice-key',
              request: copyRequest(record),
            } as ApprovalResolveResult,
          };
        }
        // Last check before the waiter wakes and the tool runs. Nothing awaits
        // between this and the entry check today; it stays so that a future
        // await added above cannot silently reopen the window.
        const refusedGate = await this.reauthorize(params, record);
        if (refusedGate) return { result: refusedGate };
        const automated = this.refuseAutomatedApprove(params, record);
        if (automated) return { result: automated };
        record.state = 'resolved';
        record.decision = params.decision;
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        record.resolvedAt = this.now();
        this.deps.notifyGateResolved?.(record.id, params.decision);
        this.deps.log?.(
          'info',
          `[approvals] gate ${params.decision} ${record.id} on ${record.sessionId} by ${record.resolvedBy || 'unknown'}`,
        );
        return {
          events: [{ type: 'resolve' as ApprovalEventType, request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true } as ApprovalResolveResult,
        };
      }

      const keys = keystrokesForAgent(record.agent);
      if (!keys) {
        // NOT an expiry: the request is still live and a human at the desktop
        // can still answer it. We simply have no mapping we would trust.
        return {
          result: {
            ok: false,
            reason: 'unsupported-agent',
            request: copyRequest(record),
          } as ApprovalResolveResult,
        };
      }

      // ── choiceKey validation ──────────────────────────────────────────────
      // When present, the caller is selecting a specific option rather than the
      // default first-option mapping. Validate that the key belongs to this
      // request's stored choices — fail closed on any mismatch.
      let choiceDigit: string | null = null;
      if (params.choiceKey !== undefined) {
        // Only an affirmative can select an option. Empty is malformed rather
        // than "absent": silently defaulting it would press option 1.
        if (params.decision !== 'approve' || params.choiceKey === '') {
          return {
            result: {
              ok: false,
              reason: 'invalid-choice-key',
              request: copyRequest(record),
            } as ApprovalResolveResult,
          };
        }
        if (!record.choices || record.choices.length === 0) {
          // choiceKey sent for a request that has no choices — invalid.
          return {
            result: {
              ok: false,
              reason: 'invalid-choice-key',
              request: copyRequest(record),
            } as ApprovalResolveResult,
          };
        }
        const match = record.choices.find((c) => c.key === params.choiceKey);
        if (!match) {
          // choiceKey not in the stored set — fail closed.
          return {
            result: {
              ok: false,
              reason: 'invalid-choice-key',
              request: copyRequest(record),
            } as ApprovalResolveResult,
          };
        }
        choiceDigit = match.key;
      } else if (params.decision === 'approve' && !record.questionShape && record.choices?.length && record.choices[0]!.key !== keys.approve) {
        // The default press is option 1, which this card does not show.
        return { result: { ok: false, reason: 'invalid-choice-key', request: copyRequest(record) } as ApprovalResolveResult };
      }

      // ── Prove the key lands on THIS question, or write nothing ────────────
      // A record can outlive its question (Esc sends no hook), and the next
      // dialog Claude draws starts with `❯ 1.` too. So every press — approve,
      // choiceKey, deny — first proves the record's own dialog is on screen
      // (question row and every option row, see questionOnScreen), then proves
      // the pane has not moved between that read and the write: same PTY, no
      // key or click, no output, checked synchronously after the last await.
      // Anything short of that proof refuses. Ambiguity never presses a key.
      if (!record.question || !record.choices?.length) {
        return { result: this.answerInTerminal(record, 'unsupported-shape') };
      }
      const readQuestion = this.deps.readPromptScreen;
      const markNow = this.deps.promptScreenMark;
      if (!readQuestion || !markNow) {
        return { result: this.answerInTerminal(record, 'screen-unreadable') };
      }
      let rows: readonly string[] = [];
      for (let attempt = 1; ; attempt++) {
        let read: Awaited<ReturnType<typeof readQuestion>> = null;
        try {
          read = await readQuestion(record.sessionId);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] screen read failed for ${record.sessionId}: ${String(err)}`);
        }
        rows = read?.rows ?? [];

        const automated = this.refuseAutomatedApprove(params, record);
        if (automated) return { result: automated };

        // Claude Code's screen-reader layout draws the question its own way, and
        // there a digit only fills the key row: the person answers it.
        if (read && showsScreenReaderKeyRow(rows)) return { result: this.answerInTerminal(record, 'unsupported-shape') };

        const proof = read && rows.length > 0 ? questionProof(rows, record, params.decision === 'deny') : 'absent';
        if (!read || proof !== 'match' && proof !== 'changed') {
          // Whatever the pane is showing now, it is not this question: expire,
          // so the card stops inviting the same refusal.
          return this.expireUnpressed(record, rows, 'prompt-gone', 'its question is not on screen');
        }
        if (proof === 'changed') {
          // The question is there but its options do not all read back (a
          // re-render, a wrap). Still live: keep it pending, press nothing.
          this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: options changed on screen`);
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }

        // One key cannot answer a multi-select or multi-question AskUserQuestion
        // (measured: a digit toggles one checkbox, or answers the first question
        // and moves to the next tab). Refuse an approve — with or without a
        // choiceKey — without expiring: the question is live (proved above), a
        // human can answer it in the pane, and deny (Esc) still cancels it.
        if (params.decision === 'approve' && record.questionShape) {
          return { result: { ok: false, reason: 'needs-v2', request: copyRequest(record) } };
        }

        // Last check before the bytes: the screen read above can take seconds.
        const refusedWrite = await this.reauthorize(params, record);
        if (refusedWrite) return { result: refusedWrite };

        // The fence — synchronous from here to the write, nothing can interleave.
        const now = markNow(record.sessionId);
        if (!now) return this.expireUnpressed(record, rows, 'prompt-gone', 'the pane is gone');
        if (now.incarnation !== read.mark.incarnation || now.keyInputRevision !== read.mark.keyInputRevision) {
          // A key or click reached the pane (or it restarted) since the read: a
          // human may just have answered, and whatever is up now is unproven.
          this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: the pane took input since the read`);
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }
        if (redrawn(now, read.mark)) {
          if (attempt < TERMINAL_PROMPT_ANSWER_ATTEMPTS) continue;
          this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: the pane kept drawing`);
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }
        break;
      }

      // Determine the data to send: choiceKey overrides the default mapping.
      // When choiceKey is set, we send exactly that digit — no CR.
      // When absent, existing behaviour: approve → '1', deny → ESC.
      const data = params.decision === 'deny'
        ? keys.deny
        : (choiceDigit ?? keys.approve);
      let delivered = false;
      try {
        delivered = this.deps.writeToSession(record.sessionId, this.answerBytes(record.sessionId, data));
      } catch (err) {
        this.deps.log?.(
          'warn',
          `[approvals] write failed for ${record.sessionId}: ${String(err)}`,
        );
      }
      if (!delivered) {
        // The pane died between the fence and the write. Same answer as a
        // vanished prompt — there is nothing to press.
        return this.expireUnpressed(record, rows, 'prompt-gone', 'the write did not land');
      }

      // Bytes are out. The flip is last so a failed write never consumes the
      // request, and it is safe to be last because nothing else can run between
      // the two: we hold the chain.
      record.state = 'resolved';
      record.decision = params.decision;
      // Sanitized at the chokepoint, not at the caller — see sanitizeResolvedBy.
      record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
      record.resolvedAt = this.now();
      record.screenTail = formatScreenTail(rows);
      // Persist which specific choice was selected (if any).
      if (choiceDigit) record.selectedChoiceKey = choiceDigit;
      this.deps.log?.(
        'info',
        // The SANITIZED value, not the raw param. Sanitizing only what gets
        // stored left the log line taking a CR/LF straight from the caller,
        // which is the forged-log-line injection sanitizeResolvedBy exists to
        // prevent — the field was clean on disk and dirty in the log.
        `[approvals] ${params.decision} ${record.id} on ${record.sessionId} by ${record.resolvedBy || 'unknown'}${choiceDigit ? ` (choice ${choiceDigit})` : ''}`,
      );
      return {
        events: [{ type: 'resolve' as ApprovalEventType, request: copyRequest(record) }],
        // `durable` is stamped by the finalize below; the body cannot know it.
        result: { ok: true, request: copyRequest(record), durable: true } as ApprovalResolveResult,
      };
    },
    // The bytes are in the PTY either way, so a failed write does not fail the
    // call — it changes what we can honestly claim about it.
    (result, durable) => (result.ok ? { ...result, durable } : result));
  }

  /**
   * Answer the agent's own terminal dialog from a phone. Fails closed at every
   * step; the only success writes ONE byte — the chosen option's digit, never
   * Enter — and only once per record.
   *
   * Outside the mutation chain (reads only, nothing changes):
   *   1. one answer per record: `pressedAt` set → `already-answered`
   *   2. who: a human through the web route from a capable client (the route's
   *      Symbol marker — JSON callers such as the pipe RPC or MCP
   *      `approval_press` cannot carry it) → else `answer-in-terminal`; so is a
   *      record that was never bound and parsed whole (no choices/fingerprint)
   *   3. what: `choiceKey` one of the stored choices and `decision` matching
   *      its label, a fingerprint echoed → else `invalid-choice`; the echoed
   *      fingerprint equal to the record's → else `prompt-changed`
   *   4. when: not within TERMINAL_PROMPT_MIN_ANSWER_AGE_MS of creation
   *   5. the call: the transcript's pending `tool_use` is still the record's
   *   6. the screen: re-read and re-parsed with the pane's state captured at
   *      that instant; the dialog must be ACTIVE and hash (with the tool_use
   *      id) to the same fingerprint, and no key or click may have reached the
   *      pane since the record was created. Changed content supersedes the
   *      record with a fresh one (the phone re-reads it off SSE).
   * Inside the chain, synchronously up to the write: the CAS (still pending,
   * not pressed) and the fence — no key/click and no new PTY since the read
   * (refused at once: a human may just have answered), and no output (read
   * again, up to TERMINAL_PROMPT_ANSWER_ATTEMPTS).
   *
   * Every outcome is audited in one log line: who, which record and pane,
   * which tool and choice, the fingerprint's first 8 characters. Never the
   * command or the reason line.
   */
  /**
   * Can the daemon PROVE the dialog on screen now is the one this record was
   * minted for? The same call (transcript id and whole-input hash still the
   * pending call's), the same PTY incarnation and no key/click since the
   * record was created, the same dialog text, and its rows still spelling that
   * call's command. Any doubt is `false`: the caller writes nothing.
   */
  private async provenDialog(record: ApprovalRequest, live: DialogRead): Promise<{ why: 'ok' | 'call' | 'input' | 'screen'; asked: string }> {
    const uses = await this.toolUsesFor(record.sessionId, live);
    // Nothing waits from here to the verdict; the write compares it once more.
    return { why: this.dialogProof(record, live, uses), asked: this.askedNow(record.sessionId) };
  }

  private dialogProof(record: ApprovalRequest, live: DialogRead, uses: SessionToolUses | null): 'ok' | 'call' | 'input' | 'screen' {
    const identity = identityOf(record);
    const call = identity?.call;
    if (!identity?.matched || !call || !identity.mark || !identity.screenFp) return 'screen';
    let pending: PendingToolUse | null = null;
    try {
      pending = this.deps.pendingToolUse?.(record.sessionId) ?? null;
    } catch {
      pending = null;
    }
    const sameCall = (c: { name: string; input: Record<string, unknown> }): boolean =>
      c.name === call.name && toolInputHash(c.input) === call.inputHash;
    if (call.agentId) {
      // A subagent's: still the one the pane's only pending PermissionRequest
      // names, still waiting in its transcript (or still without one), and
      // still the only call of the session that fits the dialog.
      const evidence = this.soleEvidence(record.sessionId);
      if (!evidence || evidence.agentId !== call.agentId || !sameCall(evidence)) return 'call';
      const again = agentBinding(evidence, call.agentId, uses);
      if (again.unbindable || again.id !== call.id) return 'call';
      if (!nobodyElseFits(live, call.command, again.rivals)) return 'call';
    } else if (call.id) {
      if (!pending || pending.id !== call.id || !sameCall(pending)) return 'call';
      if (!live.parsed.topRuleFound && !live.parsed.plan
        && (!this.evidenceAgrees(record.sessionId, pending) || (uses && !nobodyElseFits(live, call.command, rivalsOf(uses, undefined, call.id))))) return 'call';
      if (live.shown && !(uses && nobodyElseFits(live, call.command, rivalsOf(uses, undefined, call.id)))) return 'call';
    } else {
      // Bound by the hook: still the pane's ONE pending PermissionRequest, for
      // the same whole input (and the same turn, when the hook named one); a
      // transcript call that has appeared since must be that call too.
      const evidence = this.soleEvidence(record.sessionId);
      if (!evidence || evidence.agentId !== undefined || !sameCall(evidence)) return 'call';
      if (call.promptId && evidence.promptId && evidence.promptId !== call.promptId) return 'call';
      if (pending && !sameCall(pending)) return 'call';
      if (live.shown && !(uses && nobodyElseFits(live, call.command, rivalsOf(uses, undefined, undefined)))) return 'call';
    }
    if (live.mark.incarnation !== identity.mark.incarnation || live.mark.keyInputRevision !== identity.mark.keyInputRevision) {
      return 'input';
    }
    if (live.parsed.fingerprint !== identity.screenFp) return 'screen';
    // A plan dialog shows the plan rendered, not spelled: the call's whole
    // input is bound through the fingerprint (bindFingerprint) instead.
    if (live.parsed.plan) return call.name === 'ExitPlanMode' ? 'ok' : 'screen';
    if (call.name === 'ExitPlanMode') return 'screen';
    const matches = live.parsed.topRuleFound
      ? dialogMatchesToolCall(live.parsed, call)
      : identity.topCut && dialogMatchesToolCall(live.parsed, call, { topCut: true });
    return matches ? 'ok' : 'screen';
  }

  private async resolveTerminalPrompt(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
  ): Promise<ApprovalResolveResult> {
    // Defence in depth: `resolve` routes native records away before this.
    if (isNative(record)) return this.answerInTerminal(record, 'unsupported-shape');
    if (params.terminalPromptDecline !== undefined) return this.declineTerminalPrompt(params, record);
    const choice = record.choices?.find((c) => c.key === params.choiceKey);
    const audit = (outcome: string): void => {
      this.deps.log?.(
        'info',
        `[approvals] terminal-prompt answer outcome=${outcome} record=${record.id} session=${record.sessionId} ` +
          `by="${logText(sanitizeResolvedBy(params.resolvedBy))}" tool=${logText(record.toolName, 40) || '-'} ` +
          `choice=${params.choiceKey !== undefined ? logText(params.choiceKey, 4) : '-'}` +
          `${choice ? `:${logText(choice.label, 40)}` : ''} ` +
          `fp=${(record.promptFingerprint ?? '').slice(0, 8) || '-'}`,
      );
    };
    const refuse = (reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'>): ApprovalResolveResult => {
      audit(reason);
      return { ok: false, reason, request: copyRequest(record) };
    };
    const answerInTerminal = (answerRefusal: AnswerRefusalReason): ApprovalResolveResult => {
      audit('answer-in-terminal');
      return { ok: false, reason: 'answer-in-terminal', answerRefusal, request: copyRequest(record) };
    };

    if (record.state !== 'pending') {
      const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
      audit(reason);
      return {
        ok: false,
        reason,
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    }
    if (record.pressedAt !== undefined) return refuse('already-answered');
    if (
      (params.resolver ?? 'human') !== 'human'
      || (params.terminalPromptAnswer !== TERMINAL_PROMPT_WEB_ANSWER && params.terminalPromptAnswer !== REMOTE_TERMINAL_PROMPT_ANSWER)
    ) {
      return answerInTerminal('no-capability');
    }
    if (!record.promptFingerprint || !record.choices?.length) {
      return answerInTerminal('unsupported-shape');
    }
    if (!choice || !params.promptFingerprint) return refuse('invalid-choice');
    const expected = decisionForChoiceLabel(choice.label);
    if (expected === null || params.decision !== expected) return refuse('invalid-choice');
    if (params.promptFingerprint !== record.promptFingerprint) return refuse('prompt-changed');
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) return refuse('answer-too-soon');

    const refusedEarly = await this.reauthorize(params, record);
    if (refusedEarly) {
      audit(refusedEarly.ok ? 'ok' : refusedEarly.reason);
      return refusedEarly;
    }

    for (let attempt = 1; attempt <= TERMINAL_PROMPT_ANSWER_ATTEMPTS; attempt++) {
      const shown = await this.readActiveDialog(record.sessionId);
      const live = shown && await this.wholeDialog(record.sessionId, shown, { again: true });
      if (!live) return refuse('prompt-changed');
      // Everything the key rests on, re-proved from this read. A different
      // call, a key or click since the record appeared (a human is at the
      // terminal), or changed rows: never pressed through — the record is
      // refreshed from this read (a new id and fingerprint, the reflex guard
      // restarted), so the phone re-reads and can confirm what is up now.
      const { why: proven, asked } = await this.provenDialog(record, live);
      if (proven !== 'ok' || record.toolUseId !== identityOf(record)?.call?.id) {
        const superseded = await this.supersedeWithFresh(record, await this.wholeDialog(record.sessionId, live));
        audit(`prompt-changed:${proven}`);
        return { ok: false, reason: 'prompt-changed', request: superseded ?? copyRequest(record) };
      }
      const inputHash = identityOf(record)?.call?.inputHash;
      if (bindFingerprint(live.parsed.fingerprint, record.toolUseId, record.keyRevisionAtCreate, inputHash) !== record.promptFingerprint) {
        const superseded = await this.supersedeWithFresh(record, await this.wholeDialog(record.sessionId, live));
        audit('prompt-changed');
        return { ok: false, reason: 'prompt-changed', request: superseded ?? copyRequest(record) };
      }
      const stillAnswerable = terminalPromptAnswerability(live.parsed);
      if (!stillAnswerable.choices.some((c) => c.key === choice.key && c.label === choice.label)) {
        return refuse('prompt-changed');
      }

      const refusedWrite = await this.reauthorize(params, record);
      if (refusedWrite) {
        audit(refusedWrite.ok ? 'ok' : refusedWrite.reason);
        return refusedWrite;
      }

      let keyMoved = false;
      const outcome = await this.mutate<'retry' | ApprovalResolveResult>(() => {
        // ── Synchronous from here to the write: nothing can move in between. ──
        if (record.state !== 'pending') {
          return { result: { ok: false, reason: record.state === 'resolved' ? 'already-resolved' : 'expired', request: copyRequest(record) } };
        }
        if (record.pressedAt !== undefined) {
          return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } };
        }
        const now = this.deps.promptScreenMark?.(record.sessionId) ?? null;
        if (!now || now.incarnation !== live.mark.incarnation || now.keyInputRevision !== live.mark.keyInputRevision || this.askedNow(record.sessionId) !== asked) {
          // Never retried: a human may just have answered in the pane.
          keyMoved = !!now && now.incarnation === live.mark.incarnation && now.keyInputRevision !== live.mark.keyInputRevision;
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }
        if (redrawn(now, live.mark)) return { result: 'retry' };
        const refusedNow = this.authorizedNow(params, record);
        if (refusedNow) return { result: refusedNow };
        // The CAS: one write per record, ever.
        record.pressedAt = this.now();
        let delivered = false;
        try {
          delivered = this.deps.writeToSession(record.sessionId, choice.key);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] write failed for ${record.sessionId}: ${String(err)}`);
        }
        if (delivered) this.noteKeyWritten(params, record.sessionId);
        if (!delivered) {
          delete record.pressedAt;
          record.state = 'expired';
          record.resolvedAt = this.now();
          return {
            events: [{ type: 'expire', request: copyRequest(record) }],
            result: { ok: false, reason: 'prompt-gone', request: copyRequest(record) },
          };
        }
        record.decision = expected;
        this.recordChoice(record, choice.key, choice.label);
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        return {
          events: [{ type: 'press', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (result, durable) => (result !== 'retry' && result.ok ? { ...result, durable } : result));
      if (outcome === 'retry') continue;
      if (keyMoved) {
        // A key or click landed between the read and the write: refresh the
        // record from a fresh read, as above, so the phone can re-confirm.
        const again = await this.readActiveDialog(record.sessionId);
        const superseded = again ? await this.supersedeWithFresh(record, again) : null;
        audit('prompt-changed');
        return { ok: false, reason: 'prompt-changed', request: superseded ?? copyRequest(record) };
      }
      audit(outcome.ok ? 'pressed' : outcome.reason);
      return outcome;
    }
    return refuse('prompt-changed');
  }

  /**
   * Decline the agent's own terminal dialog from a phone: ONE Esc, the
   * dialog's cancel key. Allowed on a record without Yes/No choices too (a
   * row the TUI cut, no plain Yes) — but ONLY when the daemon can prove the
   * dialog on screen is the one the record was minted for. Never "some
   * dialog is active": an Esc into another call's dialog cancels that call.
   *
   * Outside the mutation chain (reads only):
   *   1. settled → `already-resolved` / `expired`; answered → `already-answered`
   *   2. who: a human through the web decline route (its Symbol marker) and
   *      `decision:'deny'` with no `choiceKey` → else `answer-in-terminal` /
   *      `invalid-choice`
   *   3. an echoed fingerprint must be the record's → else `prompt-changed`
   *   4. when: not within TERMINAL_PROMPT_MIN_ANSWER_AGE_MS of creation
   *   5. identity: the record was matched to a transcript call at creation
   *      (screen rows spelled its command) → else `prompt-unverified`
   *   6. proof (provenDialog): the same call id and whole input still
   *      pending, the same PTY incarnation and key revision as at creation,
   *      the same dialog text and rows → else `prompt-changed`
   * Inside the chain, synchronously up to the write: the CAS (still pending,
   * not answered) and the fence — the same PTY and no key/click since the
   * read (refused at once), no output since the read (read again, up to
   * TERMINAL_PROMPT_ANSWER_ATTEMPTS). The record then stays pending with
   * `pressedAt` until the dialog is seen gone, exactly like an answer.
   */
  private async declineTerminalPrompt(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
  ): Promise<ApprovalResolveResult> {
    // Never an Esc for a native decision: the agent's server declines it.
    if (isNative(record)) return this.answerInTerminal(record, 'unsupported-shape');
    const audit = (outcome: string): void => {
      this.deps.log?.(
        'info',
        `[approvals] terminal-prompt decline outcome=${outcome} record=${record.id} session=${record.sessionId} ` +
          `by="${logText(sanitizeResolvedBy(params.resolvedBy))}" tool=${logText(record.toolName, 40) || '-'} ` +
          `via=escape fp=${(record.promptFingerprint ?? '').slice(0, 8) || '-'}`,
      );
    };
    const refuse = (reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'>): ApprovalResolveResult => {
      audit(reason);
      return { ok: false, reason, request: copyRequest(record) };
    };
    const settled = (): ApprovalResolveResult => {
      const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
      audit(reason);
      return {
        ok: false,
        reason,
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    };

    if (record.state !== 'pending') return settled();
    if (record.pressedAt !== undefined || record.step) return refuse('already-answered');
    if ((params.resolver ?? 'human') !== 'human'
      || (params.terminalPromptDecline !== TERMINAL_PROMPT_WEB_DECLINE && params.terminalPromptDecline !== REMOTE_TERMINAL_PROMPT_DECLINE)) {
      audit('answer-in-terminal');
      return { ok: false, reason: 'answer-in-terminal', answerRefusal: 'no-capability', request: copyRequest(record) };
    }
    if (params.decision !== 'deny' || params.choiceKey !== undefined) return refuse('invalid-choice');
    if (params.promptFingerprint !== undefined && params.promptFingerprint !== record.promptFingerprint) {
      return refuse('prompt-changed');
    }
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) return refuse('answer-too-soon');
    const identity = identityOf(record);
    if (!identity?.matched || !identity.call) return refuse('prompt-unverified');

    const refusedEarly = await this.reauthorize(params, record);
    if (refusedEarly) {
      audit(refusedEarly.ok ? 'ok' : refusedEarly.reason);
      return refusedEarly;
    }

    for (let attempt = 1; attempt <= TERMINAL_PROMPT_ANSWER_ATTEMPTS; attempt++) {
      const shown = await this.readActiveDialog(record.sessionId);
      // A card made from the part the pane shows is proven by that part.
      const live = shown && (identity.topCut ? shown : await this.wholeDialog(record.sessionId, shown, { again: true }));
      if (!live) return refuse('prompt-changed');
      const { why: proven, asked } = await this.provenDialog(record, live);
      if (proven !== 'ok') {
        audit(`prompt-changed:${proven}`);
        return { ok: false, reason: 'prompt-changed', request: copyRequest(record) };
      }

      const refusedWrite = await this.reauthorize(params, record);
      if (refusedWrite) {
        audit(refusedWrite.ok ? 'ok' : refusedWrite.reason);
        return refusedWrite;
      }

      const outcome = await this.mutate<'retry' | ApprovalResolveResult>(() => {
        // ── Synchronous from here to the write: nothing can move in between. ──
        if (record.state !== 'pending') {
          return {
            result: {
              ok: false,
              reason: record.state === 'resolved' ? 'already-resolved' : 'expired',
              ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
              request: copyRequest(record),
            },
          };
        }
        if (record.pressedAt !== undefined || record.step) {
          return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } };
        }
        const now = this.deps.promptScreenMark?.(record.sessionId) ?? null;
        if (!now || now.incarnation !== live.mark.incarnation || now.keyInputRevision !== live.mark.keyInputRevision || this.askedNow(record.sessionId) !== asked) {
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }
        if (redrawn(now, live.mark)) return { result: 'retry' };
        const refusedNow = this.authorizedNow(params, record);
        if (refusedNow) return { result: refusedNow };
        record.pressedAt = this.now();
        let delivered = false;
        try {
          delivered = this.deps.writeToSession(record.sessionId, this.answerBytes(record.sessionId, '\x1b'));
        } catch (err) {
          this.deps.log?.('warn', `[approvals] write failed for ${record.sessionId}: ${String(err)}`);
        }
        if (delivered) this.noteKeyWritten(params, record.sessionId);
        if (!delivered) {
          delete record.pressedAt;
          record.state = 'expired';
          record.resolvedAt = this.now();
          return {
            events: [{ type: 'expire', request: copyRequest(record) }],
            result: { ok: false, reason: 'prompt-gone', request: copyRequest(record) },
          };
        }
        record.decision = 'deny';
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        return {
          events: [{ type: 'press', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (result, durable) => (result !== 'retry' && result.ok ? { ...result, durable } : result));
      if (outcome === 'retry') continue;
      audit(outcome.ok ? 'pressed' : outcome.reason);
      return outcome;
    }
    return refuse('prompt-changed');
  }

  /**
   * Answer a `native-rpc` record through the agent's own server. Nothing is
   * read off the screen, nothing is fenced and no key is typed: the agent's
   * server is the judge of whether its request is still open.
   *
   *   1. settled → `already-resolved` / `expired`; an answer in flight →
   *      `already-answered`
   *   2. who: a human through a web route carrying one of the three web
   *      markers (the pipe RPC and MCP `approval_press` cannot carry any) →
   *      else `answer-in-terminal` / `no-capability`; the `native` kill switch
   *      off or no adapter wired → `answer-in-terminal`
   *   3. what: a decline is a deny, and all a `viewOnly` record takes; a v1 answer names Yes or No of a
   *      permission and echoes the form's fingerprint; a v2 answer waits for
   *      the form producers (`unsupported-shape`)
   *   4. when: not within TERMINAL_PROMPT_MIN_ANSWER_AGE_MS of creation
   * Then the claim (one answer in flight per record), the re-check of the
   * caller, the adapter call OUTSIDE the chain (it is I/O), and the settle:
   * `ok` resolves, `not-found` expires (410), `unavailable` releases the claim.
   */
  private async resolveNative(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
    origin: 'remote' | 'desktop' = 'remote',
  ): Promise<ApprovalResolveResult> {
    const via = origin === 'desktop' ? 'desktop'
      : params.terminalPromptDecline !== undefined ? 'decline' : params.decisionV2Answer !== undefined ? 'v2' : 'v1';
    const audit = (outcome: string): void => {
      this.deps.log?.(
        'info',
        `[approvals] native answer outcome=${outcome} record=${record.id} session=${record.sessionId} ` +
          `adapter=${record.native?.adapter ?? '-'} via=${via} by="${logText(sanitizeResolvedBy(params.resolvedBy))}" ` +
          `fp=${(record.formFingerprint ?? '').slice(0, 8) || '-'}`,
      );
    };
    const refuse = (reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'>): ApprovalResolveResult => {
      audit(reason);
      return { ok: false, reason, request: copyRequest(record) };
    };
    const inTerminal = (why: AnswerRefusalReason): ApprovalResolveResult => {
      audit(`answer-in-terminal:${why}`);
      return { ok: false, reason: 'answer-in-terminal', answerRefusal: why, request: copyRequest(record) };
    };
    const settled = (): ApprovalResolveResult => {
      const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
      audit(reason);
      return {
        ok: false,
        reason,
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    };

    if (record.state !== 'pending') return settled();
    const claimKey = record.native ? nativeKey(record.native) : record.id;
    if (this.nativeClaims.has(claimKey)) return refuse('already-answered');
    const marked = origin === 'desktop'
      || params.decisionV2Answer === DECISION_V2_WEB_ANSWER
      || params.terminalPromptAnswer === TERMINAL_PROMPT_WEB_ANSWER
      || params.terminalPromptDecline === TERMINAL_PROMPT_WEB_DECLINE;
    if ((params.resolver ?? 'human') !== 'human' || !marked) return inTerminal('no-capability');
    const native = record.native;
    const answerNative = this.deps.answerNative;
    // `none`: made while the switch was off — informational for good.
    // A `viewOnly` one is made without a form, and takes a decline only.
    const form = record.form ?? (record.viewOnly && via === 'decline' ? VIEW_ONLY_FORM : undefined);
    if (!native || !form || (record.channel !== 'native-rpc' && form !== VIEW_ONLY_FORM) || !this.decisionChannels().native) {
      return inTerminal('unsupported-shape');
    }
    if (!answerNative) return inTerminal('unsupported-agent');
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) return refuse('answer-too-soon');

    let decision: ApprovalDecision;
    let choiceKey: string | undefined;
    let answers: Array<{ keys: string[]; other?: string }> | undefined;
    let answerDigest: ApprovalRequest['answerDigest'];
    if (via === 'v2' || via === 'desktop') {
      const answer = params.decisionAnswer;
      if (!answer) return refuse('invalid-choice');
      if (answer.formFingerprint !== record.formFingerprint) return refuse('prompt-changed');
      const built = nativeV2Answer(form, answer);
      if (!built) return refuse('invalid-choice');
      ({ decision, answers } = built);
      const typed = (answer.answers ?? []).flatMap((a) => (a.other !== undefined ? [a.other] : []));
      if (answers && typed.length > 0) {
        const joined = typed.join('\u0000');
        answerDigest = {
          textBytes: Buffer.byteLength(joined, 'utf8'),
          textHash: crypto.createHash('sha256').update(joined).digest('hex'),
        };
      }
    } else if (via === 'decline') {
      if (params.decision !== 'deny' || params.choiceKey !== undefined) return refuse('invalid-choice');
      if (params.promptFingerprint !== undefined && params.promptFingerprint !== record.formFingerprint) {
        return refuse('prompt-changed');
      }
      decision = 'deny';
    } else if (form.kind === 'permission') {
      // The shipped phone's answer to a permission: its plain Yes or No.
      const choice = record.choices?.find((c) => c.key === params.choiceKey);
      if (!choice || !params.promptFingerprint) return refuse('invalid-choice');
      const expected = decisionForChoiceLabel(choice.label);
      if (expected === null || params.decision !== expected) return refuse('invalid-choice');
      if (params.promptFingerprint !== record.formFingerprint) return refuse('prompt-changed');
      decision = expected;
      choiceKey = choice.key;
    } else if (params.decision === 'deny') {
      // A question's v1 deny: reject it (no key names an option to deny).
      if (params.choiceKey !== undefined) return refuse('invalid-choice');
      decision = 'deny';
    } else {
      // A question's v1 approve: one single-select option by its key.
      if (record.questionShape) return refuse('needs-v2');
      const choice = record.choices?.find((c) => c.key === params.choiceKey);
      if (!record.choices?.length) return inTerminal('unsupported-shape');
      if (!choice) return refuse('invalid-choice');
      decision = 'approve';
      choiceKey = choice.key;
      answers = [{ keys: [choice.key] }];
    }

    const refusedEarly = await this.reauthorize(params, record);
    if (refusedEarly) {
      audit(refusedEarly.ok ? 'ok' : refusedEarly.reason);
      return refusedEarly;
    }
    // The CAS: at most one answer on its way to the agent per record.
    const lost = await this.mutate<ApprovalResolveResult | null>(() => {
      if (record.state !== 'pending') return { result: settled() };
      if (this.nativeClaims.has(claimKey)) return { result: refuse('already-answered') };
      this.nativeClaims.add(claimKey);
      return { result: null };
    });
    if (lost) return lost;
    try {
      const refusedLate = await this.reauthorize(params, record);
      if (refusedLate) {
        audit(refusedLate.ok ? 'ok' : refusedLate.reason);
        return refusedLate;
      }
      let outcome: NativeDecisionOutcome | 'timeout';
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        outcome = await Promise.race([
          answerNative({ ...native }, {
            decision,
            formKind: form.kind,
            ...(origin === 'desktop' ? { atDesktop: true as const } : {}),
            // A permission's Yes/No is the decision itself; a question names its option.
            ...(choiceKey && form.kind === 'questions' ? { choiceKey } : {}),
            ...(answers && decision === 'approve' && form.kind === 'questions'
              ? { answers: answers.map((a) => ({ ...a, keys: [...a.keys] })) }
              : {}),
          }, record.sessionId),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), this.deps.nativeAnswerTimeoutMs ?? NATIVE_ANSWER_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
      } catch (err) {
        this.deps.log?.('warn', `[approvals] native answer failed for ${record.id}: ${String(err)}`);
        outcome = 'unavailable';
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      // Nothing delivered: the caller may retry.
      if (outcome === 'unavailable') return refuse('agent-unavailable');
      // Sent, never confirmed: it may have landed. The card stays up; the
      // agent's own event (or a later not-found) settles it.
      if (outcome === 'timeout' || outcome === 'uncertain') return refuse('answer-uncertain');
      // Nothing changed at the agent, and the same answer would fare no better.
      if (outcome === 'refused') return refuse('invalid-choice');
      // The request asks something else now; the next reconcile replaces the card.
      if (outcome === 'changed') return refuse('prompt-changed');
      const result = await this.mutate<ApprovalResolveResult>(() => {
        if (outcome === 'not-found') {
          // The agent no longer holds the request (answered at the terminal,
          // or gone): the card is dead.
          const events: ApprovalEvent[] = [];
          if (record.state === 'pending') {
            record.state = 'expired';
            record.resolvedAt = this.now();
            events.push({ type: 'expire', request: copyRequest(record) });
          }
          return { events, result: { ok: false, reason: 'prompt-gone', request: copyRequest(record) } };
        }
        // Delivered. A record a sweep settled meanwhile (the pane went away)
        // keeps its state; the answer still reached the agent.
        if (record.state !== 'pending') return { result: { ok: true, request: copyRequest(record), durable: true } };
        record.state = 'resolved';
        record.decision = decision;
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        record.resolvedAt = this.now();
        if (choiceKey) record.selectedChoiceKey = choiceKey;
        if (answerDigest) record.answerDigest = answerDigest;
        return {
          events: [{ type: 'resolve', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (r, durable) => (r.ok ? { ...r, durable } : r));
      audit(result.ok ? 'answered' : result.reason);
      return result;
    } finally {
      this.nativeClaims.delete(claimKey);
    }
  }

  /**
   * A `decision-v2` answer to Claude's ExitPlanMode dialog (`form.kind:
   * 'plan'`). Fails closed at every step, like `resolveTerminalPrompt`:
   *
   *   1. settled → `already-resolved` / `expired`; a key already written
   *      (`pressedAt`) or a stepwise answer started (`step`) → `already-answered`
   *   2. who: a human through the web answer route (its Symbol marker) or
   *      the desktop entry point (answerPlanFromDesktop) →
   *      else `answer-in-terminal`; a record that is not bound, has no form or
   *      was made with the `stepwise` switch off (or it is off now) →
   *      `unsupported-shape`
   *   3. what: one of the form's actions, no `answers`, `text` only with
   *      `feedback` → else `invalid-choice`; the echoed `formFingerprint` must
   *      be the record's → else `prompt-changed`
   *   4. when: not within TERMINAL_PROMPT_MIN_ANSWER_AGE_MS of creation
   *   5. the screen: re-read and proven the same dialog for the same call
   *      with no key since the record was made (`provenDialog`); the action's
   *      row still there under the same label. A changed dialog supersedes
   *      the record, as a v1 answer does.
   *
   * `approve-manual` is then ONE key — the row's own number, read off the
   * screen — under the same fence and `pressedAt` CAS as a v1 answer.
   * `feedback` runs the stepwise driver (see driveFeedback).
   */
  private async answerPlan(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
    origin: 'remote' | 'desktop' = 'remote',
  ): Promise<ApprovalResolveResult> {
    const answer = params.decisionAnswer;
    const audit = (outcome: string): void => {
      this.deps.log?.(
        'info',
        `[approvals] plan answer outcome=${outcome} record=${record.id} session=${record.sessionId} via=${origin} ` +
          `by="${logText(sanitizeResolvedBy(params.resolvedBy))}" action=${logText(answer?.action, 20) || '-'} ` +
          `text=${answer?.text !== undefined ? Buffer.byteLength(answer.text, 'utf8') : 0}B ` +
          `step=${record.step ? `${record.step.index}/${record.step.total}:${record.step.status}` : '-'} ` +
          `fp=${(record.formFingerprint ?? '').slice(0, 8) || '-'}`,
      );
    };
    const refuse = (reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'>): ApprovalResolveResult => {
      audit(reason);
      return { ok: false, reason, request: copyRequest(record) };
    };
    const inTerminal = (why: AnswerRefusalReason): ApprovalResolveResult => {
      audit(`answer-in-terminal:${why}`);
      return { ok: false, reason: 'answer-in-terminal', answerRefusal: why, request: copyRequest(record) };
    };
    if (record.state !== 'pending') {
      const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
      audit(reason);
      return {
        ok: false,
        reason,
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    }
    if (record.pressedAt !== undefined || record.step) return refuse('already-answered');
    if ((params.resolver ?? 'human') !== 'human'
      || (origin !== 'desktop' && params.decisionV2Answer !== DECISION_V2_WEB_ANSWER && params.decisionV2Answer !== REMOTE_DECISION_V2_ANSWER)
      || !answer) {
      return inTerminal('no-capability');
    }
    const identity = identityOf(record);
    const form = record.form;
    if (!form || record.channel !== 'fenced-keys' || !record.formFingerprint || !identity?.matched || !identity.call
      || !this.decisionChannels().stepwise) {
      return inTerminal('unsupported-shape');
    }
    const action = form.actions.find((a) => a.id === answer.action);
    if (!action || answer.answers !== undefined) return refuse('invalid-choice');
    const feedback = action.id === PLAN_ACTION_FEEDBACK;
    if (!feedback && answer.text !== undefined) return refuse('invalid-choice');
    if (feedback && !this.deps.writeStepKey) return inTerminal('unsupported-shape');
    if (answer.formFingerprint !== record.formFingerprint) return refuse('prompt-changed');
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) return refuse('answer-too-soon');

    const refusedEarly = await this.reauthorize(params, record);
    if (refusedEarly) {
      audit(refusedEarly.ok ? 'ok' : refusedEarly.reason);
      return refusedEarly;
    }

    for (let attempt = 1; attempt <= TERMINAL_PROMPT_ANSWER_ATTEMPTS; attempt++) {
      const live = await this.readActiveDialog(record.sessionId);
      if (!live) return refuse('prompt-changed');
      const { why: proven, asked } = await this.provenDialog(record, live);
      if (proven !== 'ok'
        || bindFingerprint(live.parsed.fingerprint, record.toolUseId, record.keyRevisionAtCreate, identity.call.inputHash) !== record.formFingerprint) {
        const superseded = await this.supersedeWithFresh(record, live);
        audit(`prompt-changed:${proven}`);
        return { ok: false, reason: 'prompt-changed', request: superseded ?? copyRequest(record) };
      }
      const row = feedback ? live.parsed.plan?.feedback : live.parsed.plan?.approve;
      if (!row || live.parsed.cut || row.label !== action.label) return refuse('prompt-changed');
      if (feedback) return this.driveFeedback(params, record, live, row.key, answer, audit, asked);

      const refusedWrite = await this.reauthorize(params, record);
      if (refusedWrite) {
        audit(refusedWrite.ok ? 'ok' : refusedWrite.reason);
        return refusedWrite;
      }
      const outcome = await this.mutate<'retry' | ApprovalResolveResult>(() => {
        // ── Synchronous from here to the write: nothing can move in between. ──
        if (record.state !== 'pending') {
          return { result: { ok: false, reason: record.state === 'resolved' ? 'already-resolved' : 'expired', request: copyRequest(record) } };
        }
        if (record.pressedAt !== undefined || record.step) {
          return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } };
        }
        const now = this.deps.promptScreenMark?.(record.sessionId) ?? null;
        if (!now || now.incarnation !== live.mark.incarnation || now.keyInputRevision !== live.mark.keyInputRevision || this.askedNow(record.sessionId) !== asked) {
          return { result: { ok: false, reason: 'prompt-changed', request: copyRequest(record) } };
        }
        if (redrawn(now, live.mark)) return { result: 'retry' };
        const refusedNow = this.authorizedNow(params, record);
        if (refusedNow) return { result: refusedNow };
        record.pressedAt = this.now();
        let delivered = false;
        try {
          delivered = this.deps.writeToSession(record.sessionId, row.key);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] write failed for ${record.sessionId}: ${String(err)}`);
        }
        if (delivered) this.noteKeyWritten(params, record.sessionId);
        if (!delivered) {
          delete record.pressedAt;
          record.state = 'expired';
          record.resolvedAt = this.now();
          return {
            events: [{ type: 'expire', request: copyRequest(record) }],
            result: { ok: false, reason: 'prompt-gone', request: copyRequest(record) },
          };
        }
        record.decision = 'approve';
        record.selectedChoiceKey = row.key;
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        return {
          events: [{ type: 'press', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (result, durable) => (result !== 'retry' && result.ok ? { ...result, durable } : result));
      if (outcome === 'retry') continue;
      audit(outcome.ok ? 'pressed' : outcome.reason);
      return outcome;
    }
    return refuse('prompt-changed');
  }

  /**
   * The stepwise driver, first applied to the plan dialog's feedback: the
   * feedback row's number (the cursor moves into its text field; nothing is
   * submitted), the text as ONE bracketed paste (none for empty feedback),
   * then Enter, which rejects the plan with that feedback.
   *
   * Every key is the driver's own (`writeStepKey`): the pane's key revision
   * moves by exactly one per key and the returned revision is recorded on
   * `record.step`, so a revision past it can only be someone else's key. The
   * fence is checked synchronously right before every write, and every read
   * between keys must show what the last key should have drawn — the cursor
   * in the empty field, then the pasted text echoed there — within
   * STEP_RENDER_WAIT_MS, the whole answer within STEP_TOTAL_MS.
   *
   * The record belongs to the answer from its first key (`step`): no refresh,
   * supersede or screen-inferred expiry touches it while it runs. The last
   * key resolves it. Anything else after the first key — a human key, a
   * screen that never shows the expected state, a lost grant — leaves it
   * `partial` and pending: 409 `prompt-changed` with `effect:'partial'` now,
   * `already-answered` to every later answer, and the pane's own sweep settles
   * it. No key is ever typed to undo what was typed.
   */
  private async driveFeedback(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
    first: DialogRead,
    feedbackKey: string,
    answer: NonNullable<ApprovalResolveParams['decisionAnswer']>,
    audit: (outcome: string) => void,
    asked: string,
  ): Promise<ApprovalResolveResult> {
    const writeStepKey = this.deps.writeStepKey!;
    const sessionId = record.sessionId;
    // Empty or whitespace-only feedback is no feedback: the row key and Enter.
    const text = answer.text !== undefined && answer.text.trim() !== '' ? answer.text : undefined;
    const changed = (): ApprovalResolveResult => ({ ok: false, reason: 'prompt-changed', request: copyRequest(record) });
    if (text !== undefined) {
      // Checked here as well as by the route's parser: the text goes into a
      // bracketed paste, and a control character (ESC ending the paste early,
      // CR/LF submitting it) would turn the rest of it into keys.
      if (!isPasteSafeText(text)) {
        audit('invalid-text:control');
        return { ok: false, reason: 'invalid-text', textRefusal: 'unsafe-text', request: copyRequest(record) };
      }
      // The echo check reads the whole text back off the screen, so it must
      // fit in the field the pane can show.
      const max = planFeedbackMaxWidth(first.cols, first.height);
      if (textWidth(text) > max) {
        audit(`invalid-text:width>${max}`);
        return { ok: false, reason: 'invalid-text', textRefusal: 'too-wide', request: copyRequest(record) };
      }
    }
    const keys = [feedbackKey, ...(text !== undefined ? [`\x1b[200~${text}\x1b[201~`] : []), '\r'];
    if (keys.length > STEP_MAX_KEYS) return this.answerInTerminal(record, 'unsupported-shape');
    const plan = first.parsed.plan!;
    const placeholder = plan.feedback!.label;
    const compact = (value: string): string => normalizePromptText(value).replace(/\s+/g, '');
    const onField = (p: ParsedTerminalPrompt): boolean =>
      p.plan?.feedback?.key === feedbackKey && p.options.find((o) => o.selected)?.key === feedbackKey;
    // What the screen must show before key `index` (the one before it drawn).
    const expected = (index: number) => (p: ParsedTerminalPrompt): boolean => {
      if (!onField(p)) return false;
      const label = p.plan!.feedback!.label;
      return index === 1 ? label === placeholder : compact(label) === compact(text ?? '');
    };
    // A longer paste takes the TUI longer to draw.
    const renderWait = (index: number): number => STEP_RENDER_WAIT_MS
      + (index === 2 && text !== undefined ? Math.ceil(textWidth(text) / 100) * STEP_RENDER_WAIT_PER_100_MS : 0);
    const delay = this.deps.promptReadDelay
      ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    const deadline = this.now() + STEP_TOTAL_MS;

    /**
     * Stop after the first key, whatever stopped it: the step is left
     * `partial` (never undone), the answer says so (`effect: 'partial'`), and a
     * sweep that arrived while the step was running is applied now.
     */
    const stop = async (result: ApprovalResolveResult, why: string): Promise<ApprovalResolveResult> => {
      const failure = result.ok ? changed() : result;
      const out = await this.mutate<ApprovalResolveResult>(() => {
        const step = record.step;
        if (!step || step.answerId !== answer.clientAnswerId) return { result: failure };
        if (step.status === 'running') step.status = 'partial';
        const events: ApprovalEvent[] = [];
        const held = this.deferredExpiry.get(record.id);
        this.deferredExpiry.delete(record.id);
        if (record.state === 'pending' && held) {
          record.state = 'expired';
          record.resolvedAt = this.now();
          events.push({ type: 'expire', request: copyRequest(record) });
          this.deps.log?.('info', `[approvals] expired ${record.id} on ${sessionId} (${held}, held while its answer ran)`);
        } else if (record.state === 'pending') {
          events.push({ type: 'press', request: copyRequest(record) });
        }
        return {
          events,
          persist: true,
          result: { ...failure, effect: 'partial' as const, request: copyRequest(record) } as ApprovalResolveResult,
        };
      });
      audit(`${out.ok ? 'ok' : out.reason}:partial:${why}`);
      return out;
    };
    const unwritten = (why: string): ApprovalResolveResult => {
      audit(`prompt-changed:${why}`);
      return changed();
    };

    /** Poll the screen until it shows what key `index` needs, or say why not. */
    const awaitScreen = async (index: number): Promise<DialogRead | 'moved' | 'timeout' | 'gone'> => {
      const until = Math.min(this.now() + renderWait(index), deadline);
      const want = expected(index);
      let lastLook = false;
      for (;;) {
        let screen: Awaited<ReturnType<NonNullable<ApprovalRegistryDeps['readPromptScreen']>>> = null;
        try {
          screen = (await this.deps.readPromptScreen?.(sessionId)) ?? null;
        } catch {
          screen = null;
        }
        if (!screen) return 'gone';
        const step = record.step;
        if (!step || screen.mark.incarnation !== step.incarnation || screen.mark.keyInputRevision !== step.expectedRevision) {
          return 'moved';
        }
        const parsed = parsePlanPrompt(screen.rows, screen.cols ? { cols: screen.cols } : {});
        if (parsed?.active && parsed.plan?.frameFingerprint === plan.frameFingerprint && want(parsed)) {
          return { parsed, mark: screen.mark };
        }
        if (lastLook) return 'timeout';
        // Out of time: one more look after a last pause, then give up.
        if (this.now() >= until) lastLook = true;
        await delay(STEP_POLL_MS);
      }
    };

    let read = first;
    for (let index = 0; index < keys.length;) {
      if (index > 0) {
        const seen = await awaitScreen(index);
        if (typeof seen === 'string') return stop(changed(), seen);
        read = seen;
      }
      const refused = await this.reauthorize(params, record);
      if (refused) {
        if (index > 0) return stop(refused, 'authorize');
        audit(refused.ok ? 'ok' : refused.reason);
        return refused;
      }
      if (this.now() > deadline) return index > 0 ? stop(changed(), 'deadline') : unwritten('deadline');
      const at = index;
      const outcome = await this.mutate<'retry' | 'written' | 'moved' | ApprovalResolveResult>(() => {
        // ── Synchronous from here to the write: nothing can move in between. ──
        if (record.state !== 'pending') {
          return { result: { ok: false, reason: record.state === 'resolved' ? 'already-resolved' : 'expired', request: copyRequest(record) } };
        }
        const step = record.step;
        // The CAS: a stepwise answer starts only on a record nothing answered.
        if (at === 0 ? step !== undefined || record.pressedAt !== undefined
          : step?.answerId !== answer.clientAnswerId || step.status !== 'running') {
          return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } };
        }
        const now = this.deps.promptScreenMark?.(sessionId) ?? null;
        const revision = at === 0 ? read.mark.keyInputRevision : step!.expectedRevision;
        const incarnation = at === 0 ? read.mark.incarnation : step!.incarnation;
        const since = markSince(now, revision, incarnation, read.mark);
        if (!now || (at === 0 && this.askedNow(sessionId) !== asked)) return { result: 'moved' };
        if (since !== 'same') return { result: since };
        let written: number | null = null;
        try {
          written = writeStepKey(sessionId, keys[at]!);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] step write failed for ${sessionId}: ${String(err)}`);
        }
        if (written === null) return { result: 'moved' };
        const events: ApprovalEvent[] = [];
        if (at === 0) {
          record.step = {
            answerId: answer.clientAnswerId,
            index: 1,
            total: keys.length,
            expectedRevision: written,
            incarnation: now.incarnation ?? '',
            status: 'running',
            startedAt: this.now(),
          };
          events.push({ type: 'press', request: copyRequest(record) });
        } else {
          step!.index = at + 1;
          step!.expectedRevision = written;
        }
        // Every delivered key is on disk before the next one.
        if (at < keys.length - 1) return { events, persist: true, result: 'written' };
        // The last key: the plan is rejected with the feedback. The record is
        // closed here, before the pane's turn resumes (noteSubmitted), so the
        // pane's "answered" finds nothing left to sweep.
        this.deferredExpiry.delete(record.id);
        record.step!.status = 'done';
        record.state = 'resolved';
        record.decision = 'deny';
        record.selectedChoiceKey = feedbackKey;
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        record.resolvedAt = this.now();
        if (text !== undefined) {
          record.answerDigest = {
            textBytes: Buffer.byteLength(text, 'utf8'),
            textHash: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
          };
        }
        try {
          this.deps.noteSubmitted?.(sessionId);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] noteSubmitted failed for ${sessionId}: ${String(err)}`);
        }
        return {
          events: [{ type: 'resolve', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (result, durable) => (typeof result === 'object' && result.ok ? { ...result, durable } : result));
      if (outcome === 'written') {
        index++;
        continue;
      }
      if (outcome === 'retry') {
        // Output since the read: read again (and prove again, for the first key).
        if (at === 0) {
          const again = await this.readActiveDialog(sessionId);
          const proof = again && await this.provenDialog(record, again);
          if (!again || proof?.why !== 'ok') return unwritten('retry');
          read = again;
          asked = proof.asked;
        }
        if (this.now() > deadline) return at > 0 ? stop(changed(), 'deadline') : unwritten('deadline');
        continue;
      }
      if (outcome === 'moved') return at === 0 ? unwritten('input') : stop(changed(), 'input');
      if (!outcome.ok && at > 0) return stop(outcome, 'settled');
      audit(outcome.ok ? 'answered' : outcome.reason);
      return outcome;
    }
    return changed();
  }

  /**
   * A `decision-v2` answer to Claude's AskUserQuestion (`form.kind:
   * 'questions'` on an `awaiting_input` record, #1649). Fails closed at every
   * step, like answerPlan:
   *
   *   1. settled → `already-resolved` / `expired`; a stepwise answer started
   *      (`step`) → `already-answered`
   *   2. who: a human through the web answer route (its Symbol marker) →
   *      else `answer-in-terminal`; a record made without a form, or the
   *      `stepwise` switch off now → `unsupported-shape`
   *   3. what: the echoed `formFingerprint` must be the record's → else
   *      `prompt-changed`; the answer must fit the form (every question, keys
   *      it offers, one pick on a single-select, no `text`) → else
   *      `invalid-choice`; free text must be paste-safe, not the row's own
   *      placeholder, and fit one row of the pane → else `invalid-text`; an
   *      answer that takes more than STEP_MAX_KEYS keys → `unsupported-shape`
   *   4. when: not within TERMINAL_PROMPT_MIN_ANSWER_AGE_MS of creation
   *   5. the screen: the picker is re-read and must be exactly as Claude
   *      draws it before anyone touched it — the first question, no tab
   *      answered, the cursor on option 1, nothing ticked, the free-text row
   *      empty (askPickerUntouched) → else `prompt-changed`; a question gone
   *      from the screen expires the record (`prompt-gone`), as a v1 answer
   *      does; a question in a dialog this version cannot read, twice →
   *      `answer-in-terminal` / `unsupported-shape`
   *
   * `deny` (Cancel) is the v1 path's one Esc, behind its own screen proof and
   * fence. An answer runs the stepwise driver (see driveQuestions).
   */
  private async answerQuestions(params: ApprovalResolveParams, record: ApprovalRequest): Promise<ApprovalResolveResult> {
    const answer = params.decisionAnswer;
    const audit = (outcome: string): void => {
      const typed = (answer?.answers ?? []).reduce((n, a) => n + (a.other !== undefined ? Buffer.byteLength(a.other, 'utf8') : 0), 0);
      this.deps.log?.(
        'info',
        `[approvals] questions answer outcome=${outcome} record=${record.id} session=${record.sessionId} ` +
          `by="${logText(sanitizeResolvedBy(params.resolvedBy))}" action=${logText(answer?.action, 20) || '-'} ` +
          `other=${typed}B step=${record.step ? `${record.step.index}/${record.step.total}:${record.step.status}` : '-'} ` +
          `fp=${(record.formFingerprint ?? '').slice(0, 8) || '-'}`,
      );
    };
    const refuse = (reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'>): ApprovalResolveResult => {
      audit(reason);
      return { ok: false, reason, request: copyRequest(record) };
    };
    const inTerminal = (why: AnswerRefusalReason): ApprovalResolveResult => {
      audit(`answer-in-terminal:${why}`);
      return { ok: false, reason: 'answer-in-terminal', answerRefusal: why, request: copyRequest(record) };
    };
    if (record.state !== 'pending') {
      const reason = record.state === 'resolved' ? 'already-resolved' : 'expired';
      audit(reason);
      return {
        ok: false,
        reason,
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    }
    if (record.pressedAt !== undefined || record.step) return refuse('already-answered');
    if ((params.resolver ?? 'human') !== 'human' || params.decisionV2Answer !== DECISION_V2_WEB_ANSWER || !answer) {
      return inTerminal('no-capability');
    }
    const form = record.form;
    const questions = form?.questions ?? [];
    if (!form || questions.length === 0 || record.channel !== 'fenced-keys' || !record.formFingerprint
      || !this.decisionChannels().stepwise || !this.deps.writeStepKey || !this.deps.readPromptScreen || !this.deps.promptScreenMark) {
      return inTerminal('unsupported-shape');
    }
    if (answer.formFingerprint !== record.formFingerprint) return refuse('prompt-changed');
    const built = nativeV2Answer(form, answer);
    if (!built) return refuse('invalid-choice');
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) return refuse('answer-too-soon');
    if (built.decision === 'deny') {
      audit('deny:escape');
      return this.resolve({
        id: record.id,
        decision: 'deny',
        resolvedBy: params.resolvedBy,
        ...(params.resolver ? { resolver: params.resolver } : {}),
        ...(params.authorize ? { authorize: params.authorize } : {}),
      });
    }
    const answers: AskAnswer[] = built.answers ?? [];
    for (const a of answers) {
      if (a.other === undefined) continue;
      // The text goes into one bracketed paste (a control character would end
      // it early or submit the field), its echo must be told apart from the
      // empty row, and its row must not read as a checkbox row.
      const refusal = !isPasteSafeText(a.other) || readsAsCheckbox(a.other)
        ? 'unsafe-text'
        : isFreeTextPlaceholder(a.other) ? 'matches-placeholder' : null;
      if (refusal) {
        audit(`invalid-text:${refusal}`);
        return { ok: false, reason: 'invalid-text', textRefusal: refusal, request: copyRequest(record) };
      }
    }
    const steps = askAnswerSteps(questions, answers);
    if (steps.length > STEP_MAX_KEYS) return inTerminal('unsupported-shape');

    const refusedEarly = await this.reauthorize(params, record);
    if (refusedEarly) {
      audit(refusedEarly.ok ? 'ok' : refusedEarly.reason);
      return refusedEarly;
    }
    // The question is on screen, in a dialog this version does not know.
    const unknownDialog = (rows: readonly string[]): boolean => !askPickerOnScreen(rows) && questionProof(rows, record) !== 'absent';
    let first = await this.readQuestionScreen(record.sessionId);
    if (first && unknownDialog(first.rows)) {
      // Perhaps a frame still being drawn: look once more.
      await (this.deps.promptReadDelay ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); })))(TERMINAL_PROMPT_CREATE_READ_GAP_MS);
      first = await this.readQuestionScreen(record.sessionId);
    }
    if (!first) {
      audit('prompt-changed:unreadable');
      return { ok: false, reason: 'prompt-changed', request: copyRequest(record) };
    }
    // Claude Code's screen-reader layout: no picker the steps can drive.
    if (showsScreenReaderKeyRow(first.rows)) return inTerminal('unsupported-shape');
    const picker = parseAskPicker(first.rows);
    const untouched = askPickerUntouchedRead(picker, questions, first.unknown, answers);
    if (untouched !== 'meets') {
      const hint = askPickerOnScreen(first.rows);
      // Nothing of the question on screen, and no picker either: it was
      // answered or dismissed at the terminal. Same outcome as a v1 answer.
      // A picker whose rows a short pane scrolled is still up.
      if (!picker && !hint && questionProof(first.rows, record) === 'absent') {
        const gone = await this.mutate<ApprovalResolveResult>(() => {
          if (record.state !== 'pending' || record.step) return { result: changedResult(record) };
          return this.expireUnpressed(record, first.rows, 'prompt-gone', 'its question is not on screen');
        });
        audit(gone.ok ? 'ok' : gone.reason);
        return gone;
      }
      // `unknown`: the picker matches, but the label of an option the answer
      // chooses holds a cell the read could not see.
      const outcome = picker && untouched === 'differs' ? 'picker-differs' : picker || hint ? 'picker-unreadable' : 'no-picker';
      if (!picker) {
        // What the read saw, as shapes only, so the next refusal of a picker
        // that looked up can be told apart from a screen that really changed.
        this.deps.log?.(
          'info',
          `[approvals] questions screen shape outcome=${outcome} record=${record.id} drawn=${first.rows.length} `
            + `cols=${first.cols ?? '-'} tail=[${askScreenShape(first.rows, ASK_SHAPE_LOG_ROWS)}]`,
        );
      }
      // Sent again, the answer would fail the same way (Claude Code redrew its
      // dialog): say where it can be answered. Nothing is typed either way.
      // (A read with cells it could not see may be whole the next time.)
      if (outcome === 'no-picker' && !first.unknown) return inTerminal('unsupported-shape');
      audit(`prompt-changed:${outcome}`);
      return { ok: false, reason: 'prompt-changed', request: copyRequest(record) };
    }
    // The echo check reads the whole text back off its row.
    const maxWidth = askOtherMaxWidth(first.cols);
    if (answers.some((a) => a.other !== undefined && textWidth(a.other) > maxWidth)) {
      audit(`invalid-text:width>${maxWidth}`);
      return { ok: false, reason: 'invalid-text', textRefusal: 'too-wide', request: copyRequest(record) };
    }
    return this.driveQuestions(params, record, first, steps, answers, answer, audit);
  }

  /** One screen read with the pane's state at that instant, or null. Outside the chain. */
  private async readQuestionScreen(
    sessionId: string,
  ): Promise<{ rows: readonly string[]; mark: PromptScreenMark; cols?: number; unknown?: readonly string[] } | null> {
    try {
      return (await this.deps.readPromptScreen?.(sessionId)) ?? null;
    } catch (err) {
      this.deps.log?.('warn', `[approvals] prompt screen read failed for ${sessionId}: ${String(err)}`);
      return null;
    }
  }

  /**
   * The stepwise driver applied to Claude's AskUserQuestion picker: the keys
   * askAnswerSteps lists, one at a time, each written only once the screen
   * shows exactly what the key before it should have drawn (askScreenMeets),
   * within STEP_RENDER_WAIT_MS, the whole answer within STEP_TOTAL_MS. Every
   * key is the driver's own (`writeStepKey`), fenced synchronously right
   * before it is written, its revision recorded on `record.step` so that any
   * other key is seen — exactly as driveFeedback does.
   *
   * On a review screen the driver checks every question is listed with the
   * answer given before it presses `1`. The last key does NOT resolve the
   * record: the driver then waits for the screen to confirm the answer
   * (answersConfirmed — the picker gone and a NEW "User answered Claude's
   * questions" block listing exactly these answers). Confirmed → resolved,
   * and only then does the pane's turn resume (`noteSubmitted`). Not
   * confirmed within ASK_CONFIRM_WAIT_MS → 409 `answer-uncertain`: every key
   * was typed, but whether the answer landed as given is not known. The
   * record stays pending as `partial`, with no decision (`already-answered`
   * from then on); Claude's own report that the question was answered
   * resolves it as this answer, and any other end expires it.
   *
   * Anything else after the first key — a human key, a screen that never
   * shows the expected state, a lost grant, the record settled — stops it
   * `partial`: 409 `prompt-changed` (or the stopping reason) with `effect:
   * 'partial'`. No key is ever typed to undo what was typed. While keys that
   * cannot have submitted the answer are still being typed, a newer prompt or
   * gate on the pane does not supersede the record: the supersede is held and
   * applied if the answer stops (typingAnswer).
   */
  private async driveQuestions(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
    first: { rows: readonly string[]; mark: PromptScreenMark; cols?: number },
    steps: readonly AskStep[],
    answers: readonly AskAnswer[],
    answer: DecisionAnswer,
    audit: (outcome: string) => void,
  ): Promise<ApprovalResolveResult> {
    const writeStepKey = this.deps.writeStepKey!;
    const sessionId = record.sessionId;
    const questions = record.form!.questions!;
    const changed = (): ApprovalResolveResult => changedResult(record);
    const delay = this.deps.promptReadDelay
      ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
    const deadline = this.now() + STEP_TOTAL_MS;
    const typed = answers.flatMap((a) => (a.other !== undefined ? [a.other] : []));
    const joined = typed.join('\u0000');
    const answerDigest = typed.length > 0
      ? { textBytes: Buffer.byteLength(joined, 'utf8'), textHash: crypto.createHash('sha256').update(joined, 'utf8').digest('hex') }
      : undefined;
    const ours = (): boolean => record.step?.answerId === answer.clientAnswerId;

    /**
     * Stop after the first key: the step is left `partial` (never undone) and
     * the answer says what happened. `uncertain`: every key that could submit
     * the answer was typed and the screen never confirmed it; the step keeps
     * who answered, so that only Claude's own "answered" report resolves the
     * record (see expirePendingWhere). A supersede held while the answer was
     * typing is applied now, else a sweep held while it ran is — through the
     * same rules as any sweep.
     */
    const stop = async (result: ApprovalResolveResult, why: string, uncertain = false): Promise<ApprovalResolveResult> => {
      const failure = result.ok ? changed() : result;
      const out = await this.mutate<ApprovalResolveResult>(() => {
        const step = record.step;
        if (!step || !ours()) return { result: failure };
        if (step.status === 'running') step.status = 'partial';
        if (uncertain) step.uncertainBy = sanitizeResolvedBy(params.resolvedBy);
        const events: ApprovalEvent[] = [];
        const held = this.deferredExpiry.get(record.id);
        const heldAnswered = this.deferredAnswered.get(record.id);
        this.deferredExpiry.delete(record.id);
        this.deferredAnswered.delete(record.id);
        const replaced = this.deferredSupersede.delete(record.id);
        if (record.state === 'pending' && replaced) {
          record.state = 'superseded';
          record.resolvedAt = this.now();
          this.typedAnswers.delete(record.id);
          events.push({ type: 'supersede', request: copyRequest(record) });
          this.deps.log?.('info', `[approvals] superseded ${record.id} on ${sessionId} (held while its answer typed)`);
        } else if (record.state === 'pending' && held) {
          events.push(...this.expirePendingWhere((r) => r.id === record.id, held, heldAnswered));
          this.deps.log?.('info', `[approvals] settled ${record.id} on ${sessionId} (${held}, held while its answer ran)`);
        } else if (record.state === 'pending') {
          events.push({ type: 'press', request: copyRequest(record) });
        }
        return {
          events,
          persist: true,
          result: uncertain
            ? { ok: false, reason: 'answer-uncertain', effect: 'uncertain' as const, request: copyRequest(record) }
            : { ...failure, effect: 'partial' as const, request: copyRequest(record) } as ApprovalResolveResult,
        };
      });
      audit(`${out.ok ? 'ok' : out.reason}:${uncertain ? 'uncertain' : 'partial'}:${why}`);
      return out;
    };
    const unwritten = (why: string): ApprovalResolveResult => {
      audit(`prompt-changed:${why}`);
      return changed();
    };
    /**
     * Confirmed on screen: the record resolves (a sweep, or a dialog that
     * replaced it, that got there first keeps its state) and the pane's turn
     * resumes — only now, so an answer that is never confirmed leaves the pane
     * blocked on its question, where the screen verifier keeps watching it.
     */
    const finish = async (): Promise<ApprovalResolveResult> => {
      const out = await this.mutate<ApprovalResolveResult>(() => {
        const step = record.step;
        if (!step || !ours()) return { result: changed() };
        this.deferredExpiry.delete(record.id);
        this.deferredAnswered.delete(record.id);
        this.deferredSupersede.delete(record.id);
        this.typedAnswers.delete(record.id);
        step.status = 'done';
        // Closed before the steps planned for it (a single multi-select with no review).
        step.total = step.index;
        // Replaced (a newer dialog's own wait is the pane's now) or swept: the
        // record keeps its state and the pane is left alone.
        if (record.state !== 'pending') return { persist: true, result: { ok: true, request: copyRequest(record), durable: true } };
        this.noteSubmittedSafely(sessionId);
        record.state = 'resolved';
        record.decision = 'approve';
        record.resolvedBy = sanitizeResolvedBy(params.resolvedBy);
        record.resolvedAt = this.now();
        if (answerDigest) record.answerDigest = answerDigest;
        return {
          events: [{ type: 'resolve', request: copyRequest(record) }],
          result: { ok: true, request: copyRequest(record), durable: true },
        };
      }, (r, durable) => (r.ok ? { ...r, durable } : r));
      audit(out.ok ? 'answered' : out.reason);
      return out;
    };

    type Screen = { rows: readonly string[]; mark: PromptScreenMark; cols?: number };
    /** Poll the screen until it shows what `expect` says, or say why not. */
    const awaitScreen = async (
      step: AskStep,
      baseline: AskConfirmBaseline,
    ): Promise<Screen | { closed: true } | 'moved' | 'timeout' | 'gone' | 'mismatch'> => {
      const paste = step.key.startsWith('\x1b[200~') ? step.key.slice(6, -6) : undefined;
      const wait = STEP_RENDER_WAIT_MS + (paste !== undefined ? Math.ceil(textWidth(paste) / 100) * STEP_RENDER_WAIT_PER_100_MS : 0);
      const until = Math.min(this.now() + wait, deadline);
      // From 2.1.339 this key submits ONE multi-select question with no review:
      // once the picker is gone, the report gets the time any last key gives it.
      const confirmUntil = this.now() + ASK_CONFIRM_WAIT_MS;
      let lastLook = false;
      // A review of this prompt listing other answers, seen twice in a row
      // (once could be a frame still being drawn): nothing has been submitted.
      let reviewMismatch = 0;
      for (;;) {
        const screen = await this.readQuestionScreen(sessionId);
        if (!screen) return 'gone';
        const progress = record.step;
        if (!progress || screen.mark.incarnation !== progress.incarnation || screen.mark.keyInputRevision !== progress.expectedRevision) {
          return 'moved';
        }
        const picker = parseAskPicker(screen.rows);
        const wantsReview = step.expect.view === 'review' || step.expect.view === 'review-or-closed';
        if (step.expect.view === 'review-or-closed') {
          if (askScreenMeets(picker, { view: 'review' }, questions, answers, screen.unknown)) return screen;
          if (answersConfirmed(screen.rows, baseline, questions, answers)) return { closed: true };
        } else if (askScreenMeets(picker, step.expect, questions, answers, screen.unknown)) {
          return screen;
        }
        if (wantsReview && askReviewOf(picker, questions)) {
          if (++reviewMismatch >= 2) return 'mismatch';
        } else {
          reviewMismatch = 0;
        }
        if (lastLook) return 'timeout';
        const closed = step.expect.view === 'review-or-closed' && !askPickerOnScreen(screen.rows);
        // Out of time: one more look after a last pause, then give up.
        if (this.now() >= (closed ? confirmUntil : until)) lastLook = true;
        await delay(STEP_POLL_MS);
      }
    };

    /** After the last key: does the screen confirm the answer within ASK_CONFIRM_WAIT_MS? */
    const confirmed = (baseline: AskConfirmBaseline, incarnation: string): Promise<boolean> => awaitAnswerConfirmed({
      read: () => this.readQuestionScreen(sessionId),
      baseline,
      questions,
      answers,
      incarnation,
      now: () => this.now(),
      delay,
    });

    let read: Screen = first;
    // "User answered" blocks on the screen the key that may close the picker was typed over.
    let baseline = askConfirmBaseline(first.rows);
    for (let index = 0; index < steps.length;) {
      if (index > 0) {
        const seen = await awaitScreen(steps[index - 1]!, baseline);
        if (typeof seen === 'string') {
          // After a key that may have submitted the picker, nothing typed can
          // be ruled out — unless the review is up, listing other answers.
          return stop(changed(), seen, seen !== 'mismatch' && steps[index - 1]!.expect.view === 'review-or-closed');
        }
        if ('closed' in seen) return finish();
        read = seen;
      }
      const refused = await this.reauthorize(params, record);
      if (refused) {
        if (index > 0) return stop(refused, 'authorize');
        audit(refused.ok ? 'ok' : refused.reason);
        return refused;
      }
      if (this.now() > deadline) return index > 0 ? stop(changed(), 'deadline') : unwritten('deadline');
      const at = index;
      const outcome = await this.mutate<'retry' | 'written' | 'moved' | ApprovalResolveResult>(() => {
        // ── Synchronous from here to the write: nothing can move in between. ──
        if (record.state !== 'pending') {
          return { result: { ok: false, reason: record.state === 'resolved' ? 'already-resolved' : 'expired', request: copyRequest(record) } };
        }
        const step = record.step;
        // The CAS: a stepwise answer starts only on a record nothing answered.
        if (at === 0 ? step !== undefined || record.pressedAt !== undefined : !ours() || step!.status !== 'running') {
          return { result: { ok: false, reason: 'already-answered', request: copyRequest(record) } };
        }
        const now = this.deps.promptScreenMark?.(sessionId) ?? null;
        const revision = at === 0 ? read.mark.keyInputRevision : step!.expectedRevision;
        const incarnation = at === 0 ? read.mark.incarnation : step!.incarnation;
        const since = markSince(now, revision, incarnation, read.mark);
        if (!now) return { result: 'moved' };
        if (since !== 'same') return { result: since };
        let written: number | null = null;
        try {
          written = writeStepKey(sessionId, steps[at]!.key);
        } catch (err) {
          this.deps.log?.('warn', `[approvals] step write failed for ${sessionId}: ${String(err)}`);
        }
        if (written === null) return { result: 'moved' };
        const events: ApprovalEvent[] = [];
        if (at === 0) {
          record.step = {
            answerId: answer.clientAnswerId,
            index: 1,
            total: steps.length,
            expectedRevision: written,
            incarnation: now.incarnation ?? '',
            status: 'running',
            startedAt: this.now(),
          };
          // Settled elsewhere (superseded, swept) since: nothing reads theirs.
          for (const id of this.typedAnswers.keys()) {
            if (!this.requests.some((r) => r.id === id && r.state === 'pending')) this.typedAnswers.delete(id);
          }
          this.typedAnswers.set(record.id, { questions, answers });
          events.push({ type: 'press', request: copyRequest(record) });
        } else {
          step!.index = at + 1;
          step!.expectedRevision = written;
        }
        // A key that may submit the answer: from here only the screen can say
        // where the answer is. The record stays pending, with no decision,
        // until the screen confirms it (finish) or it is settled.
        const view = steps[at]!.expect.view;
        if (view === 'closed' || view === 'review-or-closed') record.step!.mayBeSubmitted = true;
        // Every delivered key is on disk before the next one.
        return { events, persist: true, result: 'written' };
      });
      if (outcome === 'written') {
        const view = steps[at]!.expect.view;
        if (view === 'closed' || view === 'review-or-closed') baseline = askConfirmBaseline(read.rows);
        index++;
        continue;
      }
      if (outcome === 'retry') {
        // Output since the read: read again (and prove again, for the first key).
        if (at === 0) {
          const again = await this.readQuestionScreen(sessionId);
          if (!again || askPickerUntouchedRead(parseAskPicker(again.rows), questions, again.unknown, answers) !== 'meets') return unwritten('retry');
          read = again;
        }
        if (this.now() > deadline) return at > 0 ? stop(changed(), 'deadline') : unwritten('deadline');
        continue;
      }
      if (outcome === 'moved') return at === 0 ? unwritten('input') : stop(changed(), 'input');
      if (at > 0) return stop(outcome, 'settled');
      audit(outcome.ok ? 'ok' : outcome.reason);
      return outcome;
    }
    const incarnation = record.step?.incarnation ?? '';
    if (await confirmed(baseline, incarnation)) return finish();
    return stop(changed(), 'unconfirmed', true);
  }

  /** The pane's turn resumes after the driver's last key; a failure is only logged. */
  private noteSubmittedSafely(sessionId: string): void {
    try {
      this.deps.noteSubmitted?.(sessionId);
    } catch (err) {
      this.deps.log?.('warn', `[approvals] noteSubmitted failed for ${sessionId}: ${String(err)}`);
    }
  }

  /**
   * A `decision-v2` answer (`POST /api/approvals/:id/answer`) for a record
   * that is not native and not a plan dialog (see answerPlan): after the
   * lifecycle checks every such record refuses it as `unsupported-shape`.
   */
  private refuseDecisionAnswer(params: ApprovalResolveParams, record: ApprovalRequest | undefined): ApprovalResolveResult {
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.state !== 'pending') {
      return {
        ok: false,
        reason: record.state === 'resolved' ? 'already-resolved' : 'expired',
        ...(record.resolvedBy !== undefined ? { resolvedBy: record.resolvedBy } : {}),
        request: copyRequest(record),
      };
    }
    if ((params.resolver ?? 'human') !== 'human' || params.decisionV2Answer !== DECISION_V2_WEB_ANSWER) {
      return this.answerInTerminal(record, 'no-capability');
    }
    // The reflex guard every remote answer takes, in place before any form
    // producer can make this path answer something.
    if (this.now() - record.createdAt < TERMINAL_PROMPT_MIN_ANSWER_AGE_MS) {
      return { ok: false, reason: 'answer-too-soon', request: copyRequest(record) };
    }
    return this.answerInTerminal(record, 'unsupported-shape');
  }

  /**
   * The dialog on screen changed under an answer: replace the record with one
   * built from what is there now (a new id and fingerprint), so the phone
   * re-reads and can answer the dialog that is actually up. `create` carries
   * `replaces`, so the push carries over rather than firing again.
   */
  private async supersedeWithFresh(record: ApprovalRequest, live: DialogRead): Promise<ApprovalRequest | null> {
    // The package line carries over only while the fresh record's call is
    // still the command it was read from (buildTerminalPrompt checks).
    const previousCommand = identityOf(record)?.call?.command;
    // The same dialog has the same asker.
    const previous = identityOf(record);
    const askedBy = previous?.screenFp === live.parsed.fingerprint ? previous?.askedBy : undefined;
    const note: TerminalPromptNote = {
      sessionId: record.sessionId,
      agent: record.agent,
      ...(askedBy ? { agentId: askedBy } : {}),
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.toolName ? { toolName: record.toolName } : {}),
      ...(record.newPackages && previousCommand !== undefined
        ? { packageCheck: { command: previousCommand, newPackages: record.newPackages } }
        : {}),
      source: 'detector',
    };
    const fresh = this.buildTerminalPrompt(note, live, this.bindingFor(record.sessionId, note, live, await this.toolUsesFor(record.sessionId, live)));
    const replaced = await this.mutate<ApprovalRequest | null>(() => {
      // A stepwise answer owns the record from its first key: never replaced.
      if (record.state !== 'pending' || record.pressedAt !== undefined || record.step) return { result: null };
      keepAutoDenyAt(fresh, record);
      this.dialogReads.delete(record.id);
      record.state = 'superseded';
      record.resolvedAt = this.now();
      fresh.createdAt = this.now();
      this.requests.push(fresh);
      return {
        events: [
          { type: 'supersede', request: copyRequest(record) },
          { type: 'create', request: copyRequest(fresh), replaces: record.id },
        ],
        result: copyRequest(record),
      };
    });
    // A read that missed some cells says nothing lasting about the dialog.
    if (replaced && !fresh.promptFingerprint && (live.parsed.cut || (!live.parsed.topRuleFound && this.tallState(record.sessionId) !== 'never'))) {
      this.upgradeTerminalPromptLater(note, fresh.id).catch((err: unknown) => {
        this.deps.log?.('warn', `[approvals] terminal prompt upgrade failed for ${record.sessionId}: ${String(err)}`);
      });
    }
    return replaced;
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /**
   * Run one mutation with exclusive access to `this.requests`, then persist and
   * fan out its events. Every mutator goes through here; nothing mutates
   * `this.requests` outside a `mutate` body.
   */
  private mutate<R = void>(
    body: () => ApprovalEvent[] | { events?: ApprovalEvent[]; result: R; persist?: boolean } | Promise<
      ApprovalEvent[] | { events?: ApprovalEvent[]; result: R; persist?: boolean }
    >,
    /**
     * Last look at the result, once the write outcome is known. The body cannot
     * know it — the persist happens after the body returns — so a caller that
     * needs to report durability folds it in here.
     */
    finalize?: (result: R, durable: boolean) => R,
  ): Promise<R> {
    const run = this.chain.then(async () => {
      const out = await body();
      const events = Array.isArray(out) ? out : (out.events ?? []);
      const result = Array.isArray(out) ? (undefined as unknown as R) : out.result;
      // No events means nothing changed, so nothing had to be written.
      let durable = true;
      // `persist`: a change no event announces (a stepwise answer's progress).
      if (events.length > 0 || (!Array.isArray(out) && out.persist === true)) {
        for (const event of events) {
          if (event.request.native && event.request.state !== 'pending' && event.type !== 'supersede') {
            this.rememberNativeSettled(event.request.native);
          }
          if (event.request.kind !== 'terminal_prompt') continue;
          if (event.request.state !== 'resolved' && event.request.state !== 'expired') continue;
          const settled = this.requests.find((r) => r.id === event.request.id);
          if (settled) this.pruneEvidence(settled);
        }
        this.requests = trimHistory(this.requests);
        durable = await this.persist();
        for (const event of events) this.emit(event);
      }
      return finalize ? finalize(result, durable) : result;
    });
    // Keep the chain alive across a rejection (deckDecisionStore does the same):
    // one throwing mutation must not wedge every later one.
    this.chain = run.catch(() => undefined);
    return run;
  }

  private rememberNativeSettled(native: NativeDecisionRef): void {
    const now = this.now();
    this.nativeSettled.set(nativeKey(native), now);
    if (this.nativeSettled.size <= NATIVE_SETTLED_MEMORY_MAX) return;
    for (const [key, at] of this.nativeSettled) {
      if (now - at >= NATIVE_SETTLED_MEMORY_MS || this.nativeSettled.size > NATIVE_SETTLED_MEMORY_MAX) {
        this.nativeSettled.delete(key);
      }
    }
  }

  /**
   * Claude's reported answers (question text → answer) are exactly what the
   * driver typed for record `id`: every question listed once, each with the
   * answer given (see answerListMatches).
   */
  private answeredAsTyped(id: string, answered: Readonly<Record<string, string>> | undefined): boolean {
    const typed = this.typedAnswers.get(id);
    if (!typed || !answered || Object.keys(answered).length !== typed.questions.length) return false;
    return typed.questions.every((q, j) => {
      const reported = Object.prototype.hasOwnProperty.call(answered, q.text) ? answered[q.text] : undefined;
      return typeof reported === 'string' && answerListMatches(reported, answerLabels(q, typed.answers[j]!));
    });
  }

  /** Flip every pending record matching `match`. Returns the events to fan out. */
  private expirePendingWhere(
    match: (r: ApprovalRequest) => boolean,
    reason: ApprovalExpiryReason,
    answered?: Readonly<Record<string, string>>,
    desk?: DeskAnswer,
  ): ApprovalEvent[] {
    const events: ApprovalEvent[] = [];
    for (const r of this.requests) {
      if (r.state !== 'pending' || !match(r)) continue;
      // Only the agent's own events, the pane's end, the turn's end and a
      // restart settle a native decision — never what the screen suggests.
      if (isNative(r) && SCREEN_INFERRED_EXPIRY.has(reason)) continue;
      // A stepwise answer in progress: its own keys move the screen (and the
      // pane's "answered"), so nothing the screen suggests settles it. The
      // driver closes it, or leaves it `partial` for the sweep to settle.
      if (r.step?.status === 'running' && SCREEN_INFERRED_EXPIRY.has(reason)) {
        // The first reason is kept, except that Claude's own word that the
        // question was answered wins: it is what settles an answer the
        // screen never confirmed (see below).
        if (!this.deferredExpiry.has(r.id) || reason === 'answered-locally') {
          this.deferredExpiry.set(r.id, reason);
          if (reason === 'answered-locally' && answered) this.deferredAnswered.set(r.id, answered);
        }
        continue;
      }
      // A terminal_prompt whose remote answer was written RESOLVES when its
      // dialog is gone (the answered path, the screen check, the turn's end).
      // A question whose stepwise answer ended `answer-uncertain` resolves,
      // as that answer, only on Claude's own report that it was answered
      // with exactly these answers; any other end (answered otherwise,
      // dismissed, the turn over, the pane gone) expires it.
      const unconfirmed = r.step?.uncertainBy;
      const asTyped = unconfirmed !== undefined && reason === 'answered-locally' && this.answeredAsTyped(r.id, answered);
      this.typedAnswers.delete(r.id);
      // Before the read is dropped: only a dialog no remote answer touched.
      if (desk && r.kind === 'terminal_prompt' && r.pressedAt === undefined && !asTyped && !isNative(r)) this.settleAtDesk(r, desk);
      this.dialogReads.delete(r.id);
      if (r.pressedAt !== undefined || asTyped) {
        r.state = 'resolved';
        r.resolvedAt = this.now();
        if (unconfirmed !== undefined) {
          r.decision = 'approve';
          r.resolvedBy = unconfirmed;
        }
        events.push({ type: 'resolve', request: copyRequest(r) });
        continue;
      }
      r.state = 'expired';
      r.resolvedAt = this.now();
      if (reason === 'answered-locally' && answered && r.kind === 'awaiting_input') {
        const local = localAnswerFor(r, answered);
        if (local) r.localAnswer = local;
      }
      // #783 — cancel the broker waiter so the bridge defers immediately.
      if (r.kind === 'awaiting_permission') {
        this.deps.notifyGateDropped?.(r.id);
      }
      events.push({ type: 'expire', request: copyRequest(r) });
    }
    if (events.length > 0) {
      this.deps.log?.(
        'info',
        `[approvals] expired ${events.length} pending request(s) (${reason})`,
      );
    }
    return events;
  }

  /**
   * Only a person approves. wmux has no automated approver; one that declares
   * itself is refused, on a screen press and a permission gate alike, and the
   * request stays pending for a person. A deny passes from anyone: it cancels
   * the tool call and gives the turn back.
   */
  private refuseAutomatedApprove(params: ApprovalResolveParams, record: ApprovalRequest): ApprovalResolveResult | null {
    if ((params.resolver ?? 'human') === 'human' || params.decision === 'deny') return null;
    this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: only a person approves`);
    return { ok: false, reason: 'out-of-scope', request: copyRequest(record) };
  }

  /**
   * A paired PC's approval (a REMOTE_* marker) is taken only as one of its
   * three shapes: a pending, non-native `terminal_prompt`; `authorize` and
   * `authorizeNow` both present; no web marker beside it; the Yes as an
   * approve, the Esc as a deny, and on a plan dialog only `approve-manual`.
   * Null: go on to the branch, which checks everything else.
   */
  private refuseRemoteShape(params: ApprovalResolveParams, record: ApprovalRequest | undefined): ApprovalResolveResult | null {
    if (!record) return { ok: false, reason: 'not-found' };
    const refuse = (why: string, reason: Exclude<ApprovalResolveFailure, 'answer-in-terminal'> = 'invalid-choice'): ApprovalResolveResult => {
      this.deps.log?.('info', `[approvals] remote answer refused for ${record.id}: ${why}`);
      return { ok: false, reason, request: copyRequest(record) };
    };
    if (record.kind !== 'terminal_prompt' || isNative(record)) return this.answerInTerminal(record, 'no-capability');
    if (!params.authorize || !params.authorizeNow) return refuse('no authorize', 'unauthorized');
    const answer = params.terminalPromptAnswer === REMOTE_TERMINAL_PROMPT_ANSWER;
    const decline = params.terminalPromptDecline === REMOTE_TERMINAL_PROMPT_DECLINE;
    const plan = params.decisionV2Answer === REMOTE_DECISION_V2_ANSWER;
    if ([answer, decline, plan].filter(Boolean).length !== 1
      || params.terminalPromptAnswer === TERMINAL_PROMPT_WEB_ANSWER
      || params.terminalPromptDecline === TERMINAL_PROMPT_WEB_DECLINE
      || params.decisionV2Answer === DECISION_V2_WEB_ANSWER
      || params.resolver === 'automated') {
      return refuse('mixed markers');
    }
    if (answer && (params.decision !== 'approve' || params.choiceKey === undefined || params.decisionAnswer !== undefined)) return refuse('not a plain approve');
    if (decline && (params.decision !== 'deny' || params.choiceKey !== undefined || params.decisionAnswer !== undefined)) return refuse('not a decline');
    if (plan && (record.form?.kind !== 'plan' || params.decision !== 'approve' || params.decisionAnswer?.action !== PLAN_ACTION_APPROVE
      || params.decisionAnswer.text !== undefined || params.decisionAnswer.answers !== undefined)) {
      return refuse('not a manual approve');
    }
    return null;
  }

  /** `authorizeNow`, in the write block: a refusal, or null to write. A throw refuses. */
  private authorizedNow(params: ApprovalResolveParams, record: ApprovalRequest): ApprovalResolveResult | null {
    if (!params.authorizeNow) return null;
    let ok = false;
    try {
      ok = params.authorizeNow(copyRequest(record)) === true;
    } catch (err) {
      this.deps.log?.('warn', `[approvals] authorizeNow threw for ${record.id}: ${String(err)}`);
    }
    return ok ? null : { ok: false, reason: 'unauthorized', request: copyRequest(record) };
  }

  /** `onKeyWritten`, right after a key landed: the pane's key revision now. */
  private noteKeyWritten(params: ApprovalResolveParams, sessionId: string): void {
    if (!params.onKeyWritten) return;
    let revision: number | null = null;
    try {
      revision = this.deps.promptScreenMark?.(sessionId)?.keyInputRevision ?? null;
    } catch {
      revision = null;
    }
    try {
      params.onKeyWritten(revision);
    } catch (err) {
      this.deps.log?.('warn', `[approvals] onKeyWritten threw for ${sessionId}: ${String(err)}`);
    }
  }

  /**
   * Run the caller's `authorize` (see ApprovalResolveParams). Returns the
   * refusal to answer with, or null when the caller may proceed. A throw, a
   * rejection or an unknown verdict fails closed as `unauthorized`; a check
   * that does not settle within `authorizeTimeoutMs` fails closed as
   * `authorization-unconfirmed` (retryable — the credential may be fine). The
   * record is left exactly as it was: no state change, no event, no persist.
   */
  private async reauthorize(
    params: ApprovalResolveParams,
    record: ApprovalRequest,
  ): Promise<ApprovalResolveResult | null> {
    const authorize = params.authorize;
    if (!authorize) return null;
    let verdict: 'ok' | 'expired' | 'read-only' | 'timeout';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      verdict = await Promise.race([
        authorize(copyRequest(record)),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.deps.authorizeTimeoutMs ?? 2000);
        }),
      ]);
    } catch (err) {
      this.deps.log?.('warn', `[approvals] authorize threw for ${record.id}: ${String(err)}`);
      verdict = 'expired';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (verdict === 'ok') return null;
    if (verdict === 'timeout') {
      this.deps.log?.('warn', `[approvals] authorize timed out for ${record.id}`);
    }
    return {
      ok: false,
      reason: verdict === 'read-only' ? 'input-revoked'
        : verdict === 'timeout' ? 'authorization-unconfirmed'
        : 'unauthorized',
      request: copyRequest(record),
    };
  }

  /** A 501 `answer-in-terminal` for a press the daemon cannot make, naming why. */
  private answerInTerminal(record: ApprovalRequest, why: AnswerRefusalReason): ApprovalResolveResult {
    this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: answer in terminal (${why})`);
    return { ok: false, reason: 'answer-in-terminal', answerRefusal: why, request: copyRequest(record) };
  }

  /** Expire an `awaiting_input` record without writing to its pane (inside the mutation chain). */
  private expireUnpressed(
    record: ApprovalRequest,
    rows: readonly string[],
    reason: 'prompt-gone',
    why: string,
  ): { events: ApprovalEvent[]; result: ApprovalResolveResult } {
    record.state = 'expired';
    record.resolvedAt = this.now();
    if (rows.length > 0) record.screenTail = formatScreenTail(rows);
    this.deps.log?.('info', `[approvals] refused ${record.id} on ${record.sessionId}: ${why}`);
    return {
      events: [{ type: 'expire', request: copyRequest(record) }],
      result: { ok: false, reason, request: copyRequest(record) },
    };
  }

  private async safeReadScreen(sessionId: string): Promise<string[] | null> {
    try {
      return await this.deps.readScreenTail(sessionId);
    } catch (err) {
      // An unreadable screen is not evidence of a prompt — refuse.
      this.deps.log?.('warn', `[approvals] screen read failed for ${sessionId}: ${String(err)}`);
      return null;
    }
  }

  /** True when the write landed. Callers decide what a false means. */
  private async persist(): Promise<boolean> {
    const state: ApprovalPersistedState = { version: 1, requests: this.requests };
    const ok = await saveApprovalState(this.deps.wmuxDir, state);
    if (!ok) {
      this.deps.log?.('warn', '[approvals] could not persist approvals.json');
    }
    return ok;
  }

  private emit(event: ApprovalEvent): void {
    if (event.request.state !== 'pending') this.phoneTexts.delete(event.request.id);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        // A broken subscriber (a dead SSE response) must never take down the
        // mutation that produced the event.
        this.deps.log?.('warn', `[approvals] listener threw: ${String(err)}`);
      }
    }
  }
}

export { RESOLVED_BY_MAX, sanitizeResolvedBy } from './approvalStore';
