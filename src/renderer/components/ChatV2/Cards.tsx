import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Block, ToolPreviewLine } from '../../../shared/chatv2/session';
import { answersFromReply, type FormAnswers } from '../../../shared/chatv2/questions';
import { isOtherOption, type UserQuestionPrompt, type UserQuestionReply } from '../../../shared/chatv2/userQuestion';
import { CHATV2_ANSWER_ARM_MS } from '../../../shared/chatv2/limits';
import { MAX_LINE_CHARS, MAX_PREVIEW_LINES } from '../../../shared/chatv2/preview';
import { CHATV2_BARE_MODE_NOTICE } from '../../../shared/chatv2/bareMode';
import { useT } from '../../hooks/useT';
import { S } from './strings';
import { toolFamily } from './rows';
import { relativeToCwd } from './format';
import { endMatters, isDestructive, isShell, Marked, requestNotes, RequestText, requestTitle, runsByItself, textEndsAt, useLinesOf, useSeenEnd, useWholeRequest, windowsLineEnds, type ReadBody } from './approvalRequest';
import { IconCheck, IconWarning, IconX } from '../icons';

// When this renderer first saw each request, by request id. The arm counts
// from here, not from the daemon's stamp, so a clock skew between the two can
// never arm a card early. Bounded: the oldest entries go first.
const firstSeen = new Map<string, number>();
const FIRST_SEEN_MAX = 256;

export function seenAt(requestId: string, now = Date.now()): number {
  let at = firstSeen.get(requestId);
  if (at === undefined) {
    at = now;
    firstSeen.set(requestId, at);
    if (firstSeen.size > FIRST_SEEN_MAX) firstSeen.delete(firstSeen.keys().next().value as string);
  }
  return at;
}

/**
 * False until `CHATV2_ANSWER_ARM_MS` after this renderer first showed the
 * request, so a card that pops up under the pointer is not answered by
 * accident (and never before the registry's own arm).
 */
export function useArmed(requestId: string): boolean {
  const armedAt = seenAt(requestId) + CHATV2_ANSWER_ARM_MS;
  const [armed, setArmed] = useState(() => Date.now() >= armedAt);
  useEffect(() => {
    const wait = armedAt - Date.now();
    if (wait <= 0) { setArmed(true); return; }
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), wait);
    return () => clearTimeout(timer);
  }, [armedAt]);
  return armed;
}

/** One text of one request: what a card, its press delay and what was read of it belong to. Without a digest (an older daemon), what the card is written from tells. */
export function approvalKey({ approval, tool }: Block): string {
  return JSON.stringify([approval!.requestId, approval!.request?.digest ?? [tool?.title, tool?.preview?.command, tool?.preview?.path, tool?.detail]]);
}

type Answer = (requestId: string, decision: 'allow' | 'deny', answers?: FormAnswers, digest?: string) => Promise<boolean>;

/** An edit's lines, as its row and its approval's Details show them. */
export function DiffLines({ lines }: { lines: readonly ToolPreviewLine[] }) {
  return (
    <pre>
      {lines.map((line, index) => (
        <span key={index} className="wmux-chatv2-line" data-kind={line.kind}>
          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} {line.text}
        </span>
      ))}
    </pre>
  );
}

/** A request the daemon wrote out whole: the tool's name and its input as JSON, not cut ("..."). */
const WHOLE_REQUEST = /^[\w.-]+: \{[\s\S]*\}$/;
/** The agents' own file tools; an edit by any other tool is shown as its request. */
const EDIT_REQUEST = /^(?:Edit|MultiEdit|Write|NotebookEdit): /;
/** An edit of every match in the file, not of one place. In a quoted string the quotes are escaped, so text cannot match. */
const REPLACES_ALL = /"replace_all":true/;

/**
 * What an approval from a daemon that does not send its request asks, in
 * words, and the exact command, path or request it is about. Only the agent's own shell and file tools are shown as a command
 * or a path: any other call shows its request, since a path or kind found in it
 * is a guess. `partial`: the view may not hold the whole request (it was cut,
 * or it is the tool's own description, which the agent writes, as a
 * connector's can be), and the card says so.
 */
export function approvalAsk(block: Block, cwd: string): { title: string; subject: string; destructive: boolean; partial: boolean } {
  const tool = block.tool;
  const family = toolFamily(block);
  const name = (tool?.title ?? block.text ?? '').trim();
  const request = tool?.detail?.trim() ?? '';
  const asked = /^([\w.-]+): /.exec(request)?.[1];
  const connector = [name, asked].find((candidate) => candidate?.startsWith('mcp__'));
  // A command is shown exactly as it will run; only a file path is shortened to the chat's directory.
  const command = tool?.preview?.command?.trim();
  if (family === 'command' && !connector) {
    const subject = command || name;
    return { title: S.approveCommand, subject, destructive: isDestructive('Bash', subject), partial: !command };
  }
  if (family === 'edit' && !connector && (!request || EDIT_REQUEST.test(request))) {
    const shown = relativeToCwd(name, cwd);
    const path = tool?.preview?.path?.trim();
    const file = path ? relativeToCwd(path, cwd) : '';
    // A title that says more than the path (a deletion, a move, several files) is shown with it.
    const saysMore = /^(?:Delete|Move)\b/.test(shown) || (/\s/.test(shown) && !!file && !shown.includes(file.split(/[\\/]/).pop() ?? file));
    const subject = !file ? shown : !saysMore ? file : shown.includes(file) ? shown : `${shown}\n${file}`;
    // Of several files the preview names the first only.
    return { title: S.approveEdit, subject, destructive: false, partial: !file || /^Edit \d+ files$/.test(name) };
  }
  const whole = !connector && !block.agentRun && WHOLE_REQUEST.test(request);
  const subject = connector && command ? `${connector.split(/\s/)[0]}: ${command}` : !request ? name : whole || request.includes(name) ? request : `${name}\n${request}`;
  return {
    title: S.approveTool((connector ?? asked ?? name).split(/\s/)[0] || S.approveToolFallback),
    subject,
    destructive: !!command && isDestructive('Bash', command),
    partial: !whole,
  };
}

/** The answer a decided approval leaves in the transcript, under its tool row: muted, like every receipt. */
export function ApprovalCard({ block }: { block: Block; onAnswer?: Answer }) {
  const decided = block.approval?.decided;
  if (!decided) return null;
  const label = decided === 'allow' ? S.allowed : decided === 'deny' ? S.denied : S.cancelled;
  return (
    <div className="wmux-chatv2-decided" data-decision={decided}>
      {decided !== 'cancelled' && <span aria-hidden>{decided === 'allow' ? <IconCheck size={12} /> : <IconX size={12} />}</span>}
      {label}
    </div>
  );
}

/** Where a keystroke is text being typed: a text field or an editable region. */
function inTextField(element: Element | null): boolean {
  return element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement || (element instanceof HTMLElement && element.isContentEditable);
}

/** The platform's command key, as the hint names it. */
const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '\u2318' : 'Ctrl+';

/** In a field that holds typed text, or in the composer with a file staged. */
function inTextWithDraft(target: Element | null): boolean {
  return inTextField(target) && (((target as HTMLInputElement).value ?? target?.textContent ?? '').trim() !== ''
    || !!target?.closest('.wmux-chatv2-composer')?.querySelector('[data-attachment]'));
}

/** With room for fewer lines than this, a text that goes on has to be seen to its end. */
const ROOM_MIN = 6;

/**
 * The approval that waits, pinned at the composer so it is on screen wherever
 * the reader scrolled: a question, the whole request, one line of warning when
 * there is one, two buttons, and Details for the rest (where it runs, the
 * keys). `waiting` is how many approvals wait in all; this one is the oldest.
 * A destructive request, or one that runs outside the agent's sandbox, keeps
 * its red wording and defaults to Deny.
 *
 * A short request, or an ordinary one with lines still below, is allowed at
 * once. Where the end counts (a request the block holds only a part of, a red
 * one, one made so that its end matters: `endMatters`, one of an older daemon, or
 * any in a pane too low for more than a few lines), the same button
 * first reads on: it fetches the rest and goes to the end, and turns into Allow
 * when the end was on the screen, with the press delay again. However it is
 * pressed, `answer` holds the rule, and the answer names the text by its
 * digest. Deny and Esc always work. The caller keys the card on `approvalKey`: a request raised
 * again with another text, or another request with the same text, starts over,
 * press delay included.
 *
 * Focus moves to the default answer only in the active pane, and only when
 * focus is already in this chat and not in a text field: never out of the
 * composer (empty or not, so the next Space or Enter cannot answer the card)
 * and never from nowhere (a background pane's card would take it). From the
 * card, the composer or the transcript, Esc denies and Cmd/Ctrl+Enter allows,
 * so the card can be answered from the composer; neither key answers while a
 * draft is typed there (Cmd/Ctrl+Enter is its send). Cmd/Ctrl+Enter reads on
 * first, as the button does. A destructive call has no allow key: it takes a
 * click, or Enter on the Allow button. An answer
 * given from inside the card hands focus to the composer, so it never drops
 * out of the chat and the next card can be answered from the keyboard too.
 */
export function PinnedApproval({ block, cwd, active, waiting = 1, onAnswer, onReadBody }: { block: Block; cwd: string; active: boolean; waiting?: number; onAnswer: Answer; onReadBody?: ReadBody }) {
  const approval = block.approval!;
  const { request } = approval;
  const armed = useArmed(approvalKey(block));
  const [sending, setSending] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [details, setDetails] = useState(false);
  const allowRef = useRef<HTMLButtonElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const read = useWholeRequest(block.id, request, onReadBody);
  const [endRef, textSeen] = useSeenEnd(textEndsAt);
  // The notes and warnings under the text too: in a short pane they scroll away with the card's body.
  const [notesEndRef, notesSeen] = useSeenEnd();
  const asked = useMemo(() => {
    if (!request) return approvalAsk(block, cwd);
    return { title: requestTitle(request.tool), subject: read.text, destructive: isDestructive(request.tool, read.text, request.links), partial: false };
  }, [block, cwd, request, read.text]);
  const destroys = asked.destructive;
  const selfRunning = useMemo(() => !!request && runsByItself(request.tool, read.text, request.links), [request, read.text]);
  const windowsEnds = useMemo(() => !!request && windowsLineEnds(request.tool, read.text), [request, read.text]);
  const ask = { ...asked, destructive: destroys || !!request?.unsandboxed };
  // Which texts have to be seen to their end: a part of one is no answer, a red one has no second chance, and some are made so that the end counts.
  // An older daemon does not say what it left out, so there the end always counts; and where only a few lines fit, they tell too little.
  const shape = useMemo(() => !request || (!read.cut && endMatters(request, read.text)), [request, read.cut, read.text]);
  const textRef = useRef<HTMLDivElement>(null);
  const { below, wasBelow, room } = useLinesOf(textRef, read.text);
  const mustSee = read.cut || ask.destructive || shape || room < ROOM_MIN;
  const ready = read.whole && (!mustSee || !!textSeen) && !!notesSeen;
  const unread = !read.whole || (mustSee && textSeen === false) || notesSeen === false;
  // Once the button offered to read on, its turn to Allow waits like the card did when it came.
  const [offered, setOffered] = useState(false);
  useEffect(() => { if (unread) setOffered(true); }, [unread]);
  const [turned, setTurned] = useState(false);
  useEffect(() => {
    // A pane made lower can ask for the end again, and then the delay comes again too.
    if (!ready || !offered) { setTurned(false); return; }
    const timer = setTimeout(() => setTurned(true), CHATV2_ANSWER_ARM_MS);
    return () => clearTimeout(timer);
  }, [ready, offered]);
  const waitsForChange = !!request?.incomplete?.includes('loading');
  const allowed = ready && (!offered || turned) && !waitsForChange;
  const readsOn = !ready && (unread || offered);
  const cardRef = useRef<HTMLDivElement>(null);
  // One press goes on until nothing is left: the rest of the text, its end, the notes under it.
  const going = useRef(false);
  const goOn = () => {
    if (!read.whole) { if (read.state !== 'loading') read.load(); return; }
    const text = textRef.current;
    if (mustSee && !textSeen && text) {
      text.scrollTop = text.scrollHeight;
      text.querySelector('[data-chatv2-end]')?.scrollIntoView?.({ block: 'nearest' });
    } else if (!notesSeen) cardRef.current?.querySelector('[data-chatv2-notes-end]')?.scrollIntoView?.({ block: 'nearest' });
  };
  const readOn = () => { going.current = true; goOn(); };
  useEffect(() => {
    if (!going.current || read.state === 'loading') return;
    if (ready || read.state === 'failed') { going.current = false; return; }
    goOn();
  }, [read.state, read.whole, textSeen, notesSeen]);
  const disabled = !armed || sending;
  // The rest of a text turned the request red: once the button allows, the focus is on the default answer again. Not before, or a quick second Enter would deny.
  const cameRed = useRef(ask.destructive);
  useLayoutEffect(() => { if (allowed && ask.destructive && !cameRed.current && document.activeElement === allowRef.current) denyRef.current?.focus(); }, [allowed]);
  // A press allows only when the button said Allow as it began: one held over the change is for what was there before.
  const allowsNow = useRef(false);
  allowsNow.current = allowed && !disabled;
  const pressBegan = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    let over: ReturnType<typeof setTimeout> | undefined;
    const began = (event: Event) => {
      if (event instanceof KeyboardEvent && (event.repeat || (event.key !== 'Enter' && event.key !== ' '))) return;
      clearTimeout(over);
      pressBegan.current = allowsNow.current;
    };
    // The click comes after the release, for a touch in a later task. One without a press, from a screen reader, is a press of its own.
    const ended = () => { clearTimeout(over); over = setTimeout(() => { pressBegan.current = undefined; }, 500); };
    const starts = ['pointerdown', 'keydown'], ends = ['pointerup', 'pointercancel', 'keyup'];
    for (const type of starts) window.addEventListener(type, began, true);
    for (const type of ends) window.addEventListener(type, ended, true);
    return () => { clearTimeout(over); for (const type of starts) window.removeEventListener(type, began, true); for (const type of ends) window.removeEventListener(type, ended, true); };
  }, []);
  const answer = async (decision: 'allow' | 'deny') => {
    if (decision === 'allow' && !allowed) return;
    // Taken before the answer goes: the decided session can remove this card before the answer resolves.
    const chat = cardRef.current?.closest('.wmux-chatv2');
    const fromCard = !!cardRef.current?.contains(document.activeElement);
    setSending(true);
    try {
      if (!(await (request ? onAnswer(approval.requestId, decision, undefined, request.digest) : onAnswer(approval.requestId, decision)))) return;
      // The focused button is gone (or dropped focus to the body while disabled for the
      // send): focus stays in this chat, on its composer. Focus the reader moved elsewhere stays.
      const focused = document.activeElement;
      const dropped = !focused || focused === document.body || !focused.isConnected || !!cardRef.current?.contains(focused);
      if (chat?.isConnected && dropped && (fromCard || active)) chat.querySelector<HTMLTextAreaElement>('.wmux-chatv2-textarea:not(:disabled)')?.focus();
      setAnswered(true);
    } finally { setSending(false); }
  };
  useEffect(() => {
    if (!armed || !active) return;
    const focused = document.activeElement;
    const chat = cardRef.current?.closest('.wmux-chatv2');
    if (!chat || !focused || !chat.contains(focused) || inTextField(focused)) return;
    // Already on the card (its Details open before the buttons arm): the next Enter is still Details'.
    if (cardRef.current?.contains(focused)) return;
    if (!ask.destructive && !allowed && !readsOn) return;
    (ask.destructive ? denyRef : allowRef).current?.focus();
  }, [armed, active, approval.requestId]);
  // The keys work from anywhere in this chat, the composer included: taken before the composer sees them.
  const keys = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keys.current = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // A key held down answers nothing: it was pressed for what was there before this card, or its button, took the focus.
    if (event.repeat && ((event.key === 'Enter' || event.key === ' ') ? target?.closest('.wmux-chatv2-card-actions') || event.metaKey || event.ctrlKey : event.key === 'Escape')
      && target?.closest('[data-chatv2-approval], .wmux-chatv2-composer, .wmux-chatv2-viewport') && !inTextWithDraft(target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // 229: a key the IME holds (Safari and some IMEs leave isComposing unset).
    if (disabled || answered || event.isComposing || event.keyCode === 229) return;
    // From the card, the composer or the transcript only: Esc in the find box closes find.
    if (!target?.closest('[data-chatv2-approval], .wmux-chatv2-composer, .wmux-chatv2-viewport')) return;
    // An open composer popover (the settings, or /), or focus in one, owns its keys: Esc closes it.
    if (target.closest('[role="menu"], [role="listbox"], [data-chatv2-settings]')
      || cardRef.current?.closest('.wmux-chatv2')?.querySelector('.wmux-chatv2-composer [aria-expanded="true"]')) return;
    // A draft (typed text, or a file staged in the composer) keeps both keys: Esc and Cmd/Ctrl+Enter are the composer's own there.
    if (inTextWithDraft(target)) return;
    const allow = (readsOn || !ask.destructive) && event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    const deny = event.key === 'Escape';
    if (!allow && !deny) return;
    event.preventDefault();
    event.stopPropagation();
    if (allow && readsOn) readOn(); else void answer(allow ? 'allow' : 'deny');
  };
  useEffect(() => {
    const chat = cardRef.current?.closest('.wmux-chatv2');
    if (!chat) return;
    const listener = (event: Event) => keys.current(event as KeyboardEvent);
    chat.addEventListener('keydown', listener, true);
    return () => chat.removeEventListener('keydown', listener, true);
  }, []);
  if (answered || approval.decided) return null;
  const preview = block.tool?.preview;
  // The change as far as the preview carries it; what it leaves out is said, never passed off as the whole edit.
  const lines = preview?.lines ?? [];
  const changed = lines.filter((line) => line.kind !== 'context').length;
  const more = (preview?.additions ?? 0) + (preview?.deletions ?? 0) - changed;
  // A new file's preview carries no counts, only its first lines; a long line is cut with an ellipsis.
  const cut = (!!preview?.contentOnly && lines.length >= MAX_PREVIEW_LINES) || lines.some((line) => line.text.length >= MAX_LINE_CHARS && line.text.endsWith('\u2026'));
  // One replacement stands for every match in the file, and some edits come with no lines at all.
  const detail = block.tool?.detail?.trim() ?? '';
  const elsewhere = toolFamily(block) === 'edit' && !ask.partial && (!lines.length || REPLACES_ALL.test(detail));
  // The request itself was cut, so whether it replaces every match is not known here.
  const unsure = EDIT_REQUEST.test(detail) && !WHOLE_REQUEST.test(detail);
  return (
    <div ref={cardRef} className="wmux-chatv2-card" data-pinned role="group" aria-label={ask.title} data-chatv2-approval={approval.requestId} data-destructive={ask.destructive || undefined} data-chatv2-offered={offered || undefined}>
      <div className="wmux-chatv2-card-body">
        <div className="wmux-chatv2-card-head">
          <span data-needs-you>{S.needsYou}</span>
          <span>
            {waiting > 1 && <span data-chatv2-waiting>{S.approvalOf(1, waiting)}</span>}
            <button type="button" className="wmux-chatv2-quiet" data-chatv2-details aria-expanded={details} onClick={() => setDetails(!details)}>{details ? S.detailsHide : S.details}</button>
          </span>
        </div>
        <p className="wmux-chatv2-card-title">{ask.title}</p>
        <div ref={textRef} className="wmux-chatv2-card-subject" data-mono dir="ltr" {...(wasBelow || read.cut ? { role: 'region', 'aria-label': S.requestText, tabIndex: 0 } : {})}>
          {request ? <RequestText tool={request.tool} text={read.text} commandChars={request.commandChars} links={request.links} plainLineEnds={windowsEnds} /> : <Marked text={ask.subject} />}
          {read.whole && <div ref={endRef} className="wmux-chatv2-card-end" data-chatv2-end />}
        </div>
        {/* Keeps its place once it was there, so nothing moves under the pointer at the end. */}
        {wasBelow && !mustSee && (
          <button type="button" className="wmux-chatv2-quiet wmux-chatv2-card-below" data-chatv2-below={below} style={below ? undefined : { visibility: 'hidden' }}
            onClick={() => { const el = textRef.current; if (!el) return; el.scrollTop += el.clientHeight - 24; el.focus({ preventScroll: true }); }}>{S.linesBelow(below)}</button>
        )}
        {windowsEnds && <p className="wmux-chatv2-card-note" data-chatv2-line-ends>{S.windowsLineEnds}</p>}
        {(request ? requestNotes(request) : ask.partial ? [S.partOfRequest] : []).map((note) => <p key={note} className="wmux-chatv2-card-note" data-chatv2-partial>{note}</p>)}
        {request?.unsandboxed && <p className="wmux-chatv2-card-warning" data-chatv2-unsandboxed><IconWarning size={16} />{S.approveUnsandboxed}</p>}
        {destroys && <p className="wmux-chatv2-card-warning"><IconWarning size={16} />{selfRunning ? S.approveSelfRunning : request && !isShell(request.tool) ? S.approveDestructiveText : S.approveDestructive}</p>}
        {/* Only with the whole text: what it says below can still come. */}
        {read.whole && <div ref={notesEndRef} className="wmux-chatv2-card-end" data-chatv2-notes-end />}
        {details && (
          <div className="wmux-chatv2-card-details" data-chatv2-approval-details>
            {/* With the whole request above, the preview has nothing to add. */}
            {!request && lines.length > 0 && <div className="wmux-chatv2-pre" data-diff><DiffLines lines={lines} /></div>}
            {!request && more > 0 && <p>{S.moreLines(more)}</p>}
            {/* The count is of the one place shown, so what may lie beyond it is said as well. */}
            {!request && ((cut && more <= 0) || elsewhere) ? <p>{S.partOfChange}</p> : !request && unsure && <p>{S.partOfRequest}</p>}
            {cwd && <p>{S.runsIn(cwd)}</p>}
            <p className="wmux-chatv2-card-hint">{ask.destructive ? S.approveDenyKeyHint : S.approveKeysHint(MOD_KEY)}</p>
          </div>
        )}
      </div>
      {read.state === 'failed' && <p className="wmux-chatv2-card-note wmux-chatv2-card-failed" role="alert">{S.requestFailed}</p>}
      {/* The refusal on the left, the go-ahead on the right, as on the Bots page: destructive commands too. */}
      <div className="wmux-chatv2-card-actions">
        <button ref={denyRef} type="button" className="wmux-chatv2-btn" data-variant={ask.destructive ? 'primary' : undefined} disabled={disabled}
          title={S.approveDenyKeyHint} aria-keyshortcuts="Escape" onClick={() => void answer('deny')}>{S.deny}</button>
        {/* One button, two steps: it reads on while something is left to see, then it allows. */}
        <button ref={allowRef} type="button" className="wmux-chatv2-btn" data-chatv2-step={readsOn ? 'read' : 'allow'}
          data-variant={!ask.destructive ? 'primary' : readsOn ? undefined : 'destructive'}
          disabled={disabled || (!readsOn && (!ready || waitsForChange))} aria-disabled={(!readsOn && !allowed) || read.state === 'loading' || undefined}
          title={ask.destructive ? undefined : S.approveKeysHint(MOD_KEY)} aria-keyshortcuts={ask.destructive ? undefined : 'Meta+Enter Control+Enter'}
          onClick={() => { if (readsOn) readOn(); else if (pressBegan.current !== false) void answer('allow'); }}>
          <span aria-live="polite">{waitsForChange || read.state === 'loading' ? S.loadingFull : !readsOn ? S.allow : read.state === 'failed' ? S.tryAgain : S.readOn}</span>
        </button>
      </div>
    </div>
  );
}

export function QuestionCard({ prompt, blockId, findActive, onAnswer, enter }: { prompt: UserQuestionPrompt; blockId?: string; findActive?: boolean; onAnswer: Answer; enter?: boolean }) {
  const armed = useArmed(prompt.requestId);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [answered, setAnswered] = useState(false);
  const reply: UserQuestionReply = { kind: 'answered', answers: picked, custom };
  const answers = answersFromReply(prompt.questions, reply) ?? [];
  const complete = prompt.questions.every((_, index) => answers[index] && (answers[index].keys.length > 0 || !!answers[index].other));
  const toggle = (questionId: string, optionId: string, multi: boolean) => {
    // Single choice: an option and a free-text answer exclude each other.
    if (!multi) setCustom((prev) => ({ ...prev, [questionId]: '' }));
    setPicked((prev) => {
      const current = prev[questionId] ?? [];
      const next = multi ? (current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId]) : [optionId];
      return { ...prev, [questionId]: next };
    });
  };
  const send = async (decision: 'allow' | 'deny') => {
    setSending(true);
    try { if (await onAnswer(prompt.requestId, decision, decision === 'allow' ? answers : undefined)) setAnswered(true); } finally { setSending(false); }
  };
  const disabled = !armed || sending || answered;
  return (
    <div className="wmux-chatv2-card" role="group" aria-label={prompt.title ?? prompt.questions[0]?.prompt} data-chatv2-question={prompt.requestId} data-block-id={blockId} data-find-active={findActive || undefined} data-enter={enter || undefined}>
      <div className="wmux-chatv2-card-head"><span data-needs-you>{S.needsYou}</span></div>
      {prompt.questions.map((question) => (
        <fieldset key={question.id} className="wmux-chatv2-question">
          {/* The short name tells several questions apart; one question says enough itself. */}
          <legend className="wmux-chatv2-card-title">{question.header && prompt.questions.length > 1 ? <span className="wmux-chatv2-card-label">{question.header}</span> : null}{question.prompt}</legend>
          {question.options.filter((option) => !isOtherOption(option)).map((option) => {
            const checked = (picked[question.id] ?? []).includes(option.id);
            return (
              <label key={option.id} className="wmux-chatv2-option">
                <input
                  type={question.multiSelect ? 'checkbox' : 'radio'}
                  name={`${prompt.requestId}:${question.id}`}
                  checked={checked}
                  onChange={() => toggle(question.id, option.id, question.multiSelect)}
                />
                <span>{option.label}{option.description ? <small>{option.description}</small> : null}</span>
              </label>
            );
          })}
          {question.allowCustom && (
            <input
              className="wmux-chatv2-input-line"
              aria-label={S.answerOther}
              placeholder={S.answerOther}
              value={custom[question.id] ?? ''}
              onChange={(event) => {
                const value = event.target.value;
                setCustom((prev) => ({ ...prev, [question.id]: value }));
                if (!question.multiSelect && value) setPicked((prev) => ({ ...prev, [question.id]: [] }));
              }}
            />
          )}
        </fieldset>
      ))}
      <div className="wmux-chatv2-card-actions">
        <button type="button" className="wmux-chatv2-btn" disabled={disabled} onClick={() => void send('deny')}>{S.skip}</button>
        <button type="button" className="wmux-chatv2-btn" data-variant="primary" disabled={disabled || !complete} onClick={() => void send('allow')}>{S.submit}</button>
      </div>
    </div>
  );
}

/**
 * What a turn error says, in words: the API's status and message when the
 * text carries them ("API Error: 529 {…}"), else the text itself. The raw text
 * stays one click away.
 */
export function readableError(raw: string): string {
  const text = raw.trim();
  const api = /^API Error:\s*(\d{3})\b\s*([\s\S]*)$/i.exec(text);
  if (!api) return text;
  const status = Number(api[1]);
  let message = '';
  try {
    const body = JSON.parse(api[2]) as { error?: { message?: unknown }; message?: unknown };
    const m = body.error?.message ?? body.message;
    if (typeof m === 'string') message = m;
  } catch { message = api[2].trim(); }
  if (status === 529) return S.errorOverloaded;
  if (status === 429) return S.errorRateLimited;
  if (status === 401 || status === 403) return S.errorAuth;
  if (status >= 500) return S.errorServer(status);
  return message ? `${message} (${status})` : S.errorStatus(status);
}

/** A turn that ended on an error: what happened in words, the raw text behind Details, and Retry for the last one. */
export function ErrorCard({ text, onRetry, enter }: { text: string; onRetry?: () => Promise<boolean>; enter?: boolean }) {
  const t = useT();
  // A claude -p child that came up bare (the daemon's fixed line), in the reader's language.
  const bare = text.trim() === CHATV2_BARE_MODE_NOTICE;
  const readable = bare ? t('chat.bareMode') : readableError(text);
  // One retry per click: the card goes when the new turn starts; a send that did not go offers it again.
  const [retried, setRetried] = useState(false);
  const retry = () => {
    setRetried(true);
    void onRetry?.().then((sent) => { if (!sent) setRetried(false); }, () => setRetried(false));
  };
  return (
    <div className="wmux-chatv2-error" role="alert" data-chatv2-error data-enter={enter || undefined}>
      <span className="wmux-chatv2-glyph" data-state="failed" aria-hidden><IconX size={12} /></span>
      <div className="wmux-chatv2-error-body">
        <span>{readable}</span>
        {readable !== text.trim() && (
          <details className="wmux-chatv2-error-raw">
            <summary>{S.errorDetails}</summary>
            <pre>{text}</pre>
          </details>
        )}
      </div>
      {/* Sending again starts the same bare child: no Retry for it. */}
      {onRetry && !bare && <button type="button" className="wmux-chatv2-btn" data-chatv2-retry disabled={retried} onClick={retry}>{S.retry}</button>}
    </div>
  );
}
