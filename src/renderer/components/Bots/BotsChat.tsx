// ─── One Bots conversation, as a chat ────────────────────────────────────
//
// A 1:1 conversation is a bot's own room cards and the owner's messages to
// it; a group chat is the owner's, its own thread of its workspace's room
// (botsModel.ts). The header is two lines: the bot's name, and under it what
// it does now (botsLive.ts). Messages are bubbles in runs (owner decision
// 2026-12-31): a bot's on the left in a neutral fill, the owner's on the right
// in the bot's own colour as a tint; the author is named above a run, with a
// small avatar, only where it is not plain (a group, a guest, another bot in a
// 1:1). A run is one author's messages within ten minutes. What wmux itself
// says is one sentence, at most one button, and Details (Notice).
// The date and time divide days and long quiets; consecutive system cards
// of one thread merge into one quiet line (botsTimeline.ts). A card that
// waits on the owner — an open question, plan, proposal, approval, key or
// login request — stays a distinct card with its answers inside its run
// (the room's own RoomCard / CardAnswers). PR and issue links are chips.
// The column is capped at 660px; the composer is one filled pill with "+".
//
// Threads: a non-General thread shows as its first card with "N replies ·
// last 14:02" under it; that line (or the thread's chip) opens the thread in
// a side panel with its own composer, and the main timeline stays put. A
// card that waits on the owner shows in the main timeline whatever its
// thread.
//
// Work the conversation handed off (owner decision 2026-10-16): a thread it
// started — a coordinator's request thread — is one work card at its root's
// position instead of the thread's cards, inside the delegating bot's run
// (BotsWorkCard). A card in it that waits on the owner still shows.
//
// What is happening now is the header's live line; its press shows the turn's
// line with a neutral Stop (the turn only; the profile's Stop ends the bot's
// workers too) above the composer, where one also stands by itself while a
// message of the owner's waits behind it (TurnBar). The workers' terminals,
// what they do, and the tasks that wait or can resume are in the one panel
// beside the chat (BotsWorkerPanel; never switching the active workspace),
// opened by the header's Terminal.
//
// The owner never reads an internal id: a thread chip names a task by its
// title (a request, plan or report by its kind word), a routine card shows
// its schedule, a refusal its plain sentences (roomFormat.ts). A bot's
// greeting is its 1:1's; a group chat shows no greeting and no "joined"
// line — its bots introduce themselves when the owner first writes there.
// An empty 1:1 opens with the bot's job and a few first messages to
// pick from.
//
// While the bots are off the conversation is read-only: no answers and no
// composer, only the reason under it.
//
// Sending: a 1:1 message is a post in the bot's 1:1 thread (`dm:<botId>`) of
// its workspace's room that mentions that one bot (main wakes it alone, in
// that thread). A group chat's message is a post in its thread that goes to
// every bot of the group — main wakes each — or, in a group with a
// coordinator, to that coordinator alone, unless bots are picked: the
// recipients control above the box ("To: everyone ▾" or "To: <lead> ▾", a
// checkbox per bot),
// or an `@Name` of a group bot anywhere in the text (resolved here at send;
// main reads only the field). The picks reset after each send. Typing `@`
// in a group suggests its bots.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent } from 'react';
import { TidyReviewFromChat } from './BotMemoryTidy';
import { BotMemoryDigest } from './BotMemoryDigest';
import { skillToReadBot } from '../../../shared/botsWork';
import { SkillWindow, skillWindowPort } from './SkillWindow';
import { dmThreadBot, dmThreadId, groupThreadGroup, isOwnerOnlyCard, isRerunCard, type RoomCard as RoomCardData, type ThreadId, type ThreadSummary } from '../../../shared/room';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import Popover from '../ui/Popover';
import { IconFanOut, IconPlus, IconX, IconSplitRight } from '../icons';
import { IconBack, IconSliders, RoundButton } from './BotsParts';
import { liveLine } from './botsLive';
import { ChatAttachmentChips } from '../Chat/ChatAttachmentViews';
import { spliceAtCaret, type ChatAttachment } from '../Chat/chatAttachments';
import { DictationButton, dictationAvailable } from '../Dictation/DictationButton';
import { getBotWorkFolderPort, putDrop, putSaid } from './BotWorkFolder';
import { CardPhotos, ROOM_PHOTO_LIMIT, isRoomPhotoPath, photoOnlyCard, registerBotsDropTarget } from './BotsPhotos';
import BotsFilePanel, { CardFiles, type OpenRoomFile } from './BotsFiles';
import BotsActivityPanel from './BotsActivity';
import BotsFilesPanel, { SideTabs, type SideView } from './BotsFilesList';
import { CardSources } from './CardSources';
import { renderBrainMarkdown, type MarkdownOptions } from '../shared/BrainMarkdown';
import { getLocale } from '../../i18n';
import { normalizeRepoKey } from '../../../shared/repoKey';
import { isTimelineLoaded, roomsApi, type RoomsApi } from '../../hooks/useRoomSync';
import { withoutMessageLinks } from '../../../shared/messageLink';
import { useStore } from '../../stores';
import { showWorkspaces } from '../../utils/showWorkspaces';
import { getFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../Room/factoryPorts';
import { RoomCard, useIdLabels } from '../Room/RoomCard';
import { CardAnswers, useWorkspaceNames } from '../Room/CardAnswers';
import { RoutineRunAgain } from '../Room/RoutineRunAgain';
import { RunInNewConversation } from '../Room/RunInNewConversation';
import { APP_ROUTINE_FAILED, isNotStartedCard } from '../../../shared/botRoutine';
import { isAppText, isSignInOver } from '../../../shared/connectApp';
import { ApprovePendingChip } from '../Room/ApprovalAnswers';
import { AppRequestAnswers, openConnectors, stopAppLook } from '../Room/AppRequest';
import { pendingForChip, useApprovals } from '../Room/approvalsStore';
import { botPresence } from '../Room/BotChips';
import { deliveryLine, deliveryTaken, photoPostParams, roomLead, roomPostParams, sentFrom, useMentionPicks, type SentTo } from '../Room/RoomComposer';
import { actorLabel, cardApplyTaskId, cardResumeTaskId, cardTone, isRefThread, kindLabel, noticeLine, onceText, ownerCardText, planTextWithNames, requestTitles, threadLabel, threadRef, type IdLabels, type RoomActorView } from '../Room/roomFormat';
import { botTemplate, delegatesFromConversation, isOwnHermesEngine, type BotPresence, type BotProfile as BotProfileData } from '../../../shared/bot';
import { templateJob } from '../Settings/FactoryTab';
import BotAvatar, { botHue, botHueIndex, botIdentityColor, noteRemovedBotHues } from '../Room/BotAvatar';
import { RoomAvatar } from './BotsAvatar';
import { type BotConversation, awaitsApproval, conversationCards, groupViewCards, livePlanIds, taskBubbles, conversationTurns, type BotTreeRow, type BotWorker, type Conversation, type RoomEntry } from './botsModel';
import BotsWorkerTree, { TaskConnectorCalls, TaskVerification, connectorCallsLabel, treeRowLabel } from './BotsWorkerTree';
import { loadWholeThread } from './useBots';
import type { LinkedMessageResult } from '../../../main/ipc/handlers/room.handler';
import { loadRoomActors } from '../../hooks/useRoomSync';
import { useShallow } from 'zustand/react/shallow';
import type { BotTaskView, FactoryTaskApplyResult } from '../../../shared/botTask';
import { restConfirmText, stopBotSummary, useWorkerStopUnfinished, type BotsStopPort } from './botsStop';
import { InlineConfirm } from './InlineConfirm';
import BotsWorkerPanel from './BotsWorkerPanel';
import BotsWorkPanel, { useHeldItems } from './BotsWorkPanel';
import { BotsItemList } from './BotsItemCard';
import { chatWorkItems, countNewItems, groupWorkItems, oldestShown, withWorkItems, type ChatTimelineItem, type ItemPr, type ItemsTimelineItem } from './botsItems';
import type { PaneWait } from './botWorkModel';
import { useBotWorkItems } from './useBotWorkItems';
import { needsYouSummary, type NeedsYouHome } from './botsNeedsYou';
import { useMessageFold } from './messageFold';
import { displayWorkspaceName } from '../../utils/fanoutProvenance';
import { BOTS_SESSION_START, selectWorkerPanelHost, timelineKey } from '../../stores/slices/roomSlice';
import { HandCard } from '../Pane/HandChip';
import { handGrantsOfBot, useHandState } from './botHands';
import { onToggleBotsTerminal } from './botsTerminalKey';
import { arrivals, buildTimeline, clockTime, elapsed, fullTime, hasKindWord, isLongMessage, liveNewAfter, mainEvent, nothingLine, separatorLabel, splitThreads, threadCards, type ThreadView, type TimelineItem } from './botsTimeline';
import { conversationStartedThreads, workView } from './botsWork';
import BotsWorkCard from './BotsWorkCard';
import BotsReportCard from './BotsReportCard';
import { placeReports } from './botsReport';
import { useBotRoutines } from '../Schedules/BotRoutines';
import BotsWorkflowCard from './BotsWorkflowCard';
import type { WorkflowView } from '../../../shared/botWorkflow';
import { BotParkedLine } from './BotToday';
import { countNewWorkflows, withWorkflows, type WorkflowTimelineItem } from './botsWorkflow';
import { useTranscriptWindow } from '../shared/useTranscriptWindow';
import { useConversationWorkflows } from './useBotWorkflows';
import type { LookSuggestion } from '../../../shared/botLookAround';
import { BotSuggestionChips, BotSuggestionsPanel, draftStillSuggested, useLookAround } from './BotLookAround';
import { dropDraft, keepDraft, keptDraft, keptFailedPost, keptPhotos, movingPhotos, openDraftBox, photosArrived, photosSetOut, returnMessage, takeDraftFocus, takeReturned, type FailedPost } from './botsDrafts';
import '../Chat/chatMono.css';

const EMPTY_TREE: readonly BotTreeRow[] = [];
const NO_WORKERS: readonly BotWorker[] = [];
const NO_TURNS: ReturnType<typeof conversationTurns> = [];

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The one reason beside a refusal's or a missed routine's sentence is at most
 *  this long, on one line; a longer one is behind Details. */
const NOTICE_REASON_CHARS = 140;

/** The cards a conversation shows, narrowed to one thread when asked: its
 *  own cards and those that link it (an approval card posted where the bot
 *  talks with the owner links its PR's thread). Pure. */
export function chatCards(
  conversation: Conversation,
  roomCards: readonly RoomCardData[],
  thread: ThreadId | null,
  threads: Readonly<Record<string, readonly ThreadSummary[] | undefined>> = {},
): RoomCardData[] {
  // A 1:1 is handed every room's cards (botConversationCards); a group chat
  // its room's, of which it shows its own thread and what that started.
  const own = conversation.kind === 'bot' ? conversationCards(roomCards, conversation.row.bot.id, { lone: conversation.lone, threads }) : groupViewCards(roomCards, conversation.group, threads);
  return thread ? own.filter((c) => c.threadId === thread || c.refs?.threadId === thread) : own;
}

/** General, a 1:1 or a group chat: a conversation, never a thread to open. */
function isConversationThread(threadId: ThreadId): boolean {
  return threadId === 'general' || !!dmThreadBot(threadId) || !!groupThreadGroup(threadId);
}

/** The thread a card links besides its own (its subject's), or null. */
function linkedThread(card: RoomCardData): ThreadId | null {
  const linked = card.refs?.threadId;
  return linked && linked !== card.threadId && !isConversationThread(linked) ? linked : null;
}

/** Why a 1:1 message cannot be sent right now, or null: the bot is off. The
 *  message mentions this bot, so it reaches this bot alone. Pure. */
export function oneToOneRefusal(row: FactoryBotRow, t: T): string | null {
  return row.bot.enabled ? null : t('botsPage.botOff', { name: row.bot.name });
}

/** The quiet line by a thread's composer beside a 1:1 while the owner has
 *  paused its bot: a message still goes, and the bot reads it once resumed
 *  (the 1:1 says it above its composer, BotParkedLine). Null otherwise.
 *  Pure. */
export function pausedHint(row: FactoryBotRow, t: T): string | null {
  return row.bot.enabled && row.bot.parked?.reason === 'human' ? t('botsPage.pausedHint', { name: row.bot.name }) : null;
}

/** The composer's placeholder: a Lead's empty 1:1 says what to ask it for
 *  (the first task after adding it), any other "Message <name>". Pure. */
export function composerHint(conversation: Conversation, shown: number, title: string, t: T): string {
  if (conversation.kind === 'bot' && conversation.row.bot.role === 'lead' && shown === 0) {
    // Without a repository an issue is no example: its files are.
    if (conversation.row.bot.repo) return t('botsPage.leadHint', { name: title });
    if (conversation.row.bot.engine.kind === 'claude-sdk') return t('botsPage.leadHintFiles', { name: title });
  }
  return t('botsPage.messageTo', { name: title });
}

/** What the box shows of it: the header names the chat already, so "Message
 *  <name>" is short here and whole for a screen reader. */
function shownHint(hint: string, title: string, t: T): string {
  return hint === t('botsPage.messageTo', { name: title }) ? t('botsPage.messageHint') : hint;
}

function newClientPostId(): string {
  return `bots-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A task's title by its id, from the bots' task lists (null: unknown). */
type TaskTitleOf = (taskId: string) => string | null;
type RequestTitleOf = (threadId: ThreadId) => string | null;

/** A pull request's or an issue's mark (12px line icon). */
function RefIcon({ kind }: { kind: 'pr' | 'issue' }) {
  return kind === 'pr' ? (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true" className="shrink-0">
      <circle cx="3" cy="2.6" r="1.3" /><circle cx="3" cy="9.4" r="1.3" /><circle cx="9" cy="9.4" r="1.3" />
      <path d="M3 3.9v4.2M9 8.1V5.2a1.8 1.8 0 0 0-1.8-1.8H5.4M6.6 2.2 5.4 3.4l1.2 1.2" />
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" aria-hidden="true" className="shrink-0">
      <circle cx="6" cy="6" r="4.6" /><circle cx="6" cy="6" r="1" fill="currentColor" />
    </svg>
  );
}

/** A GitHub pull request or issue URL as its parts, or null. Pure. */
export function githubRef(url: string): { repoKey: string; kind: 'pr' | 'issue'; number: number } | null {
  const m = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)\/(pull|issues)\/(\d+)(?:[/#?].*)?$/i.exec(url.trim());
  const repoKey = m ? normalizeRepoKey(`github.com/${m[1]}/${m[2]}`) : null;
  if (!m || !repoKey) return null;
  return { repoKey, kind: m[3].toLowerCase() === 'pull' ? 'pr' : 'issue', number: Number(m[4]) };
}

/** A PR or issue link in a message, as a compact chip: its mark, `#N` and
 *  its title when a thread of this room knows it. It opens that thread
 *  beside the chat, else the page on GitHub. */
function RefChip({ url, label, title, onOpen }: { url: string; label: string | null; title: string | null; onOpen: (() => void) | null }) {
  const ref = githubRef(url)!;
  const text = title ?? (label && label !== url ? label : null);
  return (
    <button
      type="button"
      data-bots-ref-chip={`${ref.kind}:${ref.repoKey}#${ref.number}`}
      title={url}
      onClick={() => { if (onOpen) onOpen(); else window.open(url, '_blank'); }}
      className={`wmux-bots-ref-chip ${FOCUS_RING}`}
    >
      <RefIcon kind={ref.kind} />
      <span className="shrink-0 font-mono">{`#${ref.number}`}</span>
      {text && <span className="min-w-0 truncate">{text}</span>}
    </button>
  );
}

/** A bot's name above its run, in its identity colour (an unknown author
 *  stays neutral). */
function botNameStyle(botId: string): React.CSSProperties {
  return { color: botId ? botIdentityColor(botId) : 'var(--text-sub)' };
}

/** Who a run is by, above its first message: a small avatar (a guest or wmux
 *  has none) and the name. */
function RunHead({ face, botId, name }: { face: Pick<BotProfileData, 'id' | 'name' | 'role' | 'avatar'> | null; botId: string; name: string }) {
  return (
    <div className="wmux-bots-msg-head" data-bots-msg-head>
      {face && <BotAvatar bot={face} size={20} />}
      <span className="truncate" style={botNameStyle(botId)}>{name}</span>
    </div>
  );
}

/** The `@Name` mentions of these bots in a message, longest name first (so
 *  "@Ada Lovelace" is not read as "@Ada"); null when there are none. Pure. */
export function mentionPattern(names: readonly string[]): RegExp | null {
  const list = [...new Set(names.map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (list.length === 0) return null;
  const escaped = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![\\p{L}\\p{N}_.@])@(${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
}

/** What may not stand right before an `@` that names a bot (an address
 *  such as `me@host` is no mention). */
const BEFORE_MENTION = /[\p{L}\p{N}_.@]/u;
const LATIN_WORD = /[A-Za-z0-9_]/;

/** The bots among `candidates` named by an `@Name` anywhere in the text,
 *  in the order typed, each once (owner, 2026-10-15: a typed `@Name`
 *  addresses that bot wherever it stands). Each `@` is read against every
 *  bot in `known` (the candidates too): a longer name wins over one it
 *  starts with ("@Ada Lovelace" is not "@Ada", wherever Ada Lovelace
 *  lives), a candidate wins a shared name; case does not matter. A Latin
 *  name ends at a non-word character; a name ending in another script may
 *  run straight into the next word (a Korean particle: "@대장이"). An `@`
 *  naming no candidate is plain text. Pure. */
export function textMentions(text: string, candidates: readonly FactoryBotRow[], known: readonly FactoryBotRow[] = candidates): string[] {
  if (!text.includes('@')) return [];
  const lower = text.toLowerCase();
  const allowed = new Set(candidates.map((r) => r.bot.id));
  const named = [...new Map([...candidates, ...known].map((r) => [r.bot.id, r])).values()]
    .map((r) => ({ id: r.bot.id, name: r.bot.name.trim().toLowerCase(), here: allowed.has(r.bot.id) ? 0 : 1 }))
    .filter((r) => r.name)
    .sort((a, b) => b.name.length - a.name.length || a.here - b.here);
  const out: string[] = [];
  for (let at = lower.indexOf('@'); at >= 0; at = lower.indexOf('@', at + 1)) {
    if (at > 0 && BEFORE_MENTION.test(text.charAt(at - 1))) continue;
    for (const r of named) {
      if (!lower.startsWith(r.name, at + 1)) continue;
      const next = lower.charAt(at + 1 + r.name.length);
      if (next && LATIN_WORD.test(r.name.charAt(r.name.length - 1)) && LATIN_WORD.test(next)) continue;
      if (allowed.has(r.id) && !out.includes(r.id)) out.push(r.id);
      break;
    }
  }
  return out;
}

/** The `@` being typed right before the caret — its index and the letters
 *  after it — or null when the caret is not in one. Pure. */
export function mentionQuery(text: string, caret: number): { at: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /@([^\s@]{0,40})$/u.exec(before);
  if (!m) return null;
  const at = before.length - m[0].length;
  if (at > 0 && BEFORE_MENTION.test(before.charAt(at - 1))) return null;
  return { at, query: m[1] };
}

/** The bots a `@query` suggests: those whose name starts with it, in the
 *  room's order. Pure. */
export function mentionSuggestions(candidates: readonly FactoryBotRow[], query: string): FactoryBotRow[] {
  const q = query.toLowerCase();
  return candidates.filter((r) => r.bot.name.trim() && r.bot.name.trim().toLowerCase().startsWith(q));
}

/** The thread chip under a bubble (General has none): a PR or issue
 *  reference (with its mark), else the thread's name in words; its id only
 *  in the tooltip. */
function ThreadChip({ threadId, t, onPick, taskTitle, requestTitle }: { threadId: ThreadId; t: T; onPick: (id: ThreadId) => void; taskTitle?: TaskTitleOf; requestTitle?: RequestTitleOf }) {
  // General and a 1:1 are conversations, never a thread to open.
  if (isConversationThread(threadId)) return null;
  const label = threadLabel(threadId, t, taskTitle, requestTitle);
  const ref = isRefThread(threadId);
  return (
    <button
      type="button"
      data-bots-thread-chip={threadId}
      onClick={() => onPick(threadId)}
      title={ref ? t('botsPage.showThread', { thread: label }) : `${t('botsPage.showThread', { thread: label })} · ${threadRef(threadId, t)}`}
      className={`inline-flex h-[20px] max-w-full items-center gap-1 px-1.5 rounded-[var(--chip-radius)] bg-[var(--selection)] ${ref ? 'font-mono' : ''} text-[11px] text-[var(--text-sub)] hover:bg-[var(--selection-hover)] hover:[--text-muted:var(--text-subtle)] ${FOCUS_RING}`}
    >
      {/^pr:/.test(threadId) && <RefIcon kind="pr" />}
      {/^issue:/.test(threadId) && <RefIcon kind="issue" />}
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}

/** Undo on a bot's `job_changed` card: the job it replaced, written back
 *  as the owner (bot.update). */
function JobChangeUndo({ card, t, jobPort }: { card: RoomCardData; t: T; jobPort: Pick<FactoryBotPort, 'update'> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = card.jobChange;
  const update = jobPort.update;
  if (!change || !update) return null;
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await update(change.botId, { job: change.previous });
      if (!r.ok) setError(r.message || t('room.jobChanged.undoFailed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-job-change-undo className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="secondary" data-testid="bots-job-undo" disabled={busy} onClick={() => void undo()}>{t('room.jobChanged.undo')}</Button>
      {error && <p role="alert" className="basis-full text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}

/** What every row of a timeline reads. */
/** How a card's text renders: a link to a message opens in a bot's words alone,
 *  not in the owner's or an external guest's. */
const markdownOf = (card: RoomCardData, ctx: RowCtx): MarkdownOptions => {
  const { onMessage } = ctx;
  if (card.actor.kind !== 'bot' || !onMessage) return ctx.markdown;
  // A bot finds it in its own workspace's room, wherever it speaks.
  const { workspaceId } = card.actor;
  return { ...ctx.markdown, messageLink: messageLinkTo(ctx.t, (cardId) => onMessage(workspaceId, cardId)) };
};

/** A message that a link leads to, as main reads it, and where it stands. */
export type LinkedMessage = Extract<LinkedMessageResult, { ok: true }>;

const messageLinkTo = (t: T, open: (cardId: string) => void): NonNullable<MarkdownOptions['messageLink']> => (cardId, label) => (
  <button type="button" data-bots-message-link={cardId} title={t('botsPage.chat.openMessage')} className={`wmux-bots-message-link ${FOCUS_RING}`} onClick={() => open(cardId)}>{label}</button>
);

const LINKED_MARK_MS = 2000;
/** The message a link led to: in view, and filled for two seconds. */
function showLinked(el: HTMLElement): void {
  el.scrollIntoView?.({ block: 'center' });
  el.setAttribute('data-bots-linked', '');
  window.setTimeout(() => el.removeAttribute('data-bots-linked'), LINKED_MARK_MS);
}
/** A card's row, or the folded run of events it is in. */
const cardIn = (scope: HTMLElement | null, cardId: string): HTMLElement | null => {
  const rows = [...(scope?.querySelectorAll<HTMLElement>('[data-room-card-id]') ?? [])];
  return rows.find((n) => n.dataset.roomCardId === cardId) ?? rows.find((n) => n.dataset.botsHolds?.split(' ').includes(cardId)) ?? null;
};

interface RowCtx {
  t: T;
  bots: readonly FactoryBotRow[];
  actors: Readonly<Record<string, RoomActorView>>;
  api?: RoomsApi | null;
  now?: number;
  /** The bots are off: no answers. */
  readOnly: boolean;
  jobPort?: Pick<FactoryBotPort, 'update'>;
  nameOf: (id: string) => string | null;
  botNames: readonly string[];
  taskTitle: TaskTitleOf;
  /** A request thread's name: the owner's words that opened it. */
  requestTitle: RequestTitleOf;
  idLabels: IdLabels;
  /** The delivery line of each message sent from here. */
  sent: Readonly<Record<string, SentTo[] | null>>;
  /** The messages whose bot has been seen taking them up: their line stays
   *  "Sent" while the bot runs later turns. */
  started: ReadonlySet<string>;
  /** Opens a thread in the side panel. */
  onThread: (workspaceId: string, threadId: ThreadId) => void;
  /** The thread a side panel shows: its rows name no chip for it. */
  hideThread?: ThreadId;
  /** A 1:1's bot: another bot speaking in its 1:1 (work its 1:1 started)
   *  is named above its run, as in a room. */
  selfBot?: string;
  onOpenBot?: (botId: string) => void;
  /** Brings a card of the chat into view, or opens the thread it is in. */
  onCard?: (cardId: string) => void;
  /** Opens the message a link in a bot's words names (absent: no link). */
  onMessage?: (workspaceId: string, cardId: string) => void;
  /** How message text renders: links (PR and issue links as chips), rich
   *  code blocks. */
  markdown: MarkdownOptions;
  /** A stopped worker's Resume on the system card that says it can resume
   *  (absent: none, as while the bots are off): whether the task's worker
   *  is resumable now, and the resume. */
  resume?: { resumable: (taskId: string) => boolean; run: (taskId: string) => Promise<void> };
  /** Apply to my checkout on a code task's end card (absent: none, as while
   *  the bots are off): whether the task can be applied, and the Apply.
   *  `folded`: the tasks a work card in this conversation stands for; their
   *  Apply is on that card only. */
  apply?: { applicable: (taskId: string) => boolean; run: (taskId: string) => Promise<FactoryTaskApplyResult>; folded?: ReadonlySet<string> };
  /** What a work card reads (absent: no work cards): which cards wait on
   *  the owner, the bots' tasks, and the pull request a task opened. */
  work?: { waits: (card: RoomCardData) => boolean; tasks: readonly BotTaskView[]; prUrl: (taskId: string) => string | null };
  /** What a task's report reads and opens: the bots' tasks by id, the open
   *  question about a task (or the one its hand-off names), a card of the
   *  chat, a worker's terminal. */
  report?: { tasks: ReadonlyMap<string, BotTaskView>; question: (taskId: string, handoffId?: string) => string | null; openCard: (cardId: string) => void; openTerminal: (workspaceId: string) => void; /** Puts words to the task's bot in the message box, unsent (absent: nothing can be sent here). */ ask?: (text: string, botId?: string) => void };
  /** What a work item's card reads and opens (absent: no item cards):
   *  the items its worker's pane holds, its pull request's chip, its
   *  detail in the Work panel and the question it waits on. */
  items?: { held: ReadonlyMap<number, PaneWait>; prChip: (pr: ItemPr) => React.ReactNode | null; open: (n: number) => void; openAsk: (cardId: string, n: number) => void; all: () => void };
  /** Opens a file a bot attached to its card in the side panel. */
  onOpenFile?: (open: OpenRoomFile) => void;
  /** The file the side panel shows now. */
  shownFileId?: string | null;
  /** A long message was opened or folded by the reader, once drawn. */
  onFold?: () => void;
}

/** The long messages unfolded this session (by card id). */
const unfoldedCards = new Set<string>();

/** A bot message's prose: the title and the body as one text in one colour,
 *  then the answers it waits for (a plan's Approve / Edit / Decline…) under
 *  them, and a
 *  `job_changed` card's Undo. */
function BotProse({ card, answers, waiting, ctx }: { card: RoomCardData; answers: boolean; waiting: boolean; ctx: RowCtx }) {
  const { t } = ctx;
  const [editing, setEditing] = useState(false);
  // The answers can leave mid-edit (the plan was answered elsewhere, a newer
  // one superseded it, the bots were turned off): the body comes back.
  useEffect(() => { if (!answers) setEditing(false); }, [answers]);
  const isPlan = card.kind === 'plan';
  const shown = ownerCardText(card, ctx.botNames, ctx.idLabels, t);
  const rawTitle = isPlan ? planTextWithNames(shown.title, ctx.nameOf, t) : shown.title;
  const rawBody = (isPlan ? planTextWithNames(shown.body, ctx.nameOf, t) : shown.body).trim();
  // A body that repeats the title is printed once (a card with answers keeps
  // its body above them, hidden while an edit replaces it).
  const { title, body } = answers ? { title: rawTitle, body: rawBody } : onceText(rawTitle, rawBody);
  const tone = cardTone(card);
  // A long message that waits on nothing folds to its first lines, unless
  // they already show it whole (messageFold.ts).
  const foldable = !answers && !waiting && isLongMessage(`${title}\n${body}`);
  const [unfolded, setUnfolded] = useState(() => unfoldedCards.has(card.id));
  const toggled = useRef(false);
  useLayoutEffect(() => {
    if (toggled.current) ctx.onFold?.();
    toggled.current = false;
  }, [unfolded]);
  const fold = (open: boolean) => {
    toggled.current = true;
    if (open) unfoldedCards.add(card.id);
    else unfoldedCards.delete(card.id);
    setUnfolded(open);
  };
  const proseRef = useRef<HTMLDivElement>(null);
  const foldAt = useMessageFold(proseRef, foldable, !unfolded, `${title}\n${body}`);
  const folds = foldAt !== null;
  const folded = folds && !unfolded;
  // On a card the kind is its subtitle; over a bubble's text, its head.
  const kind = (hasKindWord(card) || (tone && tone.word !== 'done')) && (
        <div className="wmux-bots-kind" data-bots-kind>
          {hasKindWord(card) && (
            <span className={card.kind === 'refusal' ? 'text-[var(--accent-red)]' : card.kind === 'budget' ? 'text-[var(--accent-yellow)]' : waiting ? 'text-[var(--attention-text)]' : undefined}>
              {kindLabel(card.kind, t)}
            </span>
          )}
          {tone && tone.word !== 'done' && (
            <span data-card-verdict={tone.word} className={tone.tone === 'danger' ? 'text-[var(--accent-red)]' : undefined}>{t(`room.verdict.${tone.word}`)}</span>
          )}
        </div>
  );
  return (
    <>
      {!waiting && kind}
      <div ref={proseRef} className={folded ? 'wmux-bots-fold is-folded' : undefined} style={folded ? { maxHeight: foldAt } : undefined} data-bots-folded={folds ? String(folded) : undefined}>
      <div className="wmux-bots-prose wmux-bots-prose-title break-words">{renderBrainMarkdown(title, markdownOf(card, ctx))}</div>
      {waiting && kind}
      {/* What it asks comes before the answers: the owner reads what a yes
          does, then answers (an edit replaces the body while it is open).
          An access request's body is the phone's line; here its rows say it. */}
      {body && !editing && !isOwnerOnlyCard(card) && (
        <div data-card-body className="wmux-bots-prose mt-1 break-words">
          {renderBrainMarkdown(body, markdownOf(card, ctx))}
        </div>
      )}
      </div>
      {folds && (
        <button type="button" data-bots-fold-toggle aria-expanded={!folded} onClick={() => fold(folded)} className={`wmux-bots-fold-toggle ${FOCUS_RING}`}>
          {t(folded ? 'room.showMore' : 'room.showLess')}
        </button>
      )}
      {answers && <CardAnswers card={card} workspaceId={card.workspaceId} t={t} api={ctx.api === undefined ? roomsApi() : ctx.api} onEditingChange={setEditing} readOnly={ctx.readOnly} />}
      {card.kind === 'job_changed' && ctx.jobPort && <JobChangeUndo card={card} t={t} jobPort={ctx.jobPort} />}
    </>
  );
}

/** "N replies · last 14:02" under a thread's root: opens the thread. */
function ThreadSummaryLine({ thread, ctx }: { thread: ThreadView; ctx: RowCtx }) {
  const { t } = ctx;
  const label = thread.replies === 1
    ? t('botsPage.chat.repliesOne', { time: clockTime(thread.lastAt) })
    : t('botsPage.chat.replies', { count: thread.replies, time: clockTime(thread.lastAt) });
  return (
    <button
      type="button"
      data-bots-thread-summary={thread.threadId}
      onClick={() => ctx.onThread(thread.workspaceId, thread.threadId)}
      title={fullTime(thread.lastAt)}
      className={`wmux-bots-thread-summary ${FOCUS_RING}`}
    >
      {label}
    </button>
  );
}

/** One message in its run: a bot's on the left, its name above the run's
 *  first bubble where the author is not plain, the owner's on the right. A
 *  bubble is a flat fill; a card that waits on the owner, or holds the
 *  owner's answers to wmux's own request, is a filled card in the run. */
function MessageRow({ item, ctx, group }: { item: Extract<TimelineItem, { kind: 'message' }>; ctx: RowCtx; group: boolean }) {
  const { card, continuation, runEnd, waiting, thread, inThread } = item;
  const { t } = ctx;
  const human = card.actor.kind === 'human';
  const botId = card.actor.kind === 'bot' ? card.actor.botId : '';
  const botRow = ctx.bots.find((b) => b.bot.id === botId);
  const role = botRow?.bot.role ?? ctx.actors[botId]?.role;
  // An outside agent the owner let in (shared/guestBots.ts): always named,
  // always marked external.
  const guest = card.kind === 'guest';
  // wmux's access request names its author (wmux), as a guest's card does.
  const access = isOwnerOnlyCard(card);
  const showName = guest || access || group || (!!ctx.selfBot && !!botId && botId !== ctx.selfBot);
  const name = human ? t('room.actor.you')
    : guest ? t('botsPage.guest.author', { name: card.guest?.name ?? t('botsPage.guest.unnamed') })
    : actorLabel(card.actor, t, ctx.bots, ctx.actors);
  // A bot the runtime no longer lists still gets a face: its name, picture
  // and colour as the room knows them (a removed bot's from its tombstone).
  const known = ctx.actors[botId];
  const face = botRow?.bot ?? (role ? { id: botId, name: known?.name ?? name, role, ...(known?.avatar ? { avatar: known.avatar } : {}) } : null);
  // An open question is the room's own card (its own header and fill,
  // answered in place); with the bots off it reads as a bubble.
  const question = card.kind === 'question' && !ctx.readOnly;
  // An approval card always shows its request's state (answers only while
  // the bots run); a plan or proposal its answers while it waits.
  const answers = !human && ((!ctx.readOnly && waiting) || card.kind === 'approval' || access);
  const added = human ? ctx.bots.flatMap((b) => b.status?.addedMessages ?? []).find((m) => m.cardId === card.id)?.state : undefined;
  const line = added ? t(`botsPage.chat.${added === 'next' ? 'runsNext' : added}`) : human && card.id in ctx.sent ? deliveryLine(ctx.sent[card.id], ctx.bots, t, ctx.started.has(card.id), ctx.actors) : null;
  const linked = linkedThread(card);
  const chip = (id: ThreadId) => <ThreadChip threadId={id} t={t} onPick={(th) => ctx.onThread(card.workspaceId, th)} taskTitle={ctx.taskTitle} requestTitle={ctx.requestTitle} />;
  // A thread's root names its thread only when the name says something (a
  // PR, an issue, a task's title): a bare "Request" under a question card
  // leads nowhere its summary line does not.
  const named = isRefThread(card.threadId) || (/^task:/.test(card.threadId) && !!ctx.taskTitle(card.threadId.slice(5)))
    || (/^handoff:/.test(card.threadId) && !!ctx.requestTitle(card.threadId));
  const own = !isConversationThread(card.threadId) && card.threadId !== ctx.hideThread && !(thread && !named);
  const link = linked && linked !== ctx.hideThread ? linked : null;
  const chips = (own || link || line) && (
    <div className={`mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 ${human ? 'justify-end' : ''}`}>
      {own && inThread && <span data-bots-in-thread className="text-[11px] text-[var(--text-muted)]">{t('botsPage.chat.inThread')}</span>}
      {own && chip(card.threadId)}
      {link && chip(link)}
      {line && <span data-bots-delivery={added ?? ''} className="text-[11px] text-[var(--text-muted)]">{line}</span>}
    </div>
  );
  if (human) {
    return (
      <div
        className={`wmux-bots-msg is-owner${continuation ? ' is-continuation' : ''}`}
        data-room-card-id={card.id}
        data-bots-bubble="owner"
        data-continuation={continuation ? 'true' : undefined}
      >
        <div className="wmux-bots-msg-main">
          <CardPhotos card={card} api={ctx.api} t={t} />
          {/* A photo-only card's title is wmux's placeholder: no words drawn. */}
          {photoOnlyCard(card) ? <span className="sr-only">{`${name}: ${t('room.photo.count', { count: card.attachments?.length ?? 0 })}`}</span> : (
            <div className="wmux-bots-bubble wmux-bots-bubble-owner wmux-bots-prose" title={fullTime(card.at)}>
              <span className="sr-only">{`${name}: `}</span>
              {renderBrainMarkdown((card.body?.trim() ? card.body : card.title).trim(), markdownOf(card, ctx))}
            </div>
          )}
          <CardReactions card={card} ctx={ctx} end />
          {chips}
          {thread && thread.replies > 0 && <ThreadSummaryLine thread={thread} ctx={ctx} />}
        </div>
      </div>
    );
  }
  return (
    <div
      className={`wmux-bots-msg${continuation ? ' is-continuation' : ''}`}
      data-room-card-id={question ? undefined : card.id}
      data-bots-bubble={question ? 'card' : 'bot'}
      data-card-kind={card.kind}
      data-bots-guest={guest ? 'true' : undefined}
      data-continuation={continuation ? 'true' : undefined}
      data-run-end={runEnd ? 'true' : undefined}
      data-waits-on-owner={waiting && !question ? 'true' : undefined}
    >
      <div className="wmux-bots-msg-main">
        {!continuation && showName && <RunHead face={face} botId={botId} name={name} />}
        {question ? (
          <RoomCard card={card} workspaceId={card.workspaceId} t={t} bots={ctx.bots} roomsBridge={ctx.api} now={ctx.now} readOnly={ctx.readOnly} />
        ) : (
          <div className={waiting || access ? 'wmux-bots-waiting' : 'wmux-bots-bubble wmux-bots-bubble-bot'} title={fullTime(card.at)}>
            {/* The author for assistive tech where no name is shown. */}
            {(continuation || !showName) && <span className="sr-only">{`${name}: `}</span>}
            <BotProse card={card} answers={answers} waiting={waiting} ctx={ctx} />
          </div>
        )}
        {/* Its files sit under the bubble, outside it (a chip's fill never
            sits on the bubble's). */}
        {ctx.onOpenFile && <CardFiles card={card} t={t} shownId={ctx.shownFileId} onOpen={ctx.onOpenFile} />}
        <CardSources card={card} t={t} />
        <CardReactions card={card} ctx={ctx} />
        {chips}
        {thread && thread.replies > 0 && <ThreadSummaryLine thread={thread} ctx={ctx} />}
      </div>
    </div>
  );
}

/** The bots' reactions on a card in a group chat, one chip per emoji
 *  with its count; the chip names who reacted, and says "saw this" for
 *  the acknowledgements wmux left for bots that stayed silent. */
function CardReactions({ card, ctx, end }: { card: RoomCardData; ctx: RowCtx; end?: boolean }) {
  const { t } = ctx;
  if (!card.reactions?.length) return null;
  // An acknowledgement and a picked reaction of the same emoji are two
  // chips: an acknowledging bot only saw the card.
  const byEmoji = new Map<string, { emoji: string; names: string[]; picked: boolean }>();
  for (const r of card.reactions) {
    const key = `${r.emoji}:${r.ack ? 'ack' : 'pick'}`;
    const entry = byEmoji.get(key) ?? { emoji: r.emoji, names: [], picked: !r.ack };
    entry.names.push(botFace(r.botId, ctx)?.name || r.botId);
    byEmoji.set(key, entry);
  }
  return (
    <div data-bots-reactions className={`mt-0.5 flex flex-wrap items-center gap-1 ${end ? 'justify-end' : ''}`}>
      {[...byEmoji].map(([key, { emoji, names, picked }]) => {
        const label = t(picked ? 'botsPage.chat.reacted' : 'botsPage.chat.sawThis', { names: names.join(', '), emoji });
        return (
          <span
            key={key}
            data-bots-reaction={emoji}
            role="img"
            aria-label={label}
            title={label}
            className="inline-flex h-[20px] items-center gap-1 px-1.5 rounded-[var(--chip-radius)] bg-[var(--selection)] text-[11px] tabular-nums text-[var(--text-sub)]"
          >
            <span aria-hidden>{emoji}</span>
            {names.length > 1 && <span aria-hidden>{names.length}</span>}
          </span>
        );
      })}
    </div>
  );
}

/** A bot's face as the chat knows it: its row, else what the room keeps
 *  of it (a removed bot's tombstone); null when neither knows it. */
function botFace(botId: string, ctx: RowCtx): Pick<BotProfileData, 'id' | 'name' | 'role' | 'avatar'> | null {
  const row = ctx.bots.find((b) => b.bot.id === botId);
  if (row) return row.bot;
  const known = ctx.actors[botId];
  return known?.role ? { id: botId, name: known.name ?? '', role: known.role, ...(known.avatar ? { avatar: known.avatar } : {}) } : null;
}

/** A thread the conversation started, as one work card in the delegating
 *  bot's run: its name above the run in a room. */
function WorkRow({ item, ctx, group }: { item: Extract<TimelineItem, { kind: 'work' }>; ctx: RowCtx; group: boolean }) {
  const { work, delegatorId, continuation, runEnd } = item;
  const { t } = ctx;
  const opts = ctx.work;
  // A task's own thread (its worker's cards, linked from the conversation
  // that started it) is named by the task's title.
  const { requestTitle, taskTitle } = ctx;
  const titleOf = useCallback(
    (th: ThreadId) => requestTitle(th) ?? (th.startsWith('task:') ? taskTitle(th.slice(5)) : null),
    [requestTitle, taskTitle],
  );
  const view = useMemo(
    () => workView(work, { delegatorId, waits: opts?.waits ?? (() => false), tasks: opts?.tasks, requestTitle: titleOf, prUrl: opts?.prUrl }),
    [work, delegatorId, opts, titleOf],
  );
  const party = (botId: string) => ({ kind: 'bot' as const, workspaceId: work.workspaceId, botId });
  const face = delegatorId ? botFace(delegatorId, ctx) : null;
  const showName = !!delegatorId && (group || (!!ctx.selfBot && delegatorId !== ctx.selfBot));
  const textOf = (c: RoomCardData): string => {
    const title = (noticeLine(c, t) ?? ownerCardText(c, ctx.botNames, c.actor.kind === 'bot' ? ctx.idLabels : undefined, t).title).split('\n')[0].trim();
    return c.actor.kind === 'human' ? `${t('room.actor.you')}: ${title}` : withoutMessageLinks(title);
  };
  const refChip = view.refUrl ? ctx.markdown.linkChip?.(view.refUrl, null) : null;
  // The newest folded card offering Resume, and the newest task of the work
  // that can be applied to the checkout (its end card may stand in the
  // conversation itself, outside the fold): their buttons stay on the card.
  const { apply, resume } = ctx;
  const newest = (of: (c: RoomCardData) => string | null): string | null => [...work.all].reverse().map(of).find((id) => id !== null) ?? null;
  const applyId = apply ? newest((c) => (c.refs?.taskId && apply.applicable(c.refs.taskId) ? c.refs.taskId : null)) : null;
  const resumeId = resume ? newest((c) => cardResumeTaskId(c, resume.resumable)) : null;
  return (
    <div
      className={`wmux-bots-msg${continuation ? ' is-continuation' : ''}`}
      data-bots-bubble="work"
      data-continuation={continuation ? 'true' : undefined}
      data-run-end={runEnd ? 'true' : undefined}
    >
      <div className="wmux-bots-msg-main">
        {!continuation && showName && <RunHead face={face} botId={delegatorId} name={actorLabel(party(delegatorId), t, ctx.bots, ctx.actors)} />}
        <BotsWorkCard
          work={work}
          view={view}
          t={t}
          faceOf={(botId) => botFace(botId, ctx)}
          nameOf={(botId) => actorLabel(party(botId), t, ctx.bots, ctx.actors)}
          textOf={textOf}
          refChip={refChip}
          onOpenThread={() => ctx.onThread(work.workspaceId, work.threadId)}
          {...((applyId && apply) || (resumeId && resume) ? {
            action: <WorkActions t={t} {...(applyId && apply ? { apply: () => apply.run(applyId) } : {})} {...(resumeId && resume ? { resume: () => resume.run(resumeId) } : {})} />,
          } : {})}
        />
      </div>
    </div>
  );
}

/** A task's lines as its report: Apply, Resume, the question and the
 *  terminal are main's own facts about the task, never its worker's words. */
function ReportRow({ item, ctx }: { item: Extract<TimelineItem, { kind: 'report' }>; ctx: RowCtx }) {
  const { report } = item;
  const { t, apply, resume } = ctx;
  const task = ctx.report?.tasks.get(report.taskId);
  const url = task?.pr ? ctx.work?.prUrl(report.taskId) : null;
  const question = ctx.report?.question(report.taskId, task?.sameFailure?.askId) ?? null;
  const thread = report.thread && report.thread.threadId !== ctx.hideThread ? report.thread : null;
  const canApply = !!apply && apply.applicable(report.taskId);
  const canResume = !!resume && resume.resumable(report.taskId);
  return (
    <BotsReportCard
      report={report}
      {...(task ? { task } : {})}
      t={t}
      {...(ctx.now !== undefined ? { now: ctx.now } : {})}
      prChip={url ? ctx.markdown.linkChip?.(url, null) ?? null : null}
      {...(question ? { onQuestion: () => ctx.report?.openCard(question) } : {})}
      {...(ctx.report ? { onTerminal: ctx.report.openTerminal } : {})}
      {...(ctx.report?.ask ? { onAsk: (text: string) => ctx.report?.ask?.(text, task?.botId) } : {})}
      {...(thread ? { onThread: () => ctx.onThread(thread.workspaceId, thread.threadId) } : {})}
      {...(ctx.onFold ? { onFold: ctx.onFold } : {})}
      {...(canApply && apply ? { apply: <WorkActions t={t} apply={() => apply.run(report.taskId)} /> } : {})}
      {...(canResume && resume ? { resume: <WorkActions t={t} resume={() => resume.run(report.taskId)} /> } : {})}
    />
  );
}

/** Consecutive system cards of one thread: one line naming each (a
 *  refusal's or a budget's word kept in its colour) and how many, which
 *  opens into the cards themselves. A lone card is its own line. */
/** The line of an app that is no longer being looked up: its answer, or why
 *  there is none, stands below it. */
const lookedUp = (c: RoomCardData): boolean => c.actor.kind === 'system' && c.notice?.code === 'app.looking' && c.state !== 'open';
/** What the owner asked an app for is never one of "3 events". */
const APP_LINES: ReadonlySet<string> = new Set(['app.looking', 'app.answer', 'app.cut', 'app.notAnswered', 'app.report', 'app.reportLate', 'app.routineFailed']);

function SystemGroup({ cards: all, thread, ctx }: { cards: RoomCardData[]; thread?: ThreadView; ctx: RowCtx }) {
  const [open, setOpen] = useState(false);
  const { t } = ctx;
  const cards = all.filter((c) => !lookedUp(c));
  const onThread = (th: ThreadId) => ctx.onThread(all[0].workspaceId, th);
  // A task's start roots its thread: its replies open from here, and the
  // line names no chip the summary already opens.
  const summary = thread && thread.replies > 0 ? (
    <div className="wmux-bots-row wmux-bots-row-system">
      <ThreadSummaryLine thread={thread} ctx={ctx} />
    </div>
  ) : null;
  if (cards.length === 0) return summary;
  const hide = summary ? thread!.threadId : ctx.hideThread;
  const resume = ctx.resume;
  const resumeOf = (c: RoomCardData): string | null => (resume ? cardResumeTaskId(c, resume.resumable) : null);
  const apply = ctx.apply;
  const applyOf = (c: RoomCardData): string | null => {
    const id = apply ? cardApplyTaskId(c, apply.applicable) : null;
    return id && !apply?.folded?.has(id) ? id : null;
  };
  // A run holding a card with a Resume, an Apply, a Run again or a Run it in a new conversation shows its lines, so the button shows.
  const runAgain = (c: RoomCardData): boolean => !ctx.readOnly && (isNotStartedCard(c) || isRerunCard(c)) && c.state !== 'resolved';
  // So does one with a skill to read or something to remember: it opens from its line.
  const toRead = (c: RoomCardData): boolean => !ctx.readOnly && skillToReadBot(c) !== null;
  if (cards.length === 1 || open || cards.some((c) => resumeOf(c) !== null || applyOf(c) !== null || runAgain(c) || toRead(c) || (c.actor.kind === 'system' && (APP_LINES.has(c.notice?.code ?? '') || c.notice?.code === 'approval.onCard')))) {
    return (
      <div data-bots-system-group={cards.length > 1 ? cards.length : undefined}>
        {cards.map((c) => {
          const taskId = resumeOf(c);
          const applyId = applyOf(c);
          return <SystemLine key={c.id} card={c} t={t} onThread={onThread} now={ctx.now} botNames={ctx.botNames} taskTitle={ctx.taskTitle} requestTitle={ctx.requestTitle} hideThread={hide} onResume={taskId && resume ? () => resume.run(taskId) : undefined} onApply={applyId && apply ? () => apply.run(applyId) : undefined} onCard={ctx.onCard} readOnly={ctx.readOnly} />;
        })}
        {summary}
        {open && (
          <div className="wmux-bots-row wmux-bots-row-system">
            <button type="button" data-bots-system-fold aria-expanded onClick={() => setOpen(false)} className={`wmux-bots-more ${FOCUS_RING}`}>{t('room.showLess')}</button>
          </div>
        )}
      </div>
    );
  }
  const last = cards[cards.length - 1];
  const main = mainEvent(cards);
  const nothing = nothingLine(cards, t);
  const word = main.kind === 'refusal' || main.kind === 'budget' ? kindLabel(main.kind, t) : null;
  return (
    <div className="wmux-bots-row wmux-bots-row-system" data-bots-system-group={cards.length} data-room-card-id={cards[0].id} data-bots-holds={cards.map((c) => c.id).join(' ')}>
      <button
        type="button"
        aria-expanded={false}
        onClick={() => setOpen(true)}
        title={fullTime(last.at)}
        className={`wmux-bots-system hover:text-[var(--text-main)] ${FOCUS_RING}`}
      >
        {word && <span className={main.kind === 'refusal' ? 'text-[var(--accent-red)]' : 'text-[var(--accent-yellow)]'}>{`${word} `}</span>}
        <span data-bots-notice>{nothing ?? noticeLine(main, t) ?? ownerCardText(main, ctx.botNames, undefined, t).title}</span>
        <span className="tabular-nums">{`${nothing ? '' : ` · ${t('botsPage.chat.eventsMore', { count: cards.length - 1 })}`} · ${clockTime(last.at)}`}</span>
      </button>
      {summary}
    </div>
  );
}

/** The date and time, centred and muted, at a new day and after an hour's
 *  quiet. No rule: the label alone divides (one boundary). */
function DayDivider({ at, ctx }: { at: number; ctx: RowCtx }) {
  // "Today" ends at midnight, in a chat left open too: drawn again then, and
  // when the window comes back (a timer may stand still while a machine sleeps).
  const [, redraw] = useState(0);
  const now = ctx.now ?? Date.now();
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  useEffect(() => {
    if (!today) return undefined;
    const again = () => redraw((n) => n + 1);
    const id = window.setTimeout(again, new Date().setHours(24, 0, 0, 0) - Date.now() + 50);
    document.addEventListener('visibilitychange', again);
    window.addEventListener('focus', again);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener('visibilitychange', again);
      window.removeEventListener('focus', again);
    };
  }, [today]);
  return (
    <div className="wmux-bots-day" data-bots-day role="separator">
      <span title={fullTime(at)}>{separatorLabel(at, now, ctx.t, getLocale())}</span>
    </div>
  );
}

/** A timeline's rows. */
/** A bot's saved workflow as one card at the time it was saved, in a group
 *  its bot's name above (botsWorkflow.ts). */
function WorkflowRow({ item, ctx, group, onCancel }: { item: Extract<WorkflowTimelineItem, { kind: 'workflow' }>; ctx: RowCtx; group: boolean; onCancel?: React.ComponentProps<typeof BotsWorkflowCard>['onCancel'] }) {
  const { workflow } = item;
  const face = botFace(workflow.botId, ctx);
  return (
    <div className="wmux-bots-msg" data-bots-bubble="workflow" data-run-end="true">
      <div className="wmux-bots-msg-main">
        {group && <RunHead face={face} botId={workflow.botId} name={actorLabel({ kind: 'bot', workspaceId: workflow.workspaceId, botId: workflow.botId }, ctx.t, ctx.bots, ctx.actors)} />}
        <BotsWorkflowCard workflow={workflow} t={ctx.t} onCancel={ctx.readOnly ? undefined : onCancel} />
      </div>
    </div>
  );
}

/** What the bot took on, at the time it added it: neighbouring work items as
 *  one list (botsItems.ts). */
function ItemsRow({ item, ctx }: { item: ItemsTimelineItem; ctx: RowCtx }) {
  const opts = ctx.items;
  return (
    <div className="wmux-bots-msg" data-bots-bubble="item" data-run-end="true">
      <div className="wmux-bots-msg-main">
        <BotsItemList
          items={item.items}
          t={ctx.t}
          heldOf={(n) => opts?.held.get(n)}
          {...(opts ? { prChip: opts.prChip, onOpenAsk: opts.openAsk } : {})}
          onOpen={(n) => opts?.open(n)}
          onAll={() => opts?.all()}
        />
      </div>
    </div>
  );
}

function TimelineView({ items, ctx, group = false, onCancelWorkflow }: { items: readonly ChatTimelineItem[]; ctx: RowCtx; group?: boolean; onCancelWorkflow?: React.ComponentProps<typeof BotsWorkflowCard>['onCancel'] }) {
  return (
    <>
      {items.map((item) => {
        switch (item.kind) {
          case 'day': return <DayDivider key={item.key} at={item.at} ctx={ctx} />;
          case 'new': return <div key={item.key} className="wmux-bots-new" data-bots-new-divider role="separator"><span>{ctx.t('botsPage.chat.new')}</span></div>;
          case 'system': return <SystemGroup key={item.key} cards={item.cards} thread={item.thread} ctx={ctx} />;
          case 'message': return <MessageRow key={item.key} item={item} ctx={ctx} group={group} />;
          case 'work': return <WorkRow key={item.key} item={item} ctx={ctx} group={group} />;
          case 'workflow': return <WorkflowRow key={item.key} item={item} ctx={ctx} group={group} onCancel={onCancelWorkflow} />;
          case 'items': return <ItemsRow key={item.key} item={item} ctx={ctx} />;
          case 'report': return <ReportRow key={item.key} item={item} ctx={ctx} />;
        }
      })}
    </>
  );
}

/** Ticks once a second while `on` (an elapsed time), else not at all. */
function useSecondTick(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [on]);
  return now;
}

/** How long the buttons of a turn that follows a stopped one take no click:
 *  the second click of a double click would stop it too. */
const NEXT_TURN_HOLD_MS = 1_000;
/** The turn (its wake) last stopped here, per bot, until the hold of the next
 *  one is over. Not in the line's state: the line goes between two turns. */
const stoppedTurns = new Map<string, string>();

/** One bot's running turn above the composer: "<bot> working · 0:14", its queue,
 *  and Stop — the turn only, neutral (the profile's Stop also ends its
 *  workers). While the owner's message waits behind it (`ahead`: how many
 *  wakes run before that one), also Stop and send now, and Add now while the
 *  turn can take it (`addable`). The outcome is a toast. */
function TurnLine({ row, ahead, addable, t, now, readOnly }: { row: FactoryBotRow; ahead?: number; addable?: boolean; t: T; now?: number; readOnly: boolean }) {
  const [busy, setBusy] = useState(false);
  const started = row.status?.currentTurn?.startedAt;
  const tick = useSecondTick(now === undefined);
  const at = now ?? tick;
  const queued = row.status?.queueDepth ?? 0;
  const wakeId = row.status?.currentTurn?.wakeId;
  const botId = row.bot.id;
  const [, setHeldOver] = useState(0);
  const stoppedWake = stoppedTurns.get(botId);
  const held = stoppedWake !== undefined && stoppedWake !== wakeId;
  useEffect(() => {
    if (!held) return undefined;
    const id = window.setTimeout(() => {
      stoppedTurns.delete(botId);
      setHeldOver((n) => n + 1);
    }, NEXT_TURN_HOLD_MS);
    return () => window.clearTimeout(id);
  }, [held, botId, wakeId]);
  const stop = async (send = false) => {
    if (wakeId) stoppedTurns.set(botId, wakeId);
    setBusy(true);
    try {
      // Only the turn shown: one that ended by itself first needs no stop,
      // and what waited runs already.
      const r = await getFactoryBotPort().act('interrupt', row.bot.id, undefined, wakeId);
      if (wakeId && (r.code === 'turn_changed' || r.code === 'not_running')) return;
      const stopped = !send ? 'botsPage.chat.turnStopped' : ahead ? 'botsPage.chat.stoppedEarlierFirst' : 'botsPage.chat.stoppedSending';
      useStore.getState().pushToast({
        message: r.ok ? t(stopped, { name: row.bot.name }) : (r.message || t('botsPage.chat.turnStopFailed', { name: row.bot.name })),
        level: r.ok ? 'info' : 'error',
      });
    } catch (err) {
      useStore.getState().pushToast({ message: `${t('botsPage.chat.turnStopFailed', { name: row.bot.name })} ${err instanceof Error ? err.message : String(err)}`, level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    setBusy(true);
    try {
      const r = await getFactoryBotPort().act('addNow', botId, undefined, wakeId);
      // Too late for this turn: the message runs next, as its line says.
      if (r.ok || r.code === 'turn_changed' || r.code === 'not_running') return;
      useStore.getState().pushToast({ message: t('botsPage.chat.addNowFailed', { name: row.bot.name }), level: 'info' });
    } catch (err) {
      useStore.getState().pushToast({ message: `${t('botsPage.chat.addNowFailed', { name: row.bot.name })} ${err instanceof Error ? err.message : String(err)}`, level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const canAdd = !readOnly && addable === true && !!wakeId;
  return (
    <div className="wmux-bots-rail-row" data-bots-turn={row.bot.id}>
      <span aria-hidden="true" className="inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--text-muted)]" />
      <span className="min-w-0 truncate text-[12px] text-[var(--text-sub)]">
        {t('botsPage.chat.botWorking', { name: row.bot.name })}
        {typeof started === 'number' && <span className="tabular-nums text-[var(--text-muted)]">{` · ${elapsed(at - started)}`}</span>}
        {queued > 0 && <span className="text-[var(--text-muted)]">{` · ${t('botsPage.chat.queued', { count: queued })}`}</span>}
        {!!ahead && <span className="text-[var(--text-muted)]">{` · ${t('botsPage.chat.earlierFirst')}`}</span>}
      </span>
      {canAdd && (
        <Button size="sm" variant="secondary" className="ml-auto" disabled={busy || held} data-bots-turn-add-now={botId} onClick={() => void add()}>
          {t('botsPage.chat.addNow')}
        </Button>
      )}
      {!readOnly && ahead !== undefined && wakeId && (
        <Button size="sm" variant="secondary" className={canAdd ? '' : 'ml-auto'} disabled={busy || held} data-bots-turn-send-now={row.bot.id} onClick={() => void stop(true)}>
          {t('botsPage.chat.stopAndSend')}
        </Button>
      )}
      {!readOnly && (
        <Button
          size="sm"
          variant="secondary"
          className={ahead !== undefined && wakeId ? '' : 'ml-auto'}
          disabled={busy || held}
          data-bots-turn-stop={row.bot.id}
          aria-label={t('botsPage.chat.stopTurnName', { name: row.bot.name })}
          onClick={() => void stop()}
        >
          {busy ? t('botsPage.chat.stopping') : t('botsPage.chat.stopTurn')}
        </Button>
      )}
    </div>
  );
}

/** Such a task's state in words: waiting for a slot, being started, open
 *  with its worker's pane gone, or how it ended
 *  (cancelled, failed, in review, done), and whether its worker can resume. */
function taskRailState(task: BotTaskView, t: T): string {
  if (task.stage === 'waiting_slot') return t('botsPage.worker.waitingSlot');
  if (task.stage === 'starting') return t('botsPage.worker.starting');
  const state = task.stage === 'cancelled' ? 'taskStatus.cancelled'
    : task.stage === 'failed' ? 'botsPage.worker.failed'
      : task.stage === 'coded' ? 'botsPage.worker.inReview'
        : task.stage === 'needs_input' ? 'botsPage.worker.needsInput'
          : task.stage === 'working' ? 'botsPage.worker.notRunning'
            : null;
  if (!state) return t(task.worker === 'resumable' ? 'botsPage.worker.resumable' : 'botsPage.worker.done');
  return task.worker === 'resumable' ? `${t(state)} · ${t('botsPage.worker.canResume')}` : t(state);
}

/** Why a Resume was refused, in the reader's language when this build words
 *  it (no free agent slot), else main's own message. Pure over `t`. */
function resumeRefusalText(r: { message?: string; code?: string; cap?: number }, t: T): string | null {
  if (r.code === 'no_slot' && typeof r.cap === 'number') return t('botsPage.worker.resumeNoSlot', { cap: r.cap });
  return r.message ?? null;
}

/** A bot's task that is not a live worker, in the side panel: waiting for an agent
 *  slot, or done with a stopped worker that can resume the same
 *  conversation. Open shows only while the worker's pane is still open; a
 *  cleared task offers Resume, which opens a new pane (and the panel). */
function TaskRow({ task, t, resumePort, readOnly, shownId, onOpen }: { task: BotTaskView; t: T; resumePort?: Pick<FactoryBotPort, 'resumeWorker'>; readOnly: boolean; shownId: string | null; onOpen: (workspaceId: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resumeWorker = resumePort?.resumeWorker;
  // A Resume answered after this row left (another conversation) opens
  // nothing; one still shown opens in the conversation shown now.
  const live = useRef({ mounted: true, onOpen });
  live.current.onOpen = onOpen;
  useEffect(() => {
    live.current.mounted = true;
    return () => { live.current.mounted = false; };
  }, []);
  const waiting = task.stage === 'waiting_slot' || task.stage === 'starting';
  const resumable = task.worker === 'resumable';
  const paneWorkspaceId = task.workerWorkspaceId ?? task.taskWorkspaceId;
  const paneOpen = useStore((s) => !!paneWorkspaceId && s.workspaces.some((w) => w.id === paneWorkspaceId));
  return (
    <div className="wmux-bots-task" data-bots-task={task.taskId} data-task-state={waiting ? task.stage : resumable ? 'resumable' : 'done'}>
      <span className="min-w-0 flex-1 text-[12px]" title={[task.title, error ?? taskRailState(task, t), connectorCallsLabel(task.connectorCalls, t)].filter(Boolean).join(' · ')}>
        <span className="block truncate text-[13px] font-semibold text-[var(--text-main)]">{task.title}</span>
        <span className="text-[var(--text-muted)]">{error ?? taskRailState(task, t)}</span>
        {!waiting && <TaskVerification verification={task.verification} t={t} className="text-[var(--accent-yellow)]" prefix=" · " />}
        {!waiting && task.folder === 'kept_dirty' && <span data-bots-task-folder-kept className="text-[var(--text-muted)]">{` · ${t('botsPage.worker.folderKept')}`}</span>}
        {!waiting && <TaskConnectorCalls calls={task.connectorCalls} t={t} className="text-[var(--text-muted)]" prefix=" · " />}
      </span>
      {!waiting && paneOpen && (
        <Button
          size="sm"
          variant="secondary"
          data-bots-worker-open={paneWorkspaceId}
          aria-label={t('botsPage.worker.openName', { name: task.title })}
          aria-pressed={!!paneWorkspaceId && shownId === paneWorkspaceId}
          onClick={() => { if (paneWorkspaceId) onOpen(paneWorkspaceId); }}
        >
          {t('botsPage.worker.open')}
        </Button>
      )}
      {!waiting && resumable && !readOnly && resumeWorker && (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          data-bots-task-resume={task.taskId}
          aria-label={t('botsPage.worker.resumeName', { name: task.title })}
          onClick={() => {
            setBusy(true);
            setError(null);
            void resumeWorker(task.taskId)
              .then((r) => {
                if (!live.current.mounted) {
                  // The panel closed meanwhile: a refusal is still said.
                  if (!r.ok) useStore.getState().pushToast({ message: resumeRefusalText(r, t) || t('botsPage.worker.resume'), level: 'error' });
                  return;
                }
                if (!r.ok) setError(resumeRefusalText(r, t));
                else {
                  const opened = r.workspaceId ?? paneWorkspaceId;
                  if (opened) live.current.onOpen(opened);
                }
              })
              .catch((err: unknown) => {
                if (live.current.mounted) setError(String(err));
                else useStore.getState().pushToast({ message: String(err), level: 'error' });
              })
              .finally(() => { if (live.current.mounted) setBusy(false); });
          }}
        >
          {t('botsPage.worker.resume')}
        </Button>
      )}
    </div>
  );
}

/** One line right above the composer, not there at rest: each turn a message of
 *  the owner's waits behind ("<bot> working · 0:02", Add now, Stop and send now,
 *  Stop), and, once the owner opened it from the header's live line, every turn
 *  of this conversation with its Stop. With the bots off, nothing. */
function TurnBar({ turns, t, now }: { turns: ReturnType<typeof conversationTurns>; t: T; now?: number }) {
  if (turns.length === 0) return null;
  return (
    <div className="wmux-bots-rail" data-bots-rail role="group" aria-label={t('botsPage.chat.rail')}>
      {turns.map(({ row, ahead, addable }) => <TurnLine key={row.bot.id} row={row} ahead={ahead} addable={addable} t={t} now={now} readOnly={false} />)}
    </div>
  );
}

/** What of this conversation's work the terminal shown does not say: in a group
 *  chat (whose list row has no tree) its other workers, with no terminal shown
 *  every worker, and the tasks with no terminal: waiting for an agent slot, being started, or open with a stopped
 *  worker that can resume (owner decision 2026-10-16: never an ended one). */
function OtherWork({ workers, tasks, t, resumePort, readOnly, shownId, onOpen }: {
  workers: readonly { workspaceId: string; name: string }[];
  tasks: readonly BotTaskView[];
  t: T;
  resumePort?: Pick<FactoryBotPort, 'resumeWorker'>;
  readOnly: boolean;
  shownId: string | null;
  onOpen: (workspaceId: string) => void;
}) {
  if (workers.length === 0 && tasks.length === 0) return null;
  return (
    <div className="wmux-bots-tasks" data-bots-tasks role="group" aria-label={t('botsPage.worker.others')}>
      {workers.map((w) => (
        <div key={w.workspaceId} className="wmux-bots-task">
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--text-main)]">{w.name}</span>
          <Button size="sm" variant="secondary" data-bots-worker-open={w.workspaceId} aria-label={t('botsPage.worker.openName', { name: w.name })} onClick={() => onOpen(w.workspaceId)}>{t('botsPage.worker.open')}</Button>
        </div>
      ))}
      {tasks.map((task) => <TaskRow key={task.taskId} task={task} t={t} resumePort={resumePort} readOnly={readOnly} shownId={shownId} onOpen={onOpen} />)}
    </div>
  );
}

/** Suggested first messages for an empty 1:1. */
function suggestionKeys(bot: Pick<BotProfileData, 'repo' | 'engine'> | null): readonly string[] {
  const middle = !bot || bot.repo ? ['botsPage.chat.suggestStart'] : bot.engine.kind === 'claude-sdk' ? ['botsPage.chat.suggestFiles'] : [];
  return ['botsPage.chat.suggestDo', ...middle, 'botsPage.chat.suggestStatus'];
}

/** wmux's sentences that ask a bot for a skill: the message says so to main
 *  while one is still in it (the prompt then says how to write one). */
const LEARN_KEYS = ['bots.skills.teachStart', 'botsPage.chat.learnHow'] as const;
export const asksToLearn = (text: string, t: T): boolean => LEARN_KEYS.some((key) => text.includes(t(key).trim()));

/** An empty 1:1's start, under the bot in the header: its job in one line,
 *  and a few first messages to pick from (each fills the composer). */
function ChatIntro({ row, t, onPick, readOnly }: { row: FactoryBotRow; t: T; onPick: (text: string) => void; readOnly: boolean }) {
  const job = row.bot.job ?? templateJob(botTemplate(row.bot), t);
  return (
    <div className="wmux-bots-intro" data-bots-intro={row.bot.id}>
      <p className="wmux-bots-intro-title">{t('botsPage.chat.introTitle', { name: row.bot.name })}</p>
      {job && <p className="mt-0.5 line-clamp-2 text-[var(--text-muted)]">{job}</p>}
      {!readOnly && (
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {suggestionKeys(row.bot).map((key) => (
            <button key={key} type="button" data-bots-suggestion={key} onClick={() => onPick(t(key))} className={`wmux-bots-suggestion ${FOCUS_RING}`}>
              {t(key)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The side panel's share of the area right of the list (owner decision
 *  2026-10-14: chat ~45%, panel ~55%), the bounds a drag keeps it in, and
 *  where the owner's choice is kept (this window's browser storage: a
 *  per-viewer convenience). */
/** The share for a body whose width is not known; else SIDE_PANEL_PX. */
export const SIDE_SPLIT_DEFAULT = 0.4;
/** SIDE_PANEL_MIN_PX is the real floor; 400px of a very wide window is a small share. */
const SIDE_SPLIT_MIN = 0.1;
const SIDE_SPLIT_MAX = 0.75;
const SIDE_SPLIT_KEY = 'wmux.bots.sideSplit';

export function clampSideSplit(v: number): number {
  return Number.isFinite(v) ? Math.min(SIDE_SPLIT_MAX, Math.max(SIDE_SPLIT_MIN, v)) : SIDE_SPLIT_DEFAULT;
}

/** The panel never under 320px, the chat never under 360px (beside the 6px
 *  handle): the share a body `width` px wide can take, as bots.css draws
 *  it. Pure. */
export const SIDE_PANEL_MIN_PX = 320;
export const SIDE_CHAT_MIN_PX = 360;
export function fitSideSplit(v: number, width: number): number {
  const share = clampSideSplit(v);
  if (!(width > SIDE_PANEL_MIN_PX + SIDE_CHAT_MIN_PX + 6)) return share;
  return Math.min((width - SIDE_CHAT_MIN_PX - 6) / width, Math.max(SIDE_PANEL_MIN_PX / width, share));
}

/** The panel's width until the owner drags it (bots.css). */
export const SIDE_PANEL_PX = 400;

/** The share the owner dragged it to, or null. */
function readSideSplit(): number | null {
  try {
    const raw = window.localStorage.getItem(SIDE_SPLIT_KEY);
    return raw === null ? null : clampSideSplit(Number(raw));
  } catch {
    return null;
  }
}

const sideWidth = (split: number | null): React.CSSProperties => (split === null ? {} : { width: `${(split * 100).toFixed(2)}%` });

function writeSideSplit(v: number): void {
  try { window.localStorage.setItem(SIDE_SPLIT_KEY, String(v)); } catch { /* not kept: the default next time */ }
}

/** The seam between the chat and its side panel: drag it, or focus it and
 *  use the arrow keys, to share the width. A drag moves a guide line and
 *  applies the width once, on release, so the worker's terminal is resized
 *  once at its final size instead of on every pointer move (each resize
 *  makes the agent redraw). */
function SideSplitter({ areaRef, split, t, onChange }: {
  areaRef: React.RefObject<HTMLDivElement | null>;
  /** Null: not dragged yet. */
  split: number | null;
  t: T;
  onChange: (next: number, done: boolean) => void;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const width = () => areaRef.current?.getBoundingClientRect().width ?? 0;
  const share = () => split ?? (width() > 0 ? fitSideSplit(SIDE_PANEL_PX / width(), width()) : SIDE_SPLIT_DEFAULT);
  const at = (clientX: number) => {
    const box = areaRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return share();
    return fitSideSplit((box.right - clientX) / box.width, box.width);
  };
  return (
    <>
    {drag !== null && <div aria-hidden="true" data-bots-split-guide className="wmux-bots-split-guide" style={{ right: `${(drag * 100).toFixed(2)}%` }} />}
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('botsPage.chat.resizePanel')}
      aria-valuemin={Math.round(SIDE_SPLIT_MIN * 100)}
      aria-valuemax={Math.round(SIDE_SPLIT_MAX * 100)}
      aria-valuenow={Math.round(share() * 100)}
      tabIndex={0}
      data-bots-splitter
      className={`wmux-bots-splitter ${FOCUS_RING}`}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDrag(fitSideSplit(share(), width()));
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) setDrag(at(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) return;
        e.currentTarget.releasePointerCapture?.(e.pointerId);
        setDrag(null);
        onChange(at(e.clientX), true);
      }}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={(e) => {
        // The panel is on the right: the left arrow widens it.
        const step = e.key === 'ArrowLeft' ? 0.02 : e.key === 'ArrowRight' ? -0.02 : 0;
        if (!step) return;
        e.preventDefault();
        onChange(fitSideSplit(share() + step, width()), true);
      }}
    />
    </>
  );
}

/** A thread beside the chat: its root, how many replies, the replies as a
 *  timeline, and a composer that posts into the thread. The main timeline
 *  stays where it was. */
function BotsThreadPanel({ conversation, cards, workspaceId, threadId, at, ctx: parentCtx, waits, bots, api, readOnly, onClose, onSent, style }: {
  conversation: Conversation;
  /** The thread's cards (and those linking it), in order; the approve chip
   *  counts theirs. */
  cards: readonly RoomCardData[];
  workspaceId: string;
  threadId: ThreadId;
  /** The card a link led to: shown once it is read, in place of the end. */
  at?: string;
  ctx: RowCtx;
  waits: (card: RoomCardData) => boolean;
  bots: readonly FactoryBotRow[];
  api?: RoomsApi | null;
  readOnly: boolean;
  onClose: () => void;
  onSent: (cardId: string, to: SentTo[] | null) => void;
  /** The panel's width beside the chat (the splitter's). */
  style?: React.CSSProperties;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const onCard = (cardId: string): void => {
    const el = [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-room-card-id]') ?? [])].find((n) => n.dataset.roomCardId === cardId);
    if (el) el.scrollIntoView?.({ block: 'center' });
    else parentCtx.onCard?.(cardId);
  };
  const [prefill, setPrefill] = useState<React.ComponentProps<typeof BotsComposer>['prefill']>(undefined);
  // What a report here puts to its bot goes in this panel's own box.
  const report = parentCtx.report?.ask
    ? { ...parentCtx.report, ask: (text: string, botId?: string) => setPrefill({ text, nonce: Date.now(), added: true, ...(botId ? { to: botId } : {}) }) }
    : parentCtx.report;
  const ctx: RowCtx = { ...parentCtx, hideThread: threadId, onCard, ...(report ? { report } : {}) };
  const { t } = ctx;
  const label = threadLabel(threadId, t, ctx.taskTitle, ctx.requestTitle);
  const placed = placeReports(cards, { cards });
  const [root, ...replies] = placed.main;
  const rootItems = root ? buildTimeline([{ kind: 'card', card: root }], { waits, reports: placed.reports }) : [];
  const replyItems = buildTimeline(replies.map((card): RoomEntry => ({ kind: 'card', card })), { waits, reports: placed.reports });
  const lastId = cards[cards.length - 1]?.id ?? '';
  // Not while the window is hidden (see BotsChat's own pin): the pin missed
  // then is made when the window is shown again.
  const missedPin = useRef(false);
  const wanted = useRef(at ?? null);
  const isRead = useStore((s) => { const tl = s.roomTimelines[timelineKey(workspaceId, threadId)]; return !!tl && isTimelineLoaded(tl) && !tl.hasMore; });
  const wasRead = useRef(false);
  const newest = useRef(0);
  useEffect(() => {
    if (!at) return;
    const el = cardIn(scrollRef.current, at);
    // Read again from its first page, it may be gone for a moment.
    if (!el) wanted.current = at;
    else if (wanted.current) {
      wanted.current = null;
      showLinked(el);
    }
  }, [cards.length, lastId]);
  useEffect(() => {
    const el = scrollRef.current;
    const last = cards[cards.length - 1]?.seq ?? 0;
    const added = wasRead.current && last > newest.current;
    newest.current = Math.max(newest.current, last);
    // One opened at a card stays there while the rest of it is read; then a new
    // card leads to the end as in any other.
    if (!el || (at && !added)) return;
    if (document.visibilityState === 'hidden') missedPin.current = true;
    else el.scrollTop = el.scrollHeight;
  }, [lastId]);
  useEffect(() => { wasRead.current = isRead; }, [isRead, lastId]);
  useEffect(() => {
    const onVisible = () => {
      const el = scrollRef.current;
      if (!el || !missedPin.current || document.visibilityState === 'hidden') return;
      missedPin.current = false;
      el.scrollTop = el.scrollHeight;
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  return (
    <aside className="wmux-bots-side wmux-bots-look" data-bots-thread-panel={threadId} aria-label={t('botsPage.chat.threadPanel', { name: label })} style={style}>
      <div className="wmux-bots-worker-head">
        <span className={`min-w-0 flex-1 truncate text-[13px] font-[var(--title-weight,500)] text-[var(--text-main)] ${isRefThread(threadId) ? 'font-mono' : ''}`}>{label}</span>
        <RoundButton label={t('botsPage.chat.closeThread')} data-bots-thread-close onClick={onClose}><IconX size={16} /></RoundButton>
      </div>
      <div ref={scrollRef} className="wmux-bots-side-scroll" role="log" aria-label={label}>
        <TimelineView items={rootItems} ctx={ctx} group={conversation.kind === 'room'} />
        <p className="wmux-bots-side-count" data-bots-thread-count={replies.length}>
          {replies.length === 1 ? t('botsPage.chat.replyCountOne') : t('botsPage.chat.replyCount', { count: replies.length })}
        </p>
        <TimelineView items={replyItems} ctx={ctx} group={conversation.kind === 'room'} />
      </div>
      <div className="wmux-bots-composer">
        <BotsComposer
          conversation={conversation}
          threadId={threadId}
          workspaceId={workspaceId}
          bots={bots}
          placeholder={t('botsPage.chat.replyPlaceholder')}
          t={t}
          api={api}
          onSent={onSent}
          readOnly={readOnly}
          cards={cards}
          prefill={prefill}
        />
      </div>
    </aside>
  );
}

/** A message older than what the chat has loaded, which a link led to, with
 *  those around it in its thread (main's ROOM_MESSAGE). To read only. */
function BotsMessagePanel({ found, ctx: parentCtx, group, onClose, style }: {
  found: LinkedMessage;
  ctx: RowCtx;
  group: boolean;
  onClose: () => void;
  style?: React.CSSProperties;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { t } = parentCtx;
  const ctx: RowCtx = { ...parentCtx, readOnly: true, hideThread: found.threadId, jobPort: undefined, resume: undefined, apply: undefined, report: undefined, items: undefined, work: undefined };
  const items = buildTimeline(found.cards.map((card): RoomEntry => ({ kind: 'card', card })), { waits: () => false });
  const at = found.cards.find((c) => c.id === found.cardId)?.at ?? 0;
  const label = t('botsPage.chat.earlierMessage');
  useEffect(() => {
    const el = cardIn(scrollRef.current, found.cardId);
    if (el) showLinked(el);
  }, []);
  return (
    <aside className="wmux-bots-side wmux-bots-look" data-bots-message-panel={found.cardId} aria-label={label} style={style}>
      <div className="wmux-bots-worker-head">
        <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--text-main)]"><span className="font-[var(--title-weight,500)]">{label}</span><span className="text-[var(--text-muted)]">{` · ${fullTime(at)}`}</span></span>
        <RoundButton label={t('botsPage.chat.closeMessage')} data-bots-message-close onClick={onClose}><IconX size={16} /></RoundButton>
      </div>
      <div ref={scrollRef} className="wmux-bots-side-scroll" role="log" aria-label={label}>
        <TimelineView items={items} ctx={ctx} group={group} />
      </div>
    </aside>
  );
}

/** Sign in again for a bot's account (the Bots page's Fix does the same):
 *  a terminal tab the page steps aside to, or the reason it did not open. */
async function signIn(botId: string, t: T): Promise<void> {
  const st = useStore.getState();
  try {
    await window.electronAPI?.factory?.factoryEngineLogin?.({ botId });
    st.pushToast({ message: t('botsPage.onboarding.loginOpened'), level: 'info' });
    showWorkspaces(st);
  } catch (err) {
    st.pushToast({ message: err instanceof Error ? err.message : String(err), level: 'error' });
  }
}

/** What wmux itself says in a chat (a refusal, a gate's result, a task's end,
 *  an error, a bot held back): one plain sentence, at most one button, and
 *  Details for the rest: the full text and its evidence. With nothing to
 *  press it is a centred muted line; with a button it stands where a message
 *  does. An app's answer is a card named for the app, its text whole. */
function SystemLine({ card, t, onThread, now, botNames = [], taskTitle, requestTitle, hideThread, onResume, onApply, onCard, readOnly }: { card: RoomCardData; t: T; onThread: (id: ThreadId) => void; now?: number; botNames?: readonly string[]; taskTitle?: TaskTitleOf; requestTitle?: RequestTitleOf; hideThread?: ThreadId; onResume?: () => Promise<void>; onApply?: () => Promise<FactoryTaskApplyResult>; /** Leads to a card of the chat. */ onCard?: (cardId: string) => void; readOnly?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [applied, setApplied] = useState<FactoryTaskApplyResult | null>(null);
  // A memory tidy-up's line opens its review (BotMemoryTidy.tsx).
  const tidyBot = card.actor.kind === 'system' && card.notice?.code === 'memory.tidied' && !readOnly ? dmThreadBot(card.threadId) : null;
  // A bot whose sign-in ran out: Sign in opens it for that bot's account.
  const signInBot = card.actor.kind === 'system' && card.notice?.code === 'bot.signedOut' && !readOnly && typeof card.refs?.botId === 'string' ? card.refs.botId : null;
  // A skill too long for a card opens in a window of its own.
  const skillPort = card.actor.kind === 'system' && card.notice?.code === 'skill.toRead' && card.state !== 'resolved' && !readOnly ? skillWindowPort() : null;
  const skillReview = skillPort && typeof card.notice?.args?.review === 'string' ? card.notice.args.review : null;
  // What the night proposes to remember opens its own (BotMemoryDigest.tsx).
  const digest = card.notice?.code === 'memory.digest' && skillToReadBot(card) !== null && !readOnly;
  const [reviewing, setReviewing] = useState(false);
  // An app being looked up: its line has Stop, and goes once the answer is there.
  const looking = card.actor.kind === 'system' && card.notice?.code === 'app.looking';
  // The line under a bot's first answer from an app leads to where it is taken away.
  const appAccess = card.actor.kind === 'system' && card.notice?.code === 'app.first' && !readOnly;
  const { title, body } = ownerCardText(card, botNames, undefined, t);
  const word = card.kind === 'refusal' || card.kind === 'budget' ? kindLabel(card.kind, t) : null;
  const chip = !isConversationThread(card.threadId) && card.threadId !== hideThread;
  const threadChip = chip && <ThreadChip threadId={card.threadId} t={t} onPick={onThread} taskTitle={taskTitle} requestTitle={requestTitle} />;
  const row = { 'data-room-card-id': card.id, 'data-bots-bubble': 'system', 'data-card-kind': card.kind };
  if (isAppText(card)) {
    return (
      <div className="wmux-bots-msg" {...row}>
        <div className="wmux-bots-group" title={fullTime(card.at)}>
          <div className="wmux-bots-group-head">
            <span className="min-w-0 break-words">{title}</span>
            <span className="shrink-0 font-normal tabular-nums text-[var(--text-muted)]">{clockTime(card.at)}</span>
          </div>
          {body && <div data-card-body className="wmux-bots-app-text wmux-bots-prose">{renderBrainMarkdown(body, { links: true, richCode: true, strictEmphasis: true })}</div>}
          {threadChip}
        </div>
      </div>
    );
  }
  const line = noticeLine(card, t, now);
  // Why something was refused or did not run is half of the sentence.
  const missed = isNotStartedCard(card) || card.notice?.code === APP_ROUTINE_FAILED;
  const reason = !line && (card.kind === 'refusal' || missed) && body.length <= NOTICE_REASON_CHARS && !body.includes('\n') ? body : '';
  // Its own line stands for the whole text, which stays whole here.
  const rest = line ? [title, body].filter(Boolean).join('\n\n') : reason ? '' : body;
  const rerun = isRerunCard(card);
  const signInOver = isSignInOver(card) && !readOnly && card.state !== 'resolved';
  const pressed = !!onResume || !!onApply || !!signInBot || !!skillReview || digest || (looking && !readOnly);
  const asMessage = pressed || rerun || missed || signInOver;
  const details = rest && (
    <button type="button" data-card-more aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className={`wmux-bots-more ${FOCUS_RING}`}>
      {expanded ? t('room.showLess') : t('botsPage.chat.details')}
    </button>
  );
  const sentence = (
    <>
      {asMessage && <span className="sr-only">{`${t('room.actor.system')}: `}</span>}
      {word && <span className={card.kind === 'refusal' ? 'text-[var(--accent-red)]' : 'text-[var(--accent-yellow)]'}>{`${word} `}</span>}
      <span data-bots-notice>{line ?? title}</span>
      {appAccess && (
        <>
          {' '}
          <button type="button" data-bots-app-access onClick={openConnectors} className={`underline underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}>
            {t('botsPage.chat.appAccess')}
          </button>
        </>
      )}
      {card.notice?.code === 'approval.onCard' && card.replyTo && onCard && (
        <>
          {' '}
          <button type="button" data-bots-to-card={card.replyTo} onClick={() => onCard(card.replyTo as string)} className={`underline underline-offset-2 hover:text-[var(--text-main)] ${FOCUS_RING}`}>
            {t('botsPage.chat.toCard')}
          </button>
        </>
      )}
      {!asMessage && <span className="whitespace-nowrap tabular-nums" title={fullTime(card.at)}>{` · ${clockTime(card.at)}`}</span>}
      {tidyBot && <>{' '}<button type="button" data-bots-tidy-review onClick={() => setReviewing(true)} className={`wmux-bots-more ${FOCUS_RING}`}>{t('bots.memoryTidy.review')}</button></>}
      {details && <>{' '}{details}</>}
    </>
  );
  const under = (
    <>
      {reason && <div data-card-body className="break-words">{renderBrainMarkdown(reason, { links: true, richCode: true, strictEmphasis: true })}</div>}
      {expanded && rest && (
        <div data-card-body className="wmux-bots-notice-rest">{renderBrainMarkdown(rest, { links: true, richCode: true, strictEmphasis: true })}</div>
      )}
    </>
  );
  const actions = (
    <>
      {pressed && (
        <div className="flex flex-wrap items-center gap-2">
          {looking && !readOnly && (
            <Button size="sm" variant="secondary" data-bots-card-stop-look onClick={() => { void stopAppLook(card); }}>
              {t('botsPage.chat.stopTurn')}
            </Button>
          )}
          {signInBot && (
            <Button size="sm" variant="secondary" data-bots-card-signin onClick={() => { void signIn(signInBot, t); }}>
              {t('room.signIn')}
            </Button>
          )}
          {skillReview && (
            <Button size="sm" variant="secondary" data-bots-card-read-skill aria-haspopup="dialog" onClick={() => setReviewing(true)}>
              {t('bots.skillWindow.openToRead')}
            </Button>
          )}
          {digest && (
            <Button size="sm" variant="secondary" data-bots-card-digest aria-haspopup="dialog" onClick={() => setReviewing(true)}>
              {t('bots.memoryDigest.open')}
            </Button>
          )}
          {onApply && <ApplyButton run={onApply} t={t} onResult={setApplied} />}
          {onResume && (
            <Button
              size="sm"
              variant="secondary"
              data-bots-card-resume
              disabled={resuming}
              onClick={() => {
                setResuming(true);
                void onResume().finally(() => setResuming(false));
              }}
            >
              {t('botsPage.worker.resume')}
            </Button>
          )}
        </div>
      )}
      {applied && <ApplyResultLine result={applied} t={t} />}
      <div className="flex flex-wrap items-start gap-x-2">
        {signInOver && <AppRequestAnswers card={card} t={t} />}
        <RoutineRunAgain card={card} t={t} readOnly={readOnly} />
      </div>
      <RunInNewConversation card={card} t={t} readOnly={readOnly} />
      {reviewing && skillReview && skillPort && <SkillWindow req={{ kind: 'review', id: skillReview }} port={skillPort} t={t} onClose={() => setReviewing(false)} />}
      {reviewing && digest && <BotMemoryDigest t={t} onClose={() => setReviewing(false)} />}
    </>
  );
  if (!asMessage) {
    return (
      <div className="wmux-bots-row wmux-bots-row-system" {...row}>
        <div className="wmux-bots-system">
          {sentence}
          {under}
          {threadChip && <div className="mt-1">{threadChip}</div>}
          {reviewing && tidyBot && <TidyReviewFromChat botId={tidyBot} t={t} onClose={() => setReviewing(false)} />}
        </div>
      </div>
    );
  }
  return (
    <div className="wmux-bots-msg" {...row}>
      <div className="wmux-bots-msg-main">
        <div className="wmux-bots-bubble wmux-bots-notice" title={fullTime(card.at)}>
          {sentence}
          {under}
        </div>
        <div className="wmux-bots-notice-act">{actions}</div>
        {threadChip}
      </div>
    </div>
  );
}

/** Apply to my checkout: a secondary button that writes the task's changes
 *  into the bot's repository folder, unstaged (main/factory/taskApply.ts);
 *  its outcome goes to `onResult`. */
function ApplyButton({ run, t, onResult }: { run: () => Promise<FactoryTaskApplyResult>; t: T; onResult: (r: FactoryTaskApplyResult) => void }) {
  const [applying, setApplying] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      data-bots-card-apply
      disabled={applying}
      onClick={() => {
        setApplying(true);
        void run()
          .then(onResult, (err: unknown) => onResult({ ok: false, code: 'git_failed', message: String(err) }))
          .finally(() => setApplying(false));
      }}
    >
      {t('botsPage.apply.action')}
    </Button>
  );
}

/** At most this many paths are named in an Apply's result line. */
const APPLY_NAMED_MAX = 6;

/** Paths as one list in the reader's language: the first few, then "and N more". */
function applyPathList(paths: readonly string[], t: T): string {
  const named = paths.slice(0, APPLY_NAMED_MAX).join(', ');
  return paths.length > APPLY_NAMED_MAX ? `${named} ${t('botsPage.apply.more', { count: paths.length - APPLY_NAMED_MAX })}` : named;
}

/** An Apply's outcome in the reader's language: the files written and how
 *  to undo them, or why nothing was written. Pure. */
export function applyResultText(r: FactoryTaskApplyResult, t: T): string {
  if (r.ok) {
    const files = [
      ...r.changed,
      ...r.created.map((path) => t('botsPage.apply.fileNew', { path })),
      ...r.removed.map((path) => t('botsPage.apply.fileRemoved', { path })),
    ];
    return `${t('botsPage.apply.done', { files: applyPathList(files, t) })} ${t(r.created.length > 0 ? 'botsPage.apply.undoNew' : 'botsPage.apply.undo')}`;
  }
  switch (r.code) {
    case 'dirty': return t('botsPage.apply.dirty', { files: applyPathList(r.paths ?? [], t) });
    case 'merge_in_progress': return t('botsPage.apply.mergeInProgress');
    case 'diverged': return t('botsPage.apply.diverged');
    case 'filtered': return t('botsPage.apply.filtered', { files: applyPathList(r.paths ?? [], t) });
    case 'no_repo': return t('botsPage.apply.noRepo');
    default: return t('botsPage.apply.refused', { message: r.message });
  }
}

/** A work card's Resume and Apply, and the Apply's outcome under them. */
function WorkActions({ apply, resume, t }: { apply?: () => Promise<FactoryTaskApplyResult>; resume?: () => Promise<void>; t: T }) {
  const [applied, setApplied] = useState<FactoryTaskApplyResult | null>(null);
  const [resuming, setResuming] = useState(false);
  return (
    <div className="mt-1.5 flex flex-col items-start gap-0.5" data-bots-work-actions>
      <div className="flex items-center gap-2">
        {resume && (
          <Button
            size="sm"
            variant="secondary"
            data-bots-card-resume
            disabled={resuming}
            onClick={() => {
              setResuming(true);
              void resume().finally(() => setResuming(false));
            }}
          >
            {t('botsPage.worker.resume')}
          </Button>
        )}
        {apply && <ApplyButton run={apply} t={t} onResult={setApplied} />}
      </div>
      {applied && <ApplyResultLine result={applied} t={t} />}
    </div>
  );
}

/** The line under an Apply: what it wrote (muted), or why it did not (red). */
function ApplyResultLine({ result, t }: { result: FactoryTaskApplyResult; t: T }) {
  return (
    <div data-bots-apply-result={result.ok ? 'ok' : result.code} role="status" className={`mt-0.5 text-left text-[12px] leading-relaxed break-words ${result.ok ? 'text-[var(--text-sub)]' : 'text-[var(--accent-red)]'}`}>
      {applyResultText(result, t)}
    </div>
  );
}

function workerState(worker: BotWorker): string {
  if (worker.firstQuestion) return 'botsPage.worker.firstQuestion';
  if (worker.needsInput) return 'botsPage.worker.needsInput';
  return worker.waiting ? 'botsPage.worker.waiting' : 'botsPage.worker.running';
}

/** What the worker panel's header says for the shown workspace: a live
 *  worker's name and state (needs-you text while it waits), else its row in
 *  the list's tree (in review, done, failed or cancelled, with its folder
 *  note, and whether it can resume), else a task's rail state, else its
 *  workspace's name with no state. `stopTaskId`: a live worker whose task
 *  is still open (its row's), which Stop worker stops; `taskId`: the shown
 *  row's task, whatever its state. */
function workerPanelView(workspaceId: string, workers: readonly BotWorker[], tree: readonly BotTreeRow[], tasks: readonly BotTaskView[], t: T): { name: string; state: string | null; attention: boolean; resumeTaskId?: string; stopTaskId?: string; taskId?: string } {
  const live = workers.find((w) => w.workspaceId === workspaceId);
  const row = tree.find((r) => r.workspaceId === workspaceId);
  const taskId = row?.taskId ?? live?.taskId;
  if (live) return { name: live.name, state: t(workerState(live)), attention: live.waiting, ...(taskId ? { taskId } : {}), ...(row?.stoppable && row.taskId ? { stopTaskId: row.taskId } : {}) };
  if (row) return { name: row.title, state: treeRowLabel(row, t), attention: row.state === 'needsYou', ...(taskId ? { taskId } : {}), ...(row.resumable && row.taskId ? { resumeTaskId: row.taskId } : {}) };
  const task = tasks.find((x) => (x.workerWorkspaceId ?? x.taskWorkspaceId) === workspaceId);
  if (task) return { name: task.title, state: taskRailState(task, t), attention: false };
  const ws = useStore.getState().workspaces.find((w) => w.id === workspaceId);
  return { name: displayWorkspaceName(ws?.name ?? '', true), state: null, attention: false };
}

/** What the owner wrote of `text`: the drafted suggestions left out. */
function withoutSuggested(text: string, suggested: readonly string[]): string {
  return suggested.reduce((words, s) => words.replace(s, () => ''), text);
}

/** Words were added to the message `sent` while it was sending. */
function addedTo(sent: string, now: string): boolean {
  return !!sent.trim() && now !== sent && now.includes(sent.trim());
}

function BotsComposer({ conversation, threadId, workspaceId: workspaceOverride, bots, placeholder, shown = placeholder, t, api, onSent, readOnly, cards = [], prefill, onDraftGone }: {
  conversation: Conversation;
  threadId: ThreadId;
  /** The room to post in when it is not the conversation's (a thread a 1:1
   *  holds from another room). */
  workspaceId?: string;
  /** Text to put in the box (a suggested first message); a new nonce puts
   *  it in again. `suggested`: a look's suggestion (Start), shown with a line
   *  while its words are in the box. */
  prefill?: { text: string; nonce: number; suggested?: true; /** Added after what is typed already, which it never replaces. */ added?: true; /** The bot it goes to, in a group. */ to?: string };
  /** A suggestion's drafted words left the box: `sent` in a message that
   *  went, else cleared, retyped or the box closed. */
  onDraftGone?: (sent: boolean) => void;
  /** The cards the conversation shows (the approve chip counts theirs). */
  cards?: readonly RoomCardData[];
  bots: readonly FactoryBotRow[];
  /** The box's name, to whom included; `shown`: what stands in it. */
  placeholder: string;
  shown?: string;
  t: T;
  api?: RoomsApi | null;
  onSent: (cardId: string, sent: SentTo[] | null) => void;
  /** The bots are paused: nothing is sent. */
  readOnly?: boolean;
}) {
  const [text, setText] = useState(() => keptDraft(threadId));
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Photos staged for the next message (BotsPhotos.tsx): local paths main
  // copies into the room when the message is sent.
  const [photos, setPhotos] = useState<ChatAttachment[]>(() => keptPhotos(threadId));
  // On their way into the bot's folder: a message sent meanwhile goes without.
  const [moving, setMoving] = useState<readonly string[]>(() => movingPhotos(threadId));
  const sendable = useMemo(() => photos.filter((p) => !moving.includes(p.path)), [photos, moving]);
  const photosNow = useRef(photos);
  photosNow.current = photos;
  const failedPost = useRef<FailedPost | null>(keptFailedPost(threadId));
  const textNow = useRef(text);
  const workspaceId = workspaceOverride ?? conversation.workspaceId;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Grown past its first line: a rounder container, not a pill (bots.css).
  useLayoutEffect(() => {
    inputRef.current?.toggleAttribute('data-grown', inputRef.current.clientHeight > 40);
  }, [text]);
  // The drafted suggestions still in the box (BotLookAround.tsx).
  const [suggested, setSuggested] = useState<readonly string[]>([]);
  const picks = useMentionPicks(bots, workspaceId);
  const picksNow = useRef(picks);
  picksNow.current = picks;
  const draftGone = useRef(onDraftGone);
  draftGone.current = onDraftGone;
  const suggestedNow = useRef<readonly string[]>([]);
  suggestedNow.current = suggested;
  useEffect(() => {
    if (!prefill) return;
    // A suggestion joins what the owner already typed; a first-message
    // chip replaces it (and the drafts it replaces are gone).
    const typed = textNow.current.trimEnd();
    const next = prefill.added && typed.endsWith(prefill.text.trimEnd()) ? typed
      : (prefill.suggested || prefill.added) && typed.trim() ? `${typed}\n\n${prefill.text}` : prefill.text;
    if (!prefill.suggested && !prefill.added && suggestedNow.current.length > 0) draftGone.current?.(false);
    textNow.current = next;
    setText(next);
    if (!prefill.added) setSuggested(prefill.suggested ? [...suggestedNow.current, prefill.text] : []);
    if (prefill.to && !picksNow.current.picked.includes(prefill.to)) picksNow.current.toggle(prefill.to);
    inputRef.current?.focus();
  }, [prefill]);
  useEffect(() => {
    if (suggested.length === 0 || suggested.some((d) => draftStillSuggested(d, text))) return;
    setSuggested([]);
    draftGone.current?.(false);
  }, [suggested, text]);
  // The box closes (another chat, the settings) with a draft in it.
  useEffect(() => () => { if (suggestedNow.current.length > 0) draftGone.current?.(false); }, []);
  // A 1:1's typed words wait for the chat to open again (botsDrafts.ts): not
  // a message being sent, nor a suggestion, which is offered again.
  const sending = useRef<{ text: string; paths: readonly string[] } | null>(null);
  const closed = useRef(false);
  const [cameBack, setCameBack] = useState(0);
  useEffect(() => {
    closed.current = false;
    if (takeDraftFocus(threadId)) {
      pendingCaret.current = textNow.current.length;
      inputRef.current?.focus();
    }
    const closeBox = openDraftBox(threadId, (gone) => {
      setMoving(movingPhotos(threadId));
      if (gone?.length) setPhotos((current) => current.filter((p) => !gone.includes(p.path)));
      setCameBack((n) => n + 1);
    });
    return () => {
      closed.current = true;
      closeBox();
      const out = sending.current;
      const left = textNow.current === out?.text ? '' : textNow.current;
      // Photos being sent stay with their message, or with its edited words.
      const kept = out && !addedTo(out.text, textNow.current) ? photosNow.current.filter((p) => !out.paths.includes(p.path)) : photosNow.current;
      keepDraft(threadId, withoutSuggested(left, suggestedNow.current), failedPost.current, kept);
    };
  }, [threadId]);
  // A message that did not go after its chat closed comes back, photos
  // included, once the box is empty and nothing is being sent, with the line
  // that says it failed.
  useEffect(() => {
    if (textNow.current || photos.length > 0 || inFlight) return;
    const back = takeReturned(threadId);
    if (!back) return;
    failedPost.current = back.post;
    textNow.current = back.text;
    setText(back.text);
    setPhotos(back.photos);
    setError(t('room.composer.failed'));
  }, [text, photos, inFlight, cameBack, threadId]);
  // The pending approval requests whose cards this conversation shows now,
  // whatever thread a card sits in (a 1:1: this bot's, in any room; a view
  // narrowed to a thread shows that thread's cards and those linking it).
  const { list: approvals } = useApprovals();
  const scopeBot = conversation.kind === 'bot' ? conversation.row.bot.id : undefined;
  const pendingForApproval = useMemo(() => (readOnly ? [] : pendingForChip(approvals, cards, scopeBot ? { botId: scopeBot } : { workspaceId })),
    [approvals, cards, readOnly, scopeBot, workspaceId]);
  // A group's bots that can take a message (oldest first).
  const roomCandidates = useMemo(() => (conversation.kind === 'room' ? conversation.bots.filter((r) => r.bot.enabled) : []), [conversation]);
  // The group's coordinator, which an unpicked message goes to alone (main's
  // rule, humanMessage.ts).
  const lead = useMemo(() => roomLead(roomCandidates), [roomCandidates]);
  // A group message goes to the bots picked and every group bot named by an
  // `@Name` anywhere in the text (main reads the field, never the text).
  const typed = useMemo(() => textMentions(text, roomCandidates, bots.filter((r) => r.bot.enabled)), [text, roomCandidates, bots]);
  const picked: string[] = useMemo(
    () => (conversation.kind === 'bot' ? [conversation.row.bot.id] : [...new Set([...picks.picked, ...typed])].filter((id) => roomCandidates.some((r) => r.bot.id === id))),
    [conversation, picks.picked, typed, roomCandidates],
  );
  // Nobody picked: no mentions, in the group's own thread or one it
  // started. Main settles who gets it (humanMessage.ts): the group's
  // coordinator with any bot waiting on the owner in that thread, else
  // every bot of the group.
  const mentions: string[] = picked;
  // A group with no bot on takes no message (main would read a thread's
  // unaddressed reply as the whole workspace's).
  const refusal = readOnly ? t('botsPage.pausedComposer')
    : conversation.kind === 'bot' ? oneToOneRefusal(conversation.row, t)
      : roomCandidates.length === 0 ? t('botsPage.group.noneOn') : null;

  // `t` reads the store's language: callbacks and memos keyed on it also
  // key on the locale, so they re-word after a language change.
  const locale = useStore((s) => s.locale);
  const submit = useCallback(async (e?: FormEvent) => {
    e?.preventDefault();
    if (inFlight || refusal) return;
    const bridge = api === undefined ? roomsApi() : api;
    const submitted = text;
    const paths = sendable.map((p) => p.path);
    const key = JSON.stringify([workspaceId, threadId, text, mentions, paths]);
    const clientPostId = failedPost.current?.key === key ? failedPost.current.clientPostId : newClientPostId();
    const params = paths.length > 0
      ? photoPostParams({ workspaceId, threadId, text, mentions, clientPostId, paths })
      : roomPostParams({ workspaceId, threadId, text, mentions, clientPostId });
    if (!params) return;
    if (!bridge) {
      setError(t('room.composer.unavailable'));
      return;
    }
    setInFlight(true);
    setError(null);
    sending.current = { text: submitted, paths };
    const offered = suggestedNow.current;
    let went = false;
    // Main posted it but a bot could not take it: only the same message,
    // whole, is a retry.
    let posted = false;
    try {
      const r = await bridge.post(conversation.kind === 'bot' && asksToLearn(submitted, t) ? { ...params, learn: true } : params);
      went = r.ok;
      posted = !r.ok && r.code === 'queue_full';
      failedPost.current = r.ok ? null : { key, clientPostId };
      if (r.ok) {
        if (textNow.current === submitted) {
          textNow.current = '';
          setText('');
          picks.reset();
        }
        // The drafted suggestions went in this message (even if the box was
        // edited while it was sending).
        if (suggestedNow.current.some((d) => draftStillSuggested(d, submitted))) {
          setSuggested([]);
          draftGone.current?.(true);
        }
        // The photos this message took leave the draft; one added while it
        // was sending stays for the next message.
        setPhotos((current) => current.filter((p) => !paths.includes(p.path)));
        if (closed.current && paths.length > 0) keepDraft(threadId, keptDraft(threadId), keptFailedPost(threadId), keptPhotos(threadId).filter((p) => !paths.includes(p.path)));
        onSent(r.card.id, sentFrom(r));
      } else if (r.code === 'attachment' && 'reason' in r) {
        setError(t(`room.attach.${r.reason}`, { count: ROOM_PHOTO_LIMIT }));
      } else {
        setError(r.message || t('room.composer.failed'));
      }
    } catch (err) {
      failedPost.current = { key, clientPostId };
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = null;
      // Words added to it while it was sending: kept as edited, not twice.
      if (closed.current && !went && !addedTo(submitted, textNow.current)) returnMessage(threadId, { text: posted ? submitted : withoutSuggested(submitted, offered), photos: sendable, post: failedPost.current });
      setInFlight(false);
    }
  }, [api, inFlight, refusal, text, sendable, workspaceId, threadId, mentions, picks, t, locale, onSent]);

  // Photos: from the picker, a paste or a drop on the window; PNG and JPEG,
  // at most ROOM_PHOTO_LIMIT; a refused one says why in the status line.
  const addPhotos = useCallback(async (paths: readonly string[]) => {
    if (refusal) return;
    const preview = window.electronAPI?.chat?.attachment;
    for (const path of paths) {
      const name = path.split(/[\\/]/).pop() || path;
      if (!isRoomPhotoPath(path)) { setError(t('room.attach.type', { name })); continue; }
      const result = preview ? await preview({ path }).catch(() => null) : null;
      if (result && !result.ok) { setError(t(result.reason === 'size' ? 'room.attach.size' : 'room.attach.missing', { name })); continue; }
      let full = false;
      setPhotos((current) => {
        if (current.some((p) => p.path === path)) return current;
        if (current.length >= ROOM_PHOTO_LIMIT) { full = true; return current; }
        return [...current, { path, name, thumbnail: result?.ok ? result.thumbnail : '' }];
      });
      if (full) setError(t('room.attach.count', { count: ROOM_PHOTO_LIMIT }));
      else setError(null);
    }
    inputRef.current?.focus();
  }, [refusal, t]);
  // In a bot's 1:1, dropped files go into its work folder. Photos alone go on
  // the message, as many as it takes; beside them, Put in its folder.
  const folderBot = !refusal && conversation.kind === 'bot' && conversation.row.bot.engine.kind === 'claude-sdk' && getBotWorkFolderPort().available ? conversation.row.bot : null;
  const takeDrop = (paths: string[], registerDrop?: () => Promise<string | null>): void => {
    const forMessage = paths.every(isRoomPhotoPath) && photos.length + paths.length <= ROOM_PHOTO_LIMIT;
    if (!folderBot || !registerDrop || forMessage) { void addPhotos(paths); return; }
    void putDrop(folderBot.id, folderBot.name, registerDrop, t).then((said) => { if (said) useStore.getState().pushToast(said); });
  };
  const photosToFolder = async (): Promise<void> => {
    const put = getBotWorkFolderPort().putPhotos;
    if (!folderBot || !put || moving.length > 0) return;
    const paths = photos.map((p) => p.path);
    photosSetOut(threadId, paths);
    const r = await put({ botId: folderBot.id, paths }).catch(() => null);
    // Those that went are in its folder now, whatever chat is open; one that
    // did not stays on the message.
    photosArrived(threadId, r?.ok ? paths.filter((_, i) => !r.refused.some((f) => f.at === i)) : []);
    const said = putSaid(r, folderBot.name, t);
    if (said) useStore.getState().pushToast(said);
  };
  const takeDropRef = useRef(takeDrop);
  takeDropRef.current = takeDrop;
  useEffect(() => (readOnly ? undefined : registerBotsDropTarget((paths, registerDrop) => takeDropRef.current(paths, registerDrop))), [readOnly]);
  const pickPhotos = useCallback(async () => {
    const bridge = api === undefined ? roomsApi() : api;
    const picked = await bridge?.pickAttachments?.().catch(() => null);
    if (Array.isArray(picked) && picked.length > 0) await addPhotos(picked);
  }, [api, addPhotos]);
  const pastePhoto = useCallback(async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = e.clipboardData;
    // A mixed clipboard (a browser copy carries text and a picture) pastes its text.
    if (data.getData('text/plain') || ![...data.files].some((f) => f.type.startsWith('image/'))) return;
    e.preventDefault();
    const path = await window.clipboardAPI?.readImage?.().catch(() => null);
    if (path) await addPhotos([path]);
    else setError(t('room.attach.missing'));
  }, [addPhotos, t]);

  // `@` suggestions: typing `@` and the start of a name in a room lists the
  // room's bots that match; Enter or Tab (or a click) puts `@Name ` in its
  // place, the arrows move, Escape closes. Focus stays in the box.
  const [caret, setCaret] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const query = conversation.kind === 'room' && !readOnly ? mentionQuery(text, caret) : null;
  const suggestions = query && query.at !== dismissedAt ? mentionSuggestions(roomCandidates, query.query) : [];
  const suggesting = suggestions.length > 0;
  const activeIndex = Math.min(active, Math.max(0, suggestions.length - 1));
  useEffect(() => { setActive(0); }, [query?.at, query?.query]);
  useEffect(() => {
    const el = inputRef.current;
    if (pendingCaret.current === null || !el) return;
    el.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [text]);
  const insertMention = (row: FactoryBotRow) => {
    if (!query) return;
    const name = `@${row.bot.name.trim()} `;
    // The rest of the word the caret is in is replaced too ("@Ad|a" → "@Ada ").
    const rest = text.slice(caret).replace(/^[^\s@]*\s?/u, '');
    const next = text.slice(0, query.at) + name + rest;
    const at = query.at + name.length;
    pendingCaret.current = at;
    textNow.current = next;
    setText(next);
    setCaret(at);
    picks.onText(next);
    inputRef.current?.focus();
  };
  const listId = `bots-mention-list-${workspaceId}-${threadId}`;
  // Dictated text goes in at the caret (over a selection), for the owner to
  // edit; it is never sent by itself.
  const insertDictation = (value: string) => {
    const el = inputRef.current;
    const current = textNow.current;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? start;
    const next = spliceAtCaret(current.slice(0, start) + current.slice(end), start, value);
    pendingCaret.current = next.caret;
    textNow.current = next.text;
    setText(next.text);
    setCaret(next.caret);
    if (conversation.kind === 'room') picks.onText(next.text);
    el?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Never while the IME composes (a Korean syllable is still being built).
    if (e.nativeEvent.isComposing) return;
    if (suggesting) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = suggestions.length;
        setActive((activeIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        insertMention(suggestions[activeIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (query) setDismissedAt(query.at);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void submit();
      return;
    }
    // Backspace at the very start takes the last photo off.
    if (e.key === 'Backspace' && photos.length > 0 && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
      e.preventDefault();
      setPhotos((current) => current.slice(0, -1));
    }
  };
  const line = error ?? refusal ?? (conversation.kind === 'bot' && !isConversationThread(threadId) ? pausedHint(conversation.row, t) : null);
  // "+": photos, what to put in the box (a suggested message), or (in a room)
  // a bot to address. It closes on a pick, Escape or a press outside it.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const plusRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !plusRef.current?.contains(target)) setMenuOpen(false);
    };
    const items = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    // Opening moves focus to the first item; arrows, Home and End move
    // between them; Escape and Tab close it.
    items()[0]?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenuOpen(false);
        plusRef.current?.focus();
        return;
      }
      if (e.key === 'Tab') {
        setMenuOpen(false);
        return;
      }
      const list = items();
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === 'ArrowDown' ? (at + 1) % list.length
        : e.key === 'ArrowUp' ? (at - 1 + list.length) % list.length
          : e.key === 'Home' ? 0
            : e.key === 'End' ? list.length - 1 : -1;
      if (next < 0 || list.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      list[next].focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [menuOpen]);
  const putText = (value: string) => {
    textNow.current = value;
    setText(value);
    setMenuOpen(false);
    inputRef.current?.focus();
  };
  return (
    <div className="wmux-bots-composer-wrap">
      <ApprovePendingChip pending={pendingForApproval} t={t} />
      {suggesting && !menuOpen && (
        <Popover id={listId} role="listbox" data-bots-mention-list aria-label={t('botsPage.chat.mentionList')} className="wmux-bots-composer-menu">
          {suggestions.map((row, i) => (
            <div
              key={row.bot.id}
              id={`${listId}-${row.bot.id}`}
              role="option"
              aria-selected={i === activeIndex}
              data-bots-mention-option={row.bot.id}
              className="ui-section-row w-full cursor-default text-left text-[13px]"
              // Keeps the caret in the box: the press never takes focus.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertMention(row)}
            >
              <BotAvatar bot={row.bot} size={20} />
              <span className="min-w-0 truncate">{`@${row.bot.name}`}</span>
            </div>
          ))}
        </Popover>
      )}
      {menuOpen && (
        <Popover ref={menuRef} role="menu" data-bots-composer-menu aria-label={t('botsPage.chat.add')} className="wmux-bots-composer-menu">
          <button type="button" role="menuitem" data-bots-composer-attach disabled={photos.length >= ROOM_PHOTO_LIMIT} className="ui-section-row w-full text-left text-[13px] disabled:opacity-50" onClick={() => { setMenuOpen(false); void pickPhotos(); }}>{t('room.attach.add')}</button>
          {[...suggestionKeys(conversation.kind === 'bot' ? conversation.row.bot : null), ...(conversation.kind === 'bot' && !isOwnHermesEngine(conversation.row.bot.engine) ? ['botsPage.chat.learnHow'] : [])].map((key) => (
            <button key={key} type="button" role="menuitem" data-bots-composer-suggestion={key} className="ui-section-row w-full text-left text-[13px]" onClick={() => putText(t(key))}>{t(key)}</button>
          ))}
          {roomCandidates.map((row) => (
            <button
              key={row.bot.id}
              type="button"
              role="menuitem"
              data-bots-composer-mention={row.bot.id}
              className="ui-section-row w-full text-left text-[13px]"
              onClick={() => { picks.toggle(row.bot.id); setMenuOpen(false); inputRef.current?.focus(); }}
            >
              {`@${row.bot.name}`}
            </button>
          ))}
        </Popover>
      )}
      {conversation.kind === 'room' && !refusal && (
        <RecipientsControl candidates={roomCandidates} lead={lead} picked={picked} onToggle={picks.toggle} t={t} />
      )}
      {photos.length > 0 && (
        <div data-bots-composer-photos>
          <ChatAttachmentChips items={photos} onRemove={(path) => setPhotos((current) => current.filter((p) => p.path !== path))} />
          {folderBot && getBotWorkFolderPort().putPhotos && (
            <Button size="sm" variant="secondary" data-testid="bots-photos-to-folder" disabled={moving.length > 0 || inFlight} onClick={() => void photosToFolder()}>{t('bots.folder.putPhotos')}</Button>
          )}
        </div>
      )}
    <form
      onSubmit={(e) => void submit(e)}
      data-testid="bots-composer"
      data-channel-composer
      data-in-flight={inFlight ? 'true' : 'false'}
      className="wmux-bots-composer-pill"
    >
        <button
          ref={plusRef}
          type="button"
          data-bots-composer-plus
          aria-label={t('botsPage.chat.add')}
          title={t('botsPage.chat.add')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!!refusal}
          onClick={() => setMenuOpen((v) => !v)}
          onKeyDown={(e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setMenuOpen(true); } }}
          className={`wmux-bots-composer-plus ${FOCUS_RING}`}
        >
          <IconPlus size={18} />
        </button>
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          data-testid="bots-composer-input"
          aria-label={placeholder}
          placeholder={shown}
          role={conversation.kind === 'room' ? 'combobox' : undefined}
          aria-autocomplete={conversation.kind === 'room' ? 'list' : undefined}
          aria-expanded={conversation.kind === 'room' ? suggesting : undefined}
          aria-controls={suggesting ? listId : undefined}
          aria-activedescendant={suggesting ? `${listId}-${suggestions[activeIndex].bot.id}` : undefined}
          onChange={(e) => {
            textNow.current = e.target.value;
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissedAt(null);
            if (conversation.kind === 'room') picks.onText(e.target.value);
            if (error) setError(null);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onBlur={() => setDismissedAt(query?.at ?? null)}
          onFocus={() => setDismissedAt(null)}
          onKeyDown={onKeyDown}
          onPaste={(e) => void pastePhoto(e)}
          className="wmux-bots-composer-input"
        />
        {dictationAvailable() && (
          <DictationButton target={`bots:${workspaceId}:${threadId}`} onText={insertDictation} disabled={!!refusal} className="wmux-bots-composer-plus" />
        )}
        <button
          type="submit"
          data-testid="bots-composer-send"
          disabled={(!text.trim() && sendable.length === 0) || inFlight || !!refusal}
          aria-label={t('room.composer.send')}
          title={t('room.composer.send')}
          className={`wmux-bots-composer-send ${FOCUS_RING}`}
        >
          <svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="7" y1="11" x2="7" y2="3" />
            <polyline points="3.5,6.5 7,3 10.5,6.5" />
          </svg>
        </button>
    </form>
      {suggested.length > 0 && (
        <p data-testid="bots-composer-suggested" className="text-[11px] text-[var(--text-muted)]">{t('bots.look.fromSuggestion')}</p>
      )}
      {line && (
        <p role={error ? 'alert' : 'status'} data-testid="bots-composer-status" className={`text-[11px] ${error ? 'text-[var(--accent-red)]' : 'text-[var(--text-muted)]'}`}>
          {line}
        </p>
      )}
    </div>
  );
}

/** Whom a group message goes to, above the box: "To: everyone ▾" ("To:
 *  <lead> ▾" in a group with a coordinator), or the bots picked; it opens a
 *  checkbox per bot of the group. A typed `@Name` shows checked too. The
 *  picks reset after each send. */
function RecipientsControl({ candidates, lead, picked, onToggle, t }: {
  candidates: readonly FactoryBotRow[];
  lead: FactoryBotRow | null;
  picked: readonly string[];
  onToggle: (botId: string) => void;
  t: T;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const names = candidates.filter((r) => picked.includes(r.bot.id)).map((r) => r.bot.name);
  const label = names.length > 0 ? t('botsPage.group.toSome', { names: names.join(', ') })
    : lead ? t('botsPage.group.toSome', { names: lead.bot.name }) : t('botsPage.group.toEveryone');
  return (
    <div ref={wrapRef} className="relative flex min-w-0 items-center">
      <button
        ref={buttonRef}
        type="button"
        data-bots-recipients
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex h-[24px] max-w-full items-center gap-1 rounded-[var(--chip-radius)] px-2 text-[12px] ${names.length > 0 ? 'bg-[var(--selection-emphasis)] [--text-muted:var(--text-sub)] text-[var(--text-main)]' : 'text-[var(--text-sub)] hover:bg-[var(--hover-fill)]'} ${FOCUS_RING}`}
      >
        <span className="min-w-0 truncate">{label}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="2.5,4 5,6.5 7.5,4" /></svg>
      </button>
      {open && (
        <Popover
          role="group"
          aria-label={t('botsPage.group.recipients')}
          data-bots-recipients-list
          className="wmux-bots-composer-menu"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            buttonRef.current?.focus();
          }}
        >
          <p className="px-3 pb-1 pt-2 text-[11px] text-[var(--text-muted)]">{lead ? t('botsPage.group.recipientsHintLead', { name: lead.bot.name }) : t('botsPage.group.recipientsHint')}</p>
          {candidates.map((r, i) => (
            <label key={r.bot.id} className="ui-section-row w-full cursor-pointer text-left text-[13px]">
              <input
                type="checkbox"
                data-bots-recipient={r.bot.id}
                autoFocus={i === 0}
                checked={picked.includes(r.bot.id)}
                onChange={() => onToggle(r.bot.id)}
                className={FOCUS_RING}
              />
              <BotAvatar bot={r.bot} size={20} />
              <span className="min-w-0 truncate">{r.bot.name}</span>
            </label>
          ))}
        </Popover>
      )}
    </div>
  );
}

/** What an empty group chat says: who its first message goes to. */
function emptyGroupLine(bots: readonly FactoryBotRow[], t: T): string {
  const lead = roomLead(bots);
  return lead ? t('botsPage.group.emptyLead', { name: lead.bot.name }) : t('botsPage.group.empty');
}

/** Stop (the bot's turn and its workers, after an inline confirm; the
 *  result is a toast) beside New conversation (the bot's next wake starts
 *  clean, after an inline confirm; refused mid-turn). Pause is the settings
 *  page's status strip. */
export function StopBot({ row, port, t }: { row: FactoryBotRow; port: BotsStopPort; t: T }) {
  const [confirming, setConfirming] = useState(false);
  const [confirmingNew, setConfirmingNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const readRoutines = useBotRoutines();
  const routines = readRoutines?.failed ? undefined : readRoutines?.routines;
  // A bot that is off has nothing to rest from.
  const rests = row.bot.enabled;
  const stopLabel = t(rests ? 'botsPage.stop.rest' : 'botsPage.stop.bot');
  const stopBot = port.stopBot;
  const newConversation = port.newConversation;
  if (!stopBot && !newConversation) return null;
  const run = async () => {
    if (!stopBot) return;
    setBusy(true);
    try {
      const r = await stopBot(row.bot.id);
      useStore.getState().pushToast({ message: stopBotSummary(row.bot.name, r, t), level: r.ok ? 'info' : 'error' });
      if (r.ok) setConfirming(false);
    } catch (err) {
      useStore.getState().pushToast({ message: `${t('botsPage.stop.failed')} ${err instanceof Error ? err.message : String(err)}`, level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const startNew = async () => {
    if (!newConversation) return;
    setBusy(true);
    try {
      const r = await newConversation(row.bot.id);
      const message = r.ok
        ? t('botsPage.newConversation.done', { name: row.bot.name })
        : r.code === 'running'
          ? t('botsPage.newConversation.running', { name: row.bot.name })
          : t('room.bot.actionFailed', { name: row.bot.name, reason: r.message ?? '' });
      useStore.getState().pushToast({ message, level: r.ok ? 'info' : 'error' });
      if (r.ok) setConfirmingNew(false);
    } catch (err) {
      useStore.getState().pushToast({ message: t('room.bot.actionFailed', { name: row.bot.name, reason: err instanceof Error ? err.message : String(err) }), level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-bots-stop-bot={row.bot.id}>
      {confirming && stopBot ? (
        <InlineConfirm
          text={rests ? restConfirmText(row.bot.name, [row.bot.id], routines, t) : t('botsPage.stop.botConfirm', { name: row.bot.name })}
          confirmLabel={stopLabel}
          cancelLabel={t('room.hq.cancel')}
          busy={busy}
          onConfirm={() => void run()}
          onCancel={() => setConfirming(false)}
          testId="bots-stop-bot"
        />
      ) : confirmingNew && newConversation ? (
        <InlineConfirm
          text={t('botsPage.newConversation.confirm', { name: row.bot.name })}
          confirmLabel={t('botsPage.newConversation')}
          cancelLabel={t('room.hq.cancel')}
          busy={busy}
          onConfirm={() => void startNew()}
          onCancel={() => setConfirmingNew(false)}
          testId="bots-new-conversation"
        />
      ) : (
        <div className="flex items-center gap-2">
          {newConversation && <Button size="sm" variant="secondary" data-testid="bots-new-conversation" onClick={() => setConfirmingNew(true)}>{t('botsPage.newConversation')}</Button>}
          {stopBot && <Button size="sm" variant="destructive" data-testid="bots-stop-bot" onClick={() => setConfirming(true)}>{stopLabel}</Button>}
        </div>
      )}
    </div>
  );
}

/** The verbs the profile sends through the bot port beyond the job editor:
 *  Resume and Delete bot (absent ones show no control). */
export type BotAdminPort = Partial<Pick<FactoryBotPort, 'act' | 'remove'>>;

/** Delete bot, after an inline confirm that says what happens: its history
 *  stays, its running workers are stopped, its routines are removed. Its
 *  colour goes with its tombstone, so its old cards keep its face. */
export function DeleteBot({ row, port, t }: { row: FactoryBotRow; port?: BotAdminPort; t: T }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const remove = port?.remove;
  if (!remove) return null;
  const run = async () => {
    setBusy(true);
    try {
      const hue = botHueIndex(row.bot.id);
      noteRemovedBotHues([[row.bot.id, hue]]);
      const r = await remove(row.bot.id, hue);
      if (r.ok) {
        dropDraft(dmThreadId(row.bot.id));
        useStore.getState().pushToast({ message: t('botsPage.delete.done', { name: row.bot.name }), level: 'info' });
        void loadRoomActors();
      } else {
        useStore.getState().pushToast({ message: t('botsPage.delete.failed', { name: row.bot.name, reason: r.message ?? '' }), level: 'error' });
      }
    } catch (err) {
      useStore.getState().pushToast({ message: t('botsPage.delete.failed', { name: row.bot.name, reason: err instanceof Error ? err.message : String(err) }), level: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1.5" data-bots-delete-bot={row.bot.id}>
      {confirming ? (
        <InlineConfirm
          text={t('botsPage.delete.confirm', { name: row.bot.name })}
          confirmLabel={t('botsPage.delete.bot')}
          cancelLabel={t('room.hq.cancel')}
          busy={busy}
          onConfirm={() => void run()}
          onCancel={() => setConfirming(false)}
          testId="bots-delete-bot"
        />
      ) : (
        <Button size="sm" variant="destructive" data-testid="bots-delete-bot" onClick={() => setConfirming(true)}>{t('botsPage.delete.bot')}</Button>
      )}
    </div>
  );
}

/** A deleted bot's 1:1 in the Archive: Remove from Archive, after an inline
 *  confirm that says what happens (the chat leaves the list for good; its
 *  messages stay saved, and its name on what it wrote in group chats). */
function ClearArchived({ name, t, onClear }: { name: string; t: T; onClear: () => Promise<string | null> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const failed = await onClear();
      if (failed !== null) setError(t('botsPage.archive.failed', { reason: failed }));
    } catch (err) {
      setError(t('botsPage.archive.failed', { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto flex w-full max-w-[28rem] flex-col items-center gap-1.5 pb-3" data-bots-archive-clear>
      {confirming ? (
        <div className="w-full">
          <InlineConfirm
            text={t('botsPage.archive.confirm', { name })}
            confirmLabel={t('botsPage.archive.remove')}
            cancelLabel={t('room.hq.cancel')}
            busy={busy}
            onConfirm={() => void run()}
            onCancel={() => setConfirming(false)}
            testId="bots-archive-clear"
          />
        </div>
      ) : (
        <Button size="sm" variant="destructive" data-testid="bots-archive-clear" onClick={() => setConfirming(true)}>{t('botsPage.archive.remove')}</Button>
      )}
      {error && <p role="alert" className="text-[12px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}

/** Each bot's last presence the runtime reported while the app runs, and
 *  when one last reported parked went unreported (its Resume). */
const lastProfilePresence = new Map<string, BotPresence>();
const profileResumedAt = new Map<string, number>();
/** How long a resumed bot reads "Resuming…" at most. */
export const RESUMING_MAX_MS = 10_000;

/** The profile's state word. A bot the runtime reported parked and now
 *  reports nothing for (its session attaches on its next turn) was just
 *  resumed: it reads "Resuming…" until the runtime reports, for at most
 *  RESUMING_MAX_MS; then it reads as any bot with no turn yet. */
export function profilePresenceKey(
  row: FactoryBotRow,
  now: number = Date.now(),
  last: Map<string, BotPresence> = lastProfilePresence,
  resumedAt: Map<string, number> = profileResumedAt,
): string {
  const id = row.bot.id;
  const presence = botPresence(row);
  if (presence !== 'unknown') {
    last.set(id, presence);
    resumedAt.delete(id);
    return `room.presence.${presence}`;
  }
  if (row.bot.enabled && !row.bot.parked) {
    if (last.get(id) === 'parked') {
      resumedAt.set(id, now);
      last.set(id, 'unknown');
    }
    const at = resumedAt.get(id);
    if (at !== undefined && now - at < RESUMING_MAX_MS) return 'botsPage.profile.resuming';
  }
  return 'room.presence.unknown';
}

/** The bot's presence key (profilePresenceKey), read again when
 *  "Resuming…" runs out. */
export function useProfilePresenceKey(row: FactoryBotRow): string {
  const [, expire] = useState(0);
  const key = profilePresenceKey(row);
  useEffect(() => {
    if (key !== 'botsPage.profile.resuming') return;
    const at = profileResumedAt.get(row.bot.id) ?? Date.now();
    const h = setTimeout(() => expire((n) => n + 1), Math.max(0, at + RESUMING_MAX_MS - Date.now()));
    return () => clearTimeout(h);
  }, [key, row.bot.id]);
  return key;
}

/** The header's way to the turns of this conversation: "Working · 0:14" (the
 *  bot named where the header does not name it), a press showing their line
 *  with Stop above the composer. */
function TurnsButton({ turns, ownId, open, t, now, onToggle }: { turns: ReturnType<typeof conversationTurns>; ownId?: string; open: boolean; t: T; now?: number; onToggle: () => void }) {
  const first = turns.find((turn) => turn.row.bot.id === ownId) ?? turns[0];
  const since = turns.length === 1 || first?.row.bot.id === ownId ? first?.row.status?.currentTurn?.startedAt : undefined;
  const tick = useSecondTick(now === undefined && since !== undefined);
  if (!first) return null;
  const text = first.row.bot.id === ownId ? t('botsPage.live.working')
    : turns.length > 1 ? t('botsPage.live.several', { count: turns.length })
      : t('botsPage.chat.botWorking', { name: first.row.bot.name });
  return (
    <button type="button" data-bots-live-turn aria-expanded={open} onClick={onToggle} className={`tabular-nums ${FOCUS_RING}`}>
      {text}{since !== undefined && ` · ${elapsed((now ?? tick) - since)}`}
    </button>
  );
}

/** Under the bot's name: what it is doing, in a few words (botsLive.ts). What
 *  waits on the owner in this chat is a way to the next one, a turn that runs
 *  here to its Stop (`turn`), and a pane the bot may type in opens the pane's
 *  own card (Take back, 30 min more). */
function LiveLine({ conversation, off, t, now, turn, ownTurn, onOpenCard }: { conversation: BotConversation; off: boolean; t: T; now?: number; turn: React.ReactNode; /** One of the turns is this bot's, so `turn` says "Working". */ ownTurn: boolean; onOpenCard: (cardId: string) => void }) {
  const { row, workers, needsYou } = conversation;
  const resuming = useProfilePresenceKey(row) === 'botsPage.profile.resuming';
  // Oldest first, as the chat reads.
  const waiting = (conversation.waiting ?? []).filter((w) => w.conversationId === conversation.id).map((w) => w.card).reverse();
  const live = liveLine(row, { workers, waiting, needsYou: needsYou > 0, off, resuming }, t);
  // A turn that answers elsewhere has its time here and its Stop there.
  const clock = live.since !== undefined && !ownTurn;
  const tick = useSecondTick(now === undefined && clock);
  const lastId = useRef<string | null>(null);
  const next = () => {
    const card = waiting[(waiting.findIndex((c) => c.id === lastId.current) + 1) % waiting.length];
    lastId.current = card.id;
    onOpenCard(card.id);
  };
  const hands = useHandState();
  const held = handGrantsOfBot(hands, row.bot.id).flatMap((grant) => grant.panes.filter((p) => p.level === 'drive').map((pane) => ({ grant, pane })))[0];
  const handRef = useRef<HTMLButtonElement>(null);
  const [handAt, setHandAt] = useState<DOMRect | null>(null);
  const closeHand = useCallback(() => setHandAt(null), []);
  // The card is one pane's: it closes with its grant, never turns to another.
  const heldKey = held ? `${held.pane.ptyId}|${held.grant.grantId}` : null;
  const [shownKey, setShownKey] = useState(heldKey);
  if (shownKey !== heldKey) { setShownKey(heldKey); setHandAt(null); }
  // The turn's button says "Working", so the state need not; resting says
  // nothing the others do not.
  const quiet = (live.state === 'working' && ownTurn) || (live.state === 'resting' && (!!held || !!turn));
  const parts: React.ReactNode[] = [];
  if (!quiet) {
    parts.push(waiting.length > 0 && live.state === 'waits'
      ? <button key="next" type="button" data-bots-live-next onClick={next} className={FOCUS_RING}>{live.text}</button>
      : <span key="state" className="min-w-0 truncate">{live.text}{clock && <span className="tabular-nums">{` · ${elapsed((now ?? tick) - live.since!)}`}</span>}</span>);
  }
  if (turn) parts.push(<Fragment key="turn">{turn}</Fragment>);
  if (held) {
    parts.push(
      <Fragment key="hand">
        <button
          ref={handRef}
          type="button"
          data-bots-live-hand
          aria-haspopup="dialog"
          aria-expanded={handAt !== null}
          onClick={() => setHandAt((v) => (v ? null : handRef.current?.getBoundingClientRect() ?? null))}
          className={FOCUS_RING}
        >
          {t('botsPage.live.drives')}
        </button>
        {handAt && <HandCard grant={held.grant} pane={held.pane} bot={hands.bots.get(row.bot.id) ?? row.bot} anchor={handAt} triggerRef={handRef} onClose={closeHand} />}
      </Fragment>,
    );
  }
  return (
    <span className="wmux-bots-who-live" data-bots-live={live.state === 'resting' && turn ? 'working' : live.state}>
      <span aria-hidden="true" className="wmux-bots-who-dot" />
      {parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`dot${i}`} aria-hidden="true">·</span>, part]))}
    </span>
  );
}

/** Whether a card waits on the owner's answer: an open question, the live
 *  plan, an open proposal, approval, key or login request. Pure. */
export function waitsOnOwner(card: RoomCardData, livePlans: ReadonlySet<string>): boolean {
  if (card.state !== 'open') return false;
  return card.kind === 'question' || awaitsApproval(card, livePlans);
}

/** Whether a scroll position is the end of what is drawn (24px of slack). */
const atEnd = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 24;

/** Whether a scroll event that finds the chat short of its end is the late
 *  one of the chat's own jump there: exactly where that jump put it
 *  (`jumpTop`; null once its event came). Anything else is the reader's
 *  scroll, up or down. Pure. */
export function isOwnJump(scrollTop: number, jumpTop: number | null): boolean {
  return jumpTop !== null && Math.abs(scrollTop - jumpTop) < 0.5;
}

/** The narrow layout's way to a bot's workers without going back to the
 *  list (#2231): a round button at the header's right end, mirroring the back
 *  button, that opens the bot's worker tree as a popover. Shown only in the
 *  one-column layout (bots.css); the wide layout's list shows the tree. */
function HeadWorkers({ rows, name, shownId, t, onOpen }: {
  rows: readonly BotTreeRow[];
  name: string;
  shownId: string | null;
  t: T;
  onOpen: (workspaceId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const label = t(open ? 'botsPage.worker.collapse' : 'botsPage.worker.expand', { name, count: rows.length });
  const treeId = 'bots-head-workers';
  return (
    <span ref={wrapRef} className="wmux-bots-head-workers">
      <button
        ref={buttonRef}
        type="button"
        data-bots-head-workers
        aria-expanded={open}
        aria-controls={open ? treeId : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((v) => !v)}
        className={`wmux-bots-round wmux-bots-head-workers-button ${open ? 'is-open' : ''} ${FOCUS_RING}`}
      >
        <IconFanOut size={15} />
        <span className="tabular-nums">{rows.length}</span>
      </button>
      {open && (
        <Popover
          className="wmux-bots-head-workers-pop"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); buttonRef.current?.focus(); } }}
        >
          <BotsWorkerTree id={treeId} rows={rows} name={name} shownId={shownId} t={t} onOpen={(workspaceId) => { setOpen(false); onOpen(workspaceId); }} />
        </Popover>
      )}
    </span>
  );
}

/** How a message's text renders, in a chat and in the Needs you home: rich
 *  code, @names as the bots they name, and PR and issue links as chips that
 *  open their thread when `cards` holds it. */
function useChatMarkdown(
  bots: readonly FactoryBotRow[],
  cards: readonly RoomCardData[],
  roomThreads: Readonly<Record<string, readonly ThreadSummary[] | undefined>>,
  onThread: (workspaceId: string, threadId: ThreadId) => void,
): MarkdownOptions {
  const pattern = useMemo(() => mentionPattern(bots.map((b) => b.bot.name)), [bots]);
  return useMemo((): MarkdownOptions => ({
    links: true,
    richCode: true,
    htmlPreview: true,
    // Worker and bot text carries code-like runs (2**31): `*` between
    // letters or digits is never emphasis here.
    strictEmphasis: true,
    ...(pattern ? {
      mention: {
        pattern,
        render: (name: string) => {
          const row = bots.find((b) => b.bot.name.trim() === name);
          if (!row) return `@${name}`;
          return (
            <span data-bots-mention={row.bot.id} className="wmux-bots-mention" style={{ color: botIdentityColor(row.bot.id) }}>
              <BotAvatar bot={row.bot} size={14} />
              {name}
            </span>
          );
        },
      },
    } : {}),
    linkChip: (url, label) => {
      const ref = githubRef(url);
      if (!ref) return null;
      const threadId = `${ref.kind}:${ref.repoKey}#${ref.number}` as ThreadId;
      const holder = cards.find((c) => c.threadId === threadId);
      const summary = holder ? roomThreads[holder.workspaceId]?.find((th) => th.threadId === threadId) : undefined;
      return <RefChip url={url} label={label} title={summary?.title ?? null} onOpen={holder ? () => onThread(holder.workspaceId, threadId) : null} />;
    },
  }), [cards, roomThreads, onThread, pattern, bots]);
}

export function BotsChat({ conversation, roomCards, bots, title, t, onBack, api, now, readOnly: pausedView = false, stopPort = {}, jobPort, resumePort, onOpenBot, onEditGroup, onOpenSettings, threadAsk, workAsk, onWorkAskTaken, onMessage, messageAsk, onMessageAskTaken, onClearArchived }: {
  conversation: Conversation;
  roomCards: readonly RoomCardData[];
  /** Every bot (names for senders and the addressee check). */
  bots: readonly FactoryBotRow[];
  title: string;
  t: T;
  onBack: () => void;
  api?: RoomsApi | null;
  now?: number;
  /** The bots are off: no answers, nothing sent. */
  readOnly?: boolean;
  /** The stop verbs (botsStop.ts); absent ones show no control. */
  stopPort?: BotsStopPort;
  /** The bot port's update: the profile's job editor and a job_changed
   *  card's Undo (absent: neither); its act and remove: the profile's
   *  Resume and Delete bot. */
  jobPort?: Pick<FactoryBotPort, 'update' | 'workerAgents'> & BotAdminPort;
  /** The bot port's resumeWorker: a done worker's Resume (absent: none);
   *  its applyTask: a code task's Apply to my checkout (absent: none). */
  resumePort?: Pick<FactoryBotPort, 'resumeWorker' | 'applyTask'>;
  /** Opens a bot's 1:1 (absent: no link). */
  onOpenBot?: (botId: string) => void;
  /** A group chat's pill: rename it, change its bots or delete it (absent:
   *  the pill does nothing). */
  onEditGroup?: () => void;
  /** A bot's settings button and its name: its settings page (absent: neither). */
  onOpenSettings?: () => void;
  /** A thread to open beside the chat (a bot row led here to what it asks);
   *  a new nonce opens it again. */
  threadAsk?: { workspaceId: string; threadId: ThreadId; nonce: number };
  /** A work item to open in the Work panel (the Inbox's Enter); a new
   *  nonce asks again. */
  workAsk?: { n: number; nonce: number };
  /** The chat took `workAsk`: a later mount must not take it again. */
  onWorkAskTaken?: () => void;
  /** A link to a message this chat does not have loaded: opens it where it
   *  stands, or says why not. */
  onMessage?: (to: { workspaceId: string; cardId: string }) => void;
  /** The message such a link led here to; a new nonce shows it again. */
  messageAsk?: { workspaceId: string; found: LinkedMessage; nonce: number };
  /** The chat took `messageAsk`: a later mount must not take it again. */
  onMessageAskTaken?: () => void;
  /** A deleted bot's 1:1: takes it out of the Archive; a failure's reason,
   *  or null (absent: no Remove from Archive). */
  onClearArchived?: () => Promise<string | null>;
}): React.ReactElement {
  // A deleted bot's 1:1 is read only: no composer, profile or answers.
  const removedBot = conversation.kind === 'bot' && conversation.removed === true;
  const settingsLabel = t('botsPage.settings.open', { name: title });
  const readOnly = pausedView || removedBot;
  const [sent, setSent] = useState<Record<string, SentTo[] | null>>({});
  const [started, setStarted] = useState<ReadonlySet<string>>(() => new Set());
  // The bot list each message was sent against: an idle bot counts as having
  // taken it only on a later read (deliveryTaken).
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botsAtSend = useRef(new Map<string, readonly FactoryBotRow[]>());
  useEffect(() => {
    const taken = Object.keys(sent).filter((id) => !started.has(id) && deliveryTaken(sent[id], bots, bots !== botsAtSend.current.get(id)));
    if (taken.length > 0) setStarted((cur) => new Set([...cur, ...taken]));
  }, [sent, bots, started]);
  /** `at`: a card a link led to. `found`: that message alone with those around
   *  it, in place of the thread. */
  const [openThread, setOpenThread] = useState<{ workspaceId: string; threadId: ThreadId; at?: string; found?: LinkedMessage; nonce?: number } | null>(null);
  // The file a bot attached that the side panel shows.
  const [openFile, setOpenFile] = useState<OpenRoomFile | null>(null);
  // A bot's work items in the side panel (a 1:1 only).
  const [side, setSide] = useState<SideView | 'suggestions' | null>(null);
  const workOpen = side === 'items';
  /** The Files list's filter: kept while a file of it is shown. */
  const [filesFilter, setFilesFilter] = useState('');
  const filesReturn = useRef<string | null>(null);
  /** The list a file was opened from: Back leads there. */
  const listedIn = useRef<SideView>('files');
  const [activityOut, setActivityOut] = useState(false);
  // Whether the panel's own control was used to change it: the focus stays there.
  const byTabs = useRef(false);
  const [prefill, setPrefill] = useState<{ text: string; nonce: number; suggested?: true; added?: true; to?: string } | undefined>(undefined);
  // The draft's bot, while paused too: its draft is still cleared.
  const lookBotId = conversation.kind === 'bot' && !removedBot ? conversation.row.bot.id : null;
  const look = useLookAround(lookBotId);
  const actors = useStore((s) => s.roomActors);
  const roomThreads = useStore((s) => s.roomThreads);
  const cards = useMemo(() => chatCards(conversation, roomCards, null, roomThreads), [conversation, roomCards, roomThreads]);
  // The plans still waiting (each bot's newest), judged on every card the
  // conversation holds.
  const livePlans = useMemo(() => livePlanIds(roomCards), [roomCards]);
  const waits = useCallback((card: RoomCardData) => waitsOnOwner(card, livePlans), [livePlans]);
  const nameOf = useWorkspaceNames();
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  // Where the chat's own jump to its end put it, until that jump's scroll
  // event comes (isOwnJump).
  const jumpTop = useRef<number | null>(null);
  const pinToBottom = (el: HTMLElement) => {
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    // A jump that moves nothing sends no event.
    if (el.scrollTop !== before) jumpTop.current = el.scrollTop;
  };
  // A message opened in place grows the chat with no scroll event: a reader
  // who was at the end is not any more, and nothing pulls them down there.
  const onFold = useCallback(() => {
    if (scrollRef.current) atBottom.current = atEnd(scrollRef.current);
  }, []);
  // A 1:1 spans rooms, whose seqs are separate: the newest card's id says
  // something new arrived.
  const lastId = cards[cards.length - 1]?.id ?? '';
  const workers = conversation.workers;
  // A room lists its bots' tasks the same way.
  const taskRows = conversation.kind === 'bot' ? [conversation.row] : conversation.bots;
  const tasks = taskRows.flatMap((r) => taskBubbles(r.tasks, now ?? Date.now()));
  // Busy where the turn answers: a turn in a 1:1 (or in a dispatch sent
  // from it, whichever bot runs it) shows in that 1:1, not in the room.
  const turns = conversationTurns(conversation, bots, roomCards, roomThreads);
  // The session's "New" divider: what arrived since this conversation was
  // last read to its end, as it stood when the chat opened.
  const conversationId = conversation.id;
  // Cards that land while the chat is in view are not "new" (liveNewAfter).
  const [newAfter, setNewAfter] = useState(() => useStore.getState().botsSeenAt[conversationId] ?? BOTS_SESSION_START);
  // The threads this conversation started fold into work cards.
  const startedThreads = useMemo(() => conversationStartedThreads(conversation, roomCards, roomThreads), [conversation, roomCards, roomThreads]);
  const parts = useMemo(() => splitThreads(cards, waits, startedThreads), [cards, waits, startedThreads]);
  const { threads, surfaced } = parts;
  // A task's lines are one card where the newest of them stands. While the
  // owner reads further up it stays where it was; at the end of the chat
  // (`settled`) it moves on.
  const reportAnchors = useRef<ReadonlyMap<string, string>>(new Map());
  const [settled, setSettled] = useState(0);
  const { main, work, reports, anchors, late } = useMemo(
    () => placeReports(parts.main, { cards, threads: parts.threads, work: parts.work, held: atBottom.current ? null : reportAnchors.current }),
    [parts, cards, settled],
  );
  const reportsLate = useRef(false);
  useEffect(() => {
    reportAnchors.current = anchors;
    reportsLate.current = late;
  }, [anchors, late]);
  const settleReports = () => { if (reportsLate.current) setSettled((n) => n + 1); };
  // Who handed it off: a 1:1's bot; in a group, its coordinator or lead bot
  // (only their dispatch opens a thread), the nearest above when several.
  const coordinators = useMemo(
    () => (conversation.kind === 'room' ? new Set(conversation.bots.filter((r) => delegatesFromConversation(r.bot)).map((r) => r.bot.id)) : null),
    [conversation],
  );
  const workAuthor = conversation.kind === 'bot' ? conversation.row.bot.id : coordinators?.size === 1 ? [...coordinators][0] : undefined;
  const items = useMemo(() => {
    const entries: RoomEntry[] = main.map((card) => ({ kind: 'card' as const, card }));
    return buildTimeline(entries, { waits, threads, surfaced, newAfter, work, reports, ...(workAuthor ? { workAuthor } : coordinators ? { workCandidates: coordinators } : {}) });
  }, [main, threads, surfaced, waits, newAfter, work, reports, workAuthor, coordinators]);
  const flows = useConversationWorkflows(conversation, cards);
  // A 1:1 also shows what its bot took on, each item as one card.
  const itemBot = conversation.kind === 'bot' && !removedBot ? conversation.row.bot : null;
  const workItems = useBotWorkItems(itemBot?.id ?? null, itemBot?.workspaceId ?? null);
  const chatItems = useMemo(() => (itemBot ? chatWorkItems(workItems, oldestShown(items)) : []), [itemBot, workItems, items]);
  const heldItems = useHeldItems(chatItems, conversation.kind === 'bot' ? conversation.row.tasks : undefined);
  const shownItems = useMemo((): ChatTimelineItem[] => {
    const withFlows = withWorkflows(items, flows.workflows);
    return itemBot ? groupWorkItems(withWorkItems(withFlows, chatItems, itemBot.id, itemBot.workspaceId)) : withFlows;
  }, [items, flows.workflows, itemBot, chatItems]);
  // A long chat mounts its recent items; earlier ones are read in on the way up.
  const timelineWindow = useTranscriptWindow({
    resetKey: conversation.id,
    items: shownItems,
    keyOf: (item) => item.key,
    isTurnStart: (item) => item.kind === 'message' && item.card.actor.kind === 'human',
    scrollRef,
  });
  const botNames = useMemo(() => bots.map((b) => b.bot.name), [bots]);
  const taskTitle = useMemo(() => {
    const byId = new Map<string, string>();
    for (const r of bots) for (const task of r.tasks ?? []) byId.set(task.taskId, task.title);
    return (id: string) => byId.get(id) ?? null;
  }, [bots]);
  const requestTitle = useMemo(() => {
    const byThread = requestTitles(roomCards);
    return (threadId: ThreadId) => byThread.get(threadId) ?? null;
  }, [roomCards]);
  const idLabels = useIdLabels(bots, t);
  // A work card's state reads its tasks; its chip, the PR a task opened.
  const workCtx = useMemo((): NonNullable<RowCtx['work']> => {
    const tasks = bots.flatMap((r) => r.tasks ?? []);
    const urls = new Map<string, string>();
    for (const r of bots) {
      const repo = r.bot.repo?.repoKey;
      if (!repo || !/^github\.com\//.test(repo)) continue;
      for (const task of r.tasks ?? []) if (task.pr) urls.set(task.taskId, `https://${repo}/pull/${task.pr.number}`);
    }
    return { waits, tasks, prUrl: (taskId) => urls.get(taskId) ?? null };
  }, [bots, waits]);

  // An open conversation is read: the list row's unread count clears while
  // the window and the chat are in view, wherever it is scrolled (the
  // "N new" pill keeps the scroll position's own count).
  const newestAt = useMemo(() => cards.reduce((m, c) => (c.actor.kind === 'bot' && c.at > m ? c.at : m), 0), [cards]);
  const inView = useCallback((): boolean => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    // The narrow layout keeps the chat mounted but hidden behind the list.
    const el = scrollRef.current;
    return !(el && typeof el.checkVisibility === 'function' && !el.checkVisibility());
  }, []);
  const markSeen = useCallback(() => {
    if (newestAt <= 0 || !inView()) return;
    useStore.getState().markBotsSeen(conversationId, newestAt);
  }, [conversationId, newestAt, inView]);
  // "N new" while scrolled up: the cards from others newer than any seen
  // before (older history read in later is not new), and the workflows saved
  // and work items added since the chat opened.
  const [newCount, setNewCount] = useState(0);
  const newestSeen = useRef(cards.reduce((m, c) => Math.max(m, c.at), 0));
  const openedAt = useRef(Date.now());
  const countedFlows = useRef(new Set<string>());
  const countedItems = useRef(new Set<number>());
  useEffect(() => {
    const before = newestSeen.current;
    const added = arrivals(cards, before);
    const addedFlows = countNewWorkflows(flows.workflows, countedFlows.current, openedAt.current) + countNewItems(chatItems, countedItems.current, openedAt.current);
    newestSeen.current = cards.reduce((m, c) => Math.max(m, c.at), before);
    if (added > 0) {
      const visible = inView();
      const at = Date.now();
      setNewAfter((cur) => liveNewAfter(cards, cur, before, visible, at));
    }
    // A workflow card read in later (flows.workflows) is pinned the same way.
    const el = scrollRef.current;
    if (el && atBottom.current) {
      // A hidden window draws no frames, and Blink keeps a scroll event (with
      // the whole chat, once it unmounts) until the next one: pin on return.
      if (document.visibilityState !== 'hidden') pinToBottom(el);
    } else if (added + addedFlows > 0) setNewCount((n) => n + added + addedFlows);
    markSeen();
  }, [lastId, workers.length, markSeen, cards, inView, flows.workflows, chatItems]);
  useEffect(() => {
    const onVisible = () => {
      const el = scrollRef.current;
      if (el && atBottom.current && document.visibilityState !== 'hidden') pinToBottom(el);
      markSeen();
    };
    document.addEventListener('visibilitychange', onVisible);
    // A window brought back to the front may not change visibility.
    window.addEventListener('focus', onVisible);
    // The chat coming into view (the narrow layout's list → chat) resizes it.
    // A side panel opening narrows it and its cards grow taller: a chat read
    // at the bottom stays at the bottom.
    const el = scrollRef.current;
    const ro = el && typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
        if (atBottom.current) pinToBottom(el);
        markSeen();
      })
      : null;
    if (el) ro?.observe(el);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      ro?.disconnect();
    };
  }, [markSeen]);
  const toBottom = () => {
    const el = scrollRef.current;
    if (el) pinToBottom(el);
    atBottom.current = true;
    settleReports();
    setNewCount(0);
    markSeen();
  };

  const onSent = useCallback((cardId: string, to: SentTo[] | null) => {
    atBottom.current = true;
    botsAtSend.current.set(cardId, botsRef.current);
    setSent((cur) => ({ ...cur, [cardId]: to }));
  }, []);
  const group = conversation.kind === 'room';
  // One side panel at a time: a worker's terminal, a thread, a file a bot
  // attached or the bot's work items. The worker panel belongs to the
  // conversation it was opened from: another conversation closes it (the
  // thread, the file and the work items are this chat's own state: BotsChat
  // is keyed by its conversation).
  const panel = useStore((s) => s.botsWorkerPanel);
  // A worker whose workspace was cleared is no longer shown.
  const shownId = useStore((s) => (panel && panel.conversationId === conversationId && s.workspaces.some((w) => w.id === panel.workspaceId) ? panel.workspaceId : null));
  const hostedId = useStore(selectWorkerPanelHost);
  useEffect(() => {
    const st = useStore.getState();
    if (st.botsWorkerPanel && st.botsWorkerPanel.conversationId !== conversationId) st.setBotsWorkerPanel(null);
  }, [conversationId]);
  const openWorker = useCallback((workspaceId: string) => {
    setOpenThread(null);
    setOpenFile(null);
    setSide(null);
    useStore.getState().setBotsWorkerPanel({ workspaceId, conversationId });
  }, [conversationId]);
  const besideChat = useCallback((open: NonNullable<typeof openThread>) => {
    useStore.getState().setBotsWorkerPanel(null);
    setOpenFile(null);
    setSide(null);
    setOpenThread(open);
  }, []);
  const onThread = useCallback((workspaceId: string, threadId: ThreadId) => besideChat({ workspaceId, threadId }), [besideChat]);
  // Another file replaces the one shown.
  const onOpenFile = useCallback((open: OpenRoomFile) => {
    useStore.getState().setBotsWorkerPanel(null);
    setOpenThread(null);
    setSide(null);
    setOpenFile(open);
  }, []);
  const toggleSide = useCallback((want: SideView | 'suggestions') => {
    setItemAsk(null);
    useStore.getState().setBotsWorkerPanel(null);
    setOpenThread(null);
    setOpenFile(null);
    byTabs.current = false;
    filesReturn.current = null;
    setSide((v) => (v === want ? null : want));
  }, []);
  // The chat and its side panel share the width by the splitter.
  const areaRef = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(readSideSplit);
  const onSplit = useCallback((next: number, done: boolean) => {
    setSplit(next);
    if (done) writeSideSplit(next);
  }, []);
  const sideStyle = useMemo(() => sideWidth(split), [split]);
  // Resume from the panel's menu: the resumed worker's pane (a new one when
  // the old was cleared) takes the panel; a failure is a toast.
  // An answer that comes after the owner moved on (another worker, Close,
  // another conversation) leaves the panel as it is now.
  // A chat that closed or moved to another conversation since opens nothing.
  const shownChat = useRef({ mounted: true, conversationId });
  shownChat.current.conversationId = conversationId;
  useEffect(() => {
    shownChat.current.mounted = true;
    return () => { shownChat.current.mounted = false; };
  }, []);
  const locale = useStore((s) => s.locale);
  const resumeShown = useCallback(async (taskId: string): Promise<void> => {
    const resume = resumePort?.resumeWorker;
    if (!resume) return;
    const asked = useStore.getState().botsWorkerPanel;
    await resume(taskId).then((r) => {
      if (!r.ok) useStore.getState().pushToast({ message: resumeRefusalText(r, t) || t('botsPage.worker.resume'), level: 'error' });
      else if (r.workspaceId && shownChat.current.mounted && shownChat.current.conversationId === conversationId && useStore.getState().botsWorkerPanel === asked) {
        useStore.getState().setBotsWorkerPanel({ workspaceId: r.workspaceId, conversationId });
      }
    }).catch((err: unknown) => useStore.getState().pushToast({ message: String(err), level: 'error' }));
  }, [resumePort, conversationId, t, locale]);
  const askedNonce = threadAsk?.nonce;
  useEffect(() => {
    if (threadAsk) onThread(threadAsk.workspaceId, threadAsk.threadId);
    // Only a new ask opens it: closing the panel is not undone on re-render.
  }, [askedNonce]);
  // The asked item opens once: closing or toggling Work forgets it.
  const [itemAsk, setItemAsk] = useState<{ n: number; nonce: number } | null>(null);
  const workNonce = workAsk?.nonce;
  useEffect(() => {
    if (!workAsk) return;
    setItemAsk(workAsk);
    onWorkAskTaken?.();
    useStore.getState().setBotsWorkerPanel(null);
    setOpenThread(null);
    setOpenFile(null);
    setSide('items');
  }, [workNonce]);
  // A worker picked in the list while a thread, a file or the work items are
  // open takes the side.
  useEffect(() => {
    if (!shownId) return;
    setOpenThread(null);
    setOpenFile(null);
    setSide(null);
  }, [shownId]);
  const tree = conversation.kind === 'bot' ? conversation.tree : EMPTY_TREE;
  const shown = shownId && !openThread && !openFile && !side ? workerPanelView(shownId, workers, tree, tasks, t) : null;
  // A group chat has no tree: the live worker and its bot's tasks say the same.
  const shownRow = shown ? tree.find((r) => r.workspaceId === shownId) : undefined;
  const shownLive = shown ? workers.find((w) => w.workspaceId === shownId) : undefined;
  const shownRunning = shownRow ? shownRow.state === 'running' : !!shownLive && !shownLive.waiting && shownLive.cls !== 'error';
  const shownTargets = shownRow ? !!shownRow.targets : !!shown?.taskId && taskRows.some((row) => (row.tasks ?? []).some((task) => task.taskId === shown.taskId && !task.signedIn));
  // A Stop worker under way, or one main answered partial, keeps the item
  // offered once its task is cancelled, so the owner can stop again.
  const stopUnfinished = useWorkerStopUnfinished(shown?.taskId);
  const shownStopTaskId = shown?.stopTaskId ?? (stopUnfinished ? shown?.taskId : undefined);
  // The panel lists only the tasks with no row in the list's tree.
  const openWorkspaceIds = useStore(useShallow((s) => s.workspaces.map((w) => w.id)));
  // An ended task is never listed (owner decision 2026-10-16), only one
  // waiting for a slot or still open.
  const railTasks = useMemo(() => {
    const open = new Set(openWorkspaceIds);
    return tasks.filter((task) => {
      const pane = task.workerWorkspaceId ?? task.taskWorkspaceId;
      const ended = task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed';
      if (task.stage === 'starting') return !tree.some((r) => r.taskId === task.taskId);
      return task.stage === 'waiting_slot' || (!ended && (!pane || !open.has(pane)));
    });
  }, [tasks, tree, openWorkspaceIds]);
  // PR and issue links become chips: titled from a thread this conversation
  // holds, which they open beside the chat.
  const markdown = useChatMarkdown(bots, cards, roomThreads, onThread);
  // The Resume on a system card saying a stopped worker can resume: the
  // same resume as the panel's menu.
  // Every task the bots list, not only the few the panel shows.
  const cardResume = useMemo((): RowCtx['resume'] => (readOnly || !resumePort?.resumeWorker ? undefined : {
    resumable: (taskId) => taskRows.some((row) => (row.tasks ?? []).some((task) => task.taskId === taskId && task.worker === 'resumable')),
    run: resumeShown,
  }), [readOnly, resumePort, taskRows, resumeShown]);
  // Apply to my checkout on a code task's end card: any bot's task (a
  // coordinator's 1:1 shows the end of work another bot did), reported or
  // done, with commits, of a bot with a repository folder.
  const applyTask = resumePort?.applyTask;
  // The tasks this conversation's work cards stand for.
  const foldedTasks = useMemo(() => new Set([...work.values()].flatMap((w) => w.all.map((c) => c.refs?.taskId).filter((id): id is string => !!id))), [work]);
  const cardApply = useMemo((): RowCtx['apply'] => (readOnly || !applyTask ? undefined : {
    applicable: (taskId) => bots.some((row) => !!row.bot.repo?.repoPath && (row.tasks ?? []).some((task) => task.taskId === taskId
      && (task.status === 'review_requested' || task.status === 'completed') && !task.verification && task.gate?.skipped !== 'no_changes')),
    run: applyTask,
    folded: foldedTasks,
  }), [readOnly, applyTask, bots, foldedTasks]);
  // A work item's card: its detail opens in the Work panel, its question
  // goes where Work's own link goes (openAsk, defined below).
  const openAskRef = useRef<(cardId: string) => void>(() => undefined);
  const openWaitingRef = useRef<(cardId: string) => void>(() => undefined);
  const openMessageRef = useRef<(workspaceId: string, cardId: string) => void>(() => undefined);
  const openItem = useCallback((n: number) => {
    useStore.getState().setBotsWorkerPanel(null);
    setOpenThread(null);
    setOpenFile(null);
    setItemAsk({ n, nonce: Date.now() });
    setSide('items');
  }, []);
  const itemsCtx = useMemo((): RowCtx['items'] => (itemBot ? {
    held: heldItems,
    prChip: (pr) => {
      const url = workCtx.prUrl(pr.taskId);
      return url ? markdown.linkChip?.(url, null) ?? null : null;
    },
    open: openItem,
    all: () => {
      useStore.getState().setBotsWorkerPanel(null);
      setOpenThread(null);
      setOpenFile(null);
      setItemAsk(null);
      setSide('items');
    },
    // A question whose card is not read yet opens the item's detail, whose
    // link finds it once read, rather than doing nothing.
    openAsk: (cardId, n) => {
      if (roomCards.some((c) => c.id === cardId)) openAskRef.current(cardId);
      else openItem(n);
    },
  } : undefined), [itemBot, heldItems, workCtx, markdown, roomCards]);
  const taskById = useMemo(() => new Map(workCtx.tasks.map((task) => [task.taskId, task])), [workCtx]);
  // A report that moved on or grew under a reader at the end keeps them there.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current && document.visibilityState !== 'hidden') pinToBottom(el);
  }, [settled, taskById]);
  const reportCtx = useMemo((): NonNullable<RowCtx['report']> => ({
    tasks: taskById,
    question: (taskId, handoffId) => roomCards.find((c) => c.kind === 'question' && c.state === 'open' && (handoffId ? c.refs?.handoffId === handoffId : c.refs?.taskId === taskId))?.id ?? null,
    openCard: (cardId) => openAskRef.current(cardId),
    openTerminal: openWorker,
    ...(readOnly ? {} : {
      ask: (text: string, botId?: string) => {
        // In a group it goes to the bot whose task it is: picked, not named
        // in the text (two bots may have one name).
        setPrefill({ text, nonce: Date.now(), added: true, ...(botId ? { to: botId } : {}) });
      },
    }),
  }), [taskById, roomCards, openWorker, readOnly]);
  const ctx: RowCtx = { report: reportCtx, t, bots, actors, api, now, readOnly, jobPort: readOnly ? undefined : jobPort, nameOf, botNames, taskTitle, requestTitle, idLabels, sent, started, onThread, onOpenBot, onCard: (cardId) => openWaitingRef.current(cardId), ...(onMessage ? { onMessage: (workspaceId, cardId) => openMessageRef.current(workspaceId, cardId) } : {}), onFold, markdown, ...(itemsCtx ? { items: itemsCtx } : {}), ...(conversation.kind === 'bot' ? { selfBot: conversation.row.bot.id } : {}), ...(cardResume ? { resume: cardResume } : {}), ...(cardApply ? { apply: cardApply } : {}), work: workCtx, onOpenFile, shownFileId: openFile?.file.id ?? null };
  // The open thread is read whole, from its first card (the cached room
  // timeline holds only its newest page), and shown from every card read
  // for the room — not only this conversation's.
  useEffect(() => {
    if (openThread && !openThread.found) void loadWholeThread(openThread.workspaceId, openThread.threadId);
  }, [openThread]);
  const threadShown = openThread && !openThread.found ? threadCards(roomCards, openThread.workspaceId, openThread.threadId) : null;
  const workPanel = workOpen && conversation.kind === 'bot' && !removedBot;
  const filesPanel = side === 'files' && conversation.kind === 'bot';
  const activityPanel = side === 'activity' && conversation.kind === 'bot' && !removedBot;
  // Look around's suggestions, while its looks are on.
  const suggested = !readOnly && look.view && look.view.settings.on && look.view.unavailable === null ? look.view : null;
  const suggestionsPanel = side === 'suggestions' && suggested !== null;
  // Drafted into the message box, unsent, marked as from a suggestion.
  const startSuggestion = (s: LookSuggestion) => {
    void look.start(s).then((ask) => {
      if (ask === null) return;
      setSide((v) => (v === 'suggestions' ? null : v));
      setPrefill({ text: ask, nonce: Date.now(), suggested: true });
    });
  };
  // The one way to the terminal of this conversation's workers: the one shown
  // last here, else one that waits on the owner, else a running one. With no
  // terminal, the tasks that wait or can resume.
  const paneWorkers: readonly { workspaceId: string; name: string; at: number }[] = tree.length > 0
    ? tree.map((r) => ({ workspaceId: r.workspaceId, name: r.title, at: r.state === 'needsYou' || r.state === 'error' ? 0 : r.state === 'running' ? 1 : 2 }))
    : workers.map((w) => ({ workspaceId: w.workspaceId, name: w.name, at: w.waiting ? 0 : 1 }));
  // One shown stays reachable when it ends in a group chat, which lists live ones only.
  const hasTerminal = paneWorkers.length > 0 || !!shown;
  const workerLabel = removedBot || (!hasTerminal && railTasks.length === 0) ? null : t(hasTerminal ? 'botsPage.worker.terminal' : 'botsPage.worker.workers');
  const lastWorker = useRef<string | null>(null);
  if (shownId) lastWorker.current = shownId;
  const openTerminal = () => {
    const pick = paneWorkers.find((w) => w.workspaceId === lastWorker.current) ?? [...paneWorkers].sort((a, b) => a.at - b.at)[0];
    if (pick) { openWorker(pick.workspaceId); return; }
    useStore.getState().setBotsWorkerPanel(null);
    setOpenThread(null);
    setOpenFile(null);
    setSide('worker');
  };
  const tasksPanel = side === 'worker' && !shown && !!workerLabel;
  // The last task went: a later one does not bring the panel back by itself.
  useEffect(() => { if (!workerLabel) setSide((v) => (v === 'worker' ? null : v)); }, [workerLabel]);
  const toggleTerminal = () => {
    if (shown) useStore.getState().setBotsWorkerPanel(null);
    else openTerminal();
  };
  // The header's one button for the panel: it closes what is open, and opens
  // the tab last used here. Tasks with no terminal come first, once.
  const lastTab = useRef<SideView | null>(null);
  if (side && side !== 'suggestions') lastTab.current = side;
  const panelOpen = !!shown || (side !== null && side !== 'suggestions');
  const togglePanel = () => {
    if (panelOpen) {
      setItemAsk(null);
      useStore.getState().setBotsWorkerPanel(null);
      setSide(null);
      return;
    }
    const tasksOnly = !!workerLabel && !hasTerminal;
    const want = lastTab.current === 'worker' && !tasksOnly ? null : lastTab.current;
    toggleSide(want ?? (tasksOnly ? 'worker' : removedBot ? 'files' : 'items'));
  };
  const toggleRef = useRef<(() => void) | null>(null);
  toggleRef.current = hasTerminal && !removedBot ? toggleTerminal : null;
  // Not while the narrow layout shows the list in the chat's place.
  useEffect(() => onToggleBotsTerminal(() => (areaRef.current?.checkVisibility?.() === false ? null : toggleRef.current)), []);
  // The tabs take the focus only in the panel a tab opened.
  useEffect(() => { byTabs.current = false; });
  const tabFor: SideView | null = shown ? 'worker' : side === 'suggestions' ? null : side;
  const sideTabs = conversation.kind !== 'bot' || removedBot || !tabFor ? undefined : (
    <SideTabs
      value={tabFor}
      focus={byTabs.current}
      {...(workerLabel ? { worker: workerLabel } : {})}
      t={t}
      onChange={(v) => {
        setItemAsk(null);
        byTabs.current = true;
        filesReturn.current = null;
        if (v === 'worker') { openTerminal(); return; }
        useStore.getState().setBotsWorkerPanel(null);
        setSide(v);
      }}
    />
  );
  const otherWork = <OtherWork workers={!shown ? paneWorkers : group ? workers.filter((w) => w.workspaceId !== shownId) : NO_WORKERS} tasks={railTasks} t={t} resumePort={resumePort} readOnly={readOnly} shownId={shownId} onOpen={openWorker} />;
  // The turns of this conversation, opened from the header's live line.
  const hereTurns = readOnly ? NO_TURNS : turns;
  const [turnsOpen, setTurnsOpen] = useState(false);
  if (turnsOpen && hereTurns.length === 0) setTurnsOpen(false);
  const barTurns = turnsOpen ? hereTurns : hereTurns.filter((turn) => turn.ahead !== undefined);
  const turnsButton = <TurnsButton turns={hereTurns} {...(conversation.kind === 'bot' ? { ownId: conversation.row.bot.id } : {})} open={turnsOpen} t={t} now={now} onToggle={() => setTurnsOpen((v) => !v)} />;
  // An item's question: its thread opens in the side panel; a question asked
  // in the 1:1 itself is scrolled to in the chat, the Work panel staying.
  // One older than the mounted rows is revealed first, then scrolled to
  // once it mounts.
  const pendingAsk = useRef<string | null>(null);
  /** The card a link led to: it is filled for a moment once in view. */
  const linked = useRef<string | null>(null);
  const scrollToCard = (cardId: string): boolean => {
    const el = cardIn(scrollRef.current, cardId);
    if (el && linked.current === cardId) {
      linked.current = null;
      showLinked(el);
    } else el?.scrollIntoView?.({ block: 'center' });
    return !!el;
  };
  const { reveal: revealRow, visible: visibleRows } = timelineWindow;
  /** Brings a card of the chat itself into view; false when it has none. */
  const showCard = useCallback((cardId: string): boolean => {
    if (scrollToCard(cardId)) return true;
    const at = shownItems.findIndex((it) => (it.kind === 'message' && it.card.id === cardId) || (it.kind === 'system' && it.cards.some((c) => c.id === cardId)) || (it.kind === 'report' && it.report.anchor.id === cardId));
    if (at < 0) return false;
    pendingAsk.current = cardId;
    revealRow(at);
    return true;
  }, [shownItems, revealRow]);
  const openAsk = useCallback((cardId: string) => {
    const card = roomCards.find((c) => c.id === cardId);
    if (card && !isConversationThread(card.threadId)) onThread(card.workspaceId, card.threadId);
    else showCard(cardId);
  }, [roomCards, onThread, showCard]);
  openAskRef.current = openAsk;
  // A waiting card stands in the chat whatever its thread (the live line).
  const openWaiting = useCallback((cardId: string) => { if (!showCard(cardId)) openAsk(cardId); }, [showCard, openAsk]);
  openWaitingRef.current = openWaiting;
  const showMessage = (cardId: string): boolean => {
    linked.current = cardId;
    const shownHere = showCard(cardId);
    // Not at its end any more, before the scroll event says so: what is read in
    // meanwhile would lead back there.
    if (shownHere && scrollRef.current) atBottom.current = atEnd(scrollRef.current);
    if (!shownHere) linked.current = null;
    // In a narrow window a side panel lies over the chat.
    else if ([...(areaRef.current?.querySelectorAll('.wmux-bots-side, .wmux-bots-worker') ?? [])].some((el) => getComputedStyle(el).position === 'absolute')) {
      useStore.getState().setBotsWorkerPanel(null);
      setOpenThread(null);
      setOpenFile(null);
      setSide(null);
    }
    return shownHere;
  };
  openMessageRef.current = (workspaceId, cardId) => { if (!showMessage(cardId)) onMessage?.({ workspaceId, cardId }); };
  const messageNonce = messageAsk?.nonce;
  useEffect(() => {
    if (!messageAsk) return;
    const { workspaceId, found } = messageAsk;
    onMessageAskTaken?.();
    if (!isConversationThread(found.threadId)) besideChat({ workspaceId, threadId: found.threadId, at: found.cardId, nonce: messageAsk.nonce });
    else if (!showMessage(found.cardId)) besideChat({ workspaceId, threadId: found.threadId, found, nonce: messageAsk.nonce });
  }, [messageNonce]);
  useEffect(() => {
    const id = pendingAsk.current;
    if (id && scrollToCard(id)) pendingAsk.current = null;
  }, [visibleRows]);
  const empty = shownItems.length === 0;
  // The owner's bubbles wear the bot's colour in its own chat.
  const hue = conversation.kind === 'bot' && !removedBot ? { '--bot-hue': botHue(conversation.row.bot.id) } as React.CSSProperties : undefined;

  return (
    <div ref={areaRef} className="wmux-bots-chat-area" style={hue} data-worker-open={shownId || openThread || openFile || workPanel || filesPanel || activityPanel || suggestionsPanel || tasksPanel ? 'true' : undefined}>
    <section className="wmux-bots-chat wmux-bots-look" data-bots-chat={conversation.id} aria-label={title}>
      <div className="wmux-bots-hero">
        <RoundButton label={t('botsPage.back')} data-bots-back className="wmux-bots-hero-back" onClick={onBack}><IconBack /></RoundButton>
        <div className="wmux-bots-who">
          <button
            type="button"
            data-bots-pill
            aria-haspopup={conversation.kind === 'room' && onEditGroup ? 'dialog' : undefined}
            title={conversation.kind === 'room' ? (onEditGroup ? t('botsPage.group.edit') : undefined) : onOpenSettings ? settingsLabel : undefined}
            onClick={() => (conversation.kind === 'bot' ? onOpenSettings?.() : onEditGroup?.())}
            disabled={removedBot || (conversation.kind === 'bot' ? !onOpenSettings : !onEditGroup)}
            className={`wmux-bots-who-open ${FOCUS_RING}`}
          >
            {conversation.kind === 'bot' ? <BotAvatar bot={conversation.row.bot} size={38} working={botPresence(conversation.row) === 'running'} /> : <RoomAvatar bots={conversation.bots} size={38} />}
            <span className="wmux-bots-who-name">{title}</span>
          </button>
          {conversation.kind === 'bot' && !removedBot && <LiveLine conversation={conversation} off={pausedView} t={t} now={now} turn={hereTurns.length > 0 ? turnsButton : null} ownTurn={hereTurns.some((turn) => turn.row.bot.id === conversation.row.bot.id)} onOpenCard={openWaiting} />}
          {group && (
            <span className="wmux-bots-who-live" {...(hereTurns.length > 0 && { 'data-bots-live': 'working' })}>
              {hereTurns.length > 0 ? <><span aria-hidden="true" className="wmux-bots-who-dot" />{turnsButton}</> : conversation.bots.length === 1 ? t('botsPage.botCountOne') : t('botsPage.botCount', { count: conversation.bots.length })}
            </span>
          )}
        </div>
        <span className="wmux-bots-hero-end">
          {tree.length > 0 && <HeadWorkers rows={tree} name={title} shownId={shownId} t={t} onOpen={openWorker} />}
          {hasTerminal && !removedBot && <RoundButton pill label={t('botsPage.worker.terminal')} title={t('botsPage.worker.terminalDesc')} open={!!shown} aria-pressed={!!shown} data-bots-terminal-open onClick={toggleTerminal} />}
          {(conversation.kind === 'bot' || (workerLabel && !hasTerminal)) && (
            <RoundButton label={t('botsPage.side.panel')} open={panelOpen} aria-pressed={panelOpen} data-bots-panel-open onClick={togglePanel}><IconSplitRight size={16} /></RoundButton>
          )}
          {conversation.kind === 'bot' && !removedBot && onOpenSettings && (
            <RoundButton label={settingsLabel} data-bots-settings onClick={onOpenSettings}><IconSliders /></RoundButton>
          )}
        </span>
      </div>

      <div className="wmux-bots-scroll-wrap">
        <div
          ref={scrollRef}
          role="log"
          aria-label={title}
          data-bots-messages
          className="wmux-bots-messages"
          onScroll={(e) => {
            const el = e.currentTarget;
            let bottom = atEnd(el);
            // The event of a jump to the end can come after more was drawn
            // (the work items are read once the chat is open): it stays there.
            const own = isOwnJump(el.scrollTop, jumpTop.current);
            jumpTop.current = null;
            if (!bottom && own && atBottom.current) {
              pinToBottom(el);
              bottom = true;
            }
            atBottom.current = bottom;
            timelineWindow.onScroll(bottom);
            if (bottom) {
              settleReports();
              setNewCount(0);
              markSeen();
            }
          }}
        >
          <div className="wmux-bots-column">
            {empty && conversation.kind === 'bot' && !removedBot && (
              <ChatIntro row={conversation.row} t={t} readOnly={readOnly} onPick={(text) => setPrefill({ text, nonce: Date.now() })} />
            )}
            {empty && conversation.kind === 'room' && (
              <p data-bots-empty-chat className="py-8 text-center text-[var(--text-muted)]">{emptyGroupLine(conversation.bots, t)}</p>
            )}
            <TimelineView items={timelineWindow.visible} ctx={ctx} group={group} onCancelWorkflow={flows.cancel} />
          </div>
        </div>
        {newCount > 0 && (
          <button type="button" data-bots-new-pill onClick={toBottom} className={`wmux-bots-new-pill ${FOCUS_RING}`}>
            {t('botsPage.chat.newCount', { count: newCount })}
          </button>
        )}
      </div>

      <div className="wmux-bots-column wmux-bots-foot">
        {/* At most one line above the box: the turn's goes first. */}
        {suggested && barTurns.length === 0 && <BotSuggestionChips view={suggested} open={side === 'suggestions'} t={t} onStart={startSuggestion} onAll={() => toggleSide('suggestions')} />}
        <TurnBar turns={barTurns} t={t} now={now} />
        {!readOnly && !removedBot && conversation.kind === 'bot' && (
          <BotParkedLine key={conversation.id} row={conversation.row} act={jobPort?.act} t={t} className="wmux-bots-parked" />
        )}
        {removedBot ? (
          <>
            <p data-bots-removed-note className="py-3 text-center text-[12px] text-[var(--text-muted)]">{t('botsPage.removedChat')}</p>
            {onClearArchived && conversation.kind === 'bot' && <ClearArchived name={conversation.row.bot.name} t={t} onClear={onClearArchived} />}
          </>
        ) : (
        <div className="wmux-bots-composer">
          <BotsComposer
            conversation={conversation}
            threadId={conversation.kind === 'bot' ? dmThreadId(conversation.row.bot.id) : conversation.threadId}
            bots={bots}
            placeholder={composerHint(conversation, cards.length, title, t)}
            shown={shownHint(composerHint(conversation, cards.length, title, t), title, t)}
            t={t}
            api={api}
            onSent={onSent}
            readOnly={readOnly}
            cards={cards}
            prefill={prefill}
            onDraftGone={look.clearDraft}
          />
        </div>
        )}
      </div>
    </section>
    {(openThread || (shownId && shown) || openFile || workPanel || filesPanel || activityPanel || suggestionsPanel || tasksPanel) && <SideSplitter areaRef={areaRef} split={split} t={t} onChange={onSplit} />}
    {openThread?.found && (
      <BotsMessagePanel key={`${openThread.found.cardId}:${openThread.nonce}`} found={openThread.found} ctx={ctx} group={conversation.kind === 'room'} onClose={() => setOpenThread(null)} style={sideStyle} />
    )}
    {openThread && threadShown && (
      <BotsThreadPanel
        key={`${openThread.workspaceId}:${openThread.threadId}:${openThread.nonce ?? ''}`}
        conversation={conversation}
        cards={threadShown}
        workspaceId={openThread.workspaceId}
        threadId={openThread.threadId}
        {...(openThread.at ? { at: openThread.at } : {})}
        ctx={ctx}
        waits={waits}
        bots={bots}
        api={api}
        readOnly={readOnly}
        onClose={() => setOpenThread(null)}
        onSent={onSent}
        style={sideStyle}
      />
    )}
    {openFile && (
      <BotsFilePanel
        key={`${openFile.workspaceId}:${openFile.file.id}`}
        open={openFile}
        api={api}
        t={t}
        onClose={() => setOpenFile(null)}
        {...(openFile.listed && { onBack: () => { filesReturn.current = openFile.file.id; setOpenFile(null); byTabs.current = false; setSide(listedIn.current); }, ...(listedIn.current === 'activity' && { backLabel: t('botsPage.activity.back') }) })}
        style={sideStyle}
      />
    )}
    {workPanel && conversation.kind === 'bot' && (
      <BotsWorkPanel
        key={conversation.row.bot.id}
        botId={conversation.row.bot.id}
        workspaceId={conversation.row.bot.workspaceId}
        {...(conversation.row.tasks ? { tasks: conversation.row.tasks } : {})}
        name={title}
        t={t}
        readOnly={readOnly}
        onClose={() => { setItemAsk(null); setSide(null); }}
        onOpenAsk={openAsk}
        {...(itemAsk ? { itemAsk } : {})}
        tabs={sideTabs}
        style={sideStyle}
      />
    )}
    {tasksPanel && (
      <aside className="wmux-bots-side wmux-bots-look" data-bots-tasks-panel aria-label={t('botsPage.worker.others')} style={sideStyle}>
        <div className="wmux-bots-worker-head">
          {sideTabs ?? <span className="min-w-0 flex-1 truncate font-semibold text-[var(--text-main)]">{t('botsPage.worker.workers')}</span>}
          <RoundButton quiet label={t('botsPage.chat.closeWorker')} data-bots-tasks-close onClick={() => setSide(null)}><IconX size={16} /></RoundButton>
        </div>
        <div className="wmux-bots-side-scroll px-4">{otherWork}</div>
      </aside>
    )}
    {suggestionsPanel && (
      <BotSuggestionsPanel
        view={suggested}
        t={t}
        onStart={startSuggestion}
        onDismiss={(s) => void look.dismiss(s)}
        onClose={() => {
          setSide(null);
          // See all goes with the last suggestion.
          (areaRef.current?.querySelector<HTMLElement>('[data-bots-suggestions-all]') ?? areaRef.current?.querySelector<HTMLElement>('[data-testid="bots-composer-input"]'))?.focus();
        }}
        style={sideStyle}
      />
    )}
    {filesPanel && conversation.kind === 'bot' && (
      <BotsFilesPanel
        key={conversation.row.bot.id}
        botId={conversation.row.bot.id}
        workspaceId={conversation.row.bot.workspaceId}
        name={title}
        t={t}
        tabs={sideTabs}
        filter={filesFilter}
        onFilter={setFilesFilter}
        onOpen={(open) => { listedIn.current = 'files'; onOpenFile(open); }}
        returnTo={filesReturn.current}
        onClose={() => setSide(null)}
        style={sideStyle}
      />
    )}
    {activityPanel && conversation.kind === 'bot' && (
      <BotsActivityPanel
        key={conversation.row.bot.id}
        botId={conversation.row.bot.id}
        workspaceId={conversation.row.bot.workspaceId}
        name={title}
        t={t}
        tabs={sideTabs}
        out={activityOut}
        onOut={setActivityOut}
        onOpenFile={(open) => { listedIn.current = 'activity'; onOpenFile(open); }}
        onOpenThread={onThread}
        {...(onOpenSettings && { onOpenSettings })}
        returnTo={filesReturn.current}
        onClose={() => setSide(null)}
        style={sideStyle}
      />
    )}
    {!openThread && shownId && shown && (
      <BotsWorkerPanel
        workspaceId={shownId}
        hosted={hostedId === shownId}
        name={shown.name}
        state={shown.state}
        attention={shown.attention}
        running={shownRunning}
        targets={shownTargets}
        {...(shown.taskId && { taskId: shown.taskId })}
        t={t}
        tabs={sideTabs}
        others={otherWork}
        onClose={() => useStore.getState().setBotsWorkerPanel(null)}
        onResume={shown.resumeTaskId && !readOnly && resumePort?.resumeWorker ? () => resumeShown(shown.resumeTaskId!) : undefined}
        stop={shownStopTaskId && stopPort.stopTask ? { taskId: shownStopTaskId, stopTask: stopPort.stopTask } : undefined}
        style={sideStyle}
      />
    )}
    </div>
  );
}

/** The Needs you home's mark, where a bot has its avatar. */
export function NeedsYouIcon() {
  return (
    <span aria-hidden="true" className="wmux-bots-needs-icon">
      <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 9.5h3l1 2h3l1-2h3" /><path d="M3.5 4.5 2.5 9.5v3h11v-3l-1-5z" /></svg>
    </span>
  );
}

const NO_SENT: Readonly<Record<string, SentTo[] | null>> = {};
const NO_STARTED: ReadonlySet<string> = new Set();

/** The Needs you home (botsNeedsYou.ts) in the chat's place: one summary
 *  line, then each bot that waits on the owner — its waiting cards drawn as
 *  in its chat and answered right here, each with where it was asked, the
 *  bot itself when an error stopped it (BotParkedLine), its blocked
 *  workflows, and its workers waiting on input. Nothing waiting: one quiet line. */
export function BotsNeedsYou({ home, roomCards, bots, t, api, now, readOnly = false, jobPort, titleOf, onOpen, onOpenWorker, onMessage, onBack }: {
  home: NeedsYouHome;
  /** Every card read, across rooms: they name threads as the chat does. */
  roomCards: readonly RoomCardData[];
  bots: readonly FactoryBotRow[];
  t: T;
  api?: RoomsApi | null;
  now?: number;
  readOnly?: boolean;
  jobPort?: Pick<FactoryBotPort, 'update'> & Partial<Pick<FactoryBotPort, 'act' | 'cancelWorkflow'>>;
  /** A conversation's name as the list shows it. */
  titleOf: (conversationId: string) => string;
  /** Opens a conversation, with a thread beside it when the card lives in one. */
  onOpen: (conversationId: string, thread?: { workspaceId: string; threadId: ThreadId }) => void;
  onOpenWorker: (botId: string, workspaceId: string) => void;
  /** Opens the message a link in a card names, in its chat. */
  onMessage?: (to: { workspaceId: string; cardId: string }) => void;
  onBack: () => void;
}): React.ReactElement {
  const actors = useStore((s) => s.roomActors);
  const nameOf = useWorkspaceNames();
  const idLabels = useIdLabels(bots, t);
  const roomThreads = useStore((s) => s.roomThreads);
  // A waiting card's thread opens in the conversation that shows the card.
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const waitingAll = useMemo(() => home.bots.flatMap((b) => b.waiting), [home]);
  const waitingCards = useMemo(() => waitingAll.map((w) => w.card), [waitingAll]);
  const onCardThread = useCallback((workspaceId: string, threadId: ThreadId) => {
    const at = waitingAll.find((w) => w.card.workspaceId === workspaceId && w.card.threadId === threadId);
    if (at) openRef.current(at.conversationId, { workspaceId, threadId });
  }, [waitingAll]);
  const markdown = useChatMarkdown(bots, waitingCards, roomThreads, onCardThread);
  // A file a waiting card carries opens beside the home, as in a chat.
  const [openFile, setOpenFile] = useState<OpenRoomFile | null>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(readSideSplit);
  const requestTitle = useMemo(() => {
    const byThread = requestTitles(roomCards);
    return (threadId: ThreadId) => byThread.get(threadId) ?? null;
  }, [roomCards]);
  const taskTitle = useMemo(() => {
    const byId = new Map<string, string>();
    for (const r of bots) for (const task of r.tasks ?? []) byId.set(task.taskId, task.title);
    return (id: string) => byId.get(id) ?? null;
  }, [bots]);
  const botNames = useMemo(() => bots.map((b) => b.bot.name), [bots]);
  // The list re-reads once the cancel lands (main says the bots changed).
  const cancelPort = jobPort?.cancelWorkflow;
  const cancelWorkflow = cancelPort && ((w: WorkflowView) => cancelPort({ botId: w.botId, workspaceId: w.workspaceId, workflowId: w.id, expectedRevision: w.revision }));
  const title = t('botsPage.needsYou.title');
  const summary = needsYouSummary(home, (c) => titleOf(c.id), t);
  return (
    <div ref={areaRef} className="wmux-bots-chat-area" data-worker-open={openFile ? 'true' : undefined}>
    <section className="wmux-bots-chat wmux-bots-look" data-bots-needs-you aria-label={title}>
      <div className="wmux-bots-hero">
        <RoundButton label={t('botsPage.back')} data-bots-back className="wmux-bots-hero-back" onClick={onBack}><IconBack /></RoundButton>
        <span className="wmux-bots-who" data-bots-needs-title>
          <span className="wmux-bots-who-open"><NeedsYouIcon /><span className="wmux-bots-who-name">{title}</span></span>
        </span>
      </div>
      <div className="wmux-bots-scroll-wrap">
        <div className="wmux-bots-messages" data-bots-messages>
          <div className="wmux-bots-column">
            <p className={home.total === 0 ? 'wmux-bots-needs-empty' : 'wmux-bots-needs-summary'} data-bots-needs-summary role="status">{summary}</p>
            {home.total === 0 && <p className="wmux-bots-needs-hint">{t('botsPage.needsYou.noneHint')}</p>}
            {home.bots.map((b) => {
              const bot = b.conversation.row.bot;
              const ctx: RowCtx = {
                t, bots, actors, api, now, readOnly, ...(readOnly || !jobPort ? {} : { jobPort }), nameOf, botNames, taskTitle, requestTitle, idLabels,
                sent: NO_SENT, started: NO_STARTED, selfBot: bot.id, markdown, ...(onMessage ? { onMessage: (workspaceId, cardId) => onMessage({ workspaceId, cardId }) } : {}), onOpenFile: setOpenFile, shownFileId: openFile?.file.id ?? null,
                onThread: (workspaceId, threadId) => onOpen(b.waiting.find((w) => w.card.threadId === threadId)?.conversationId ?? b.conversation.id, { workspaceId, threadId }),
              };
              return (
                <section key={b.conversation.id} className="wmux-bots-needs-bot" data-bots-needs-bot={bot.id} aria-label={titleOf(b.conversation.id)}>
                  <div className="wmux-bots-needs-head">
                    <BotAvatar bot={bot} size={20} />
                    <span className="min-w-0 truncate" style={botNameStyle(bot.id)}>{titleOf(b.conversation.id)}</span>
                    <span className="shrink-0 text-[var(--attention-text)]">{t('sidebar.fleetNeedsYou', { count: b.count })}</span>
                    <button type="button" data-bots-needs-open={b.conversation.id} onClick={() => onOpen(b.conversation.id)} className={`wmux-bots-work-link ml-auto ${FOCUS_RING}`}>
                      {t('botsPage.needsYou.openChat')}
                    </button>
                  </div>
                  {b.stopped && <BotParkedLine row={b.conversation.row} act={jobPort?.act} t={t} className="wmux-bots-needs-worker" />}
                  {/* An access request reads as a message with its answers, as in the 1:1. */}
                  {b.waiting.map(({ card, conversationId }) => (
                    <div key={card.id} data-bots-needs-card={card.id}>
                      {skillToReadBot(card)
                        ? <SystemLine card={card} t={t} onThread={(th) => ctx.onThread(card.workspaceId, th)} now={now} botNames={botNames} readOnly={readOnly} hideThread={card.threadId} />
                        : <MessageRow item={{ kind: 'message', key: card.id, card, continuation: false, runEnd: true, waiting: !isOwnerOnlyCard(card) }} ctx={ctx} group={false} />}
                      <button
                        type="button"
                        data-bots-needs-where={conversationId}
                        onClick={() => onOpen(conversationId, isConversationThread(card.threadId) ? undefined : { workspaceId: card.workspaceId, threadId: card.threadId })}
                        title={fullTime(card.at)}
                        className={`wmux-bots-needs-where ${FOCUS_RING}`}
                      >
                        {t('botsPage.needsYou.askedIn', { where: titleOf(conversationId), time: clockTime(card.at) })}
                      </button>
                    </div>
                  ))}
                  {b.workflows.map(({ workflow, conversationId }) => (
                    <div key={workflow.id} className="wmux-bots-needs-workflow" data-bots-needs-workflow={workflow.id}>
                      <BotsWorkflowCard workflow={workflow} t={t} onCancel={cancelWorkflow} />
                      {/* A group's is not in the bot's own chat. */}
                      {conversationId !== b.conversation.id && (
                        <button type="button" data-bots-needs-where={conversationId} onClick={() => onOpen(conversationId)} title={fullTime(workflow.createdAt)} className={`wmux-bots-needs-where ${FOCUS_RING}`}>
                          {t('botsPage.needsYou.savedIn', { where: titleOf(conversationId), time: clockTime(workflow.createdAt) })}
                        </button>
                      )}
                    </div>
                  ))}
                  {b.workers.map((r) => (
                    <div key={r.workspaceId} className="wmux-bots-needs-worker" data-bots-needs-worker={r.workspaceId}>
                      <span aria-hidden="true" className="wmux-bots-work-dot" style={{ background: r.cls === 'error' ? 'var(--accent-red)' : 'var(--attention)' }} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] text-[var(--text-main)]">{r.name}</span>
                        <span className={`block truncate text-[12px] ${r.cls === 'error' ? 'text-[var(--accent-red)]' : 'text-[var(--attention-text)]'}`}>
                          {r.cls === 'error' ? t('botsPage.needsYou.workerError') : r.firstQuestion ? t('botsPage.worker.firstQuestion') : (r.needsInput && r.summary) || t('botsPage.needsYou.workerWaits')}
                        </span>
                      </span>
                      <button type="button" data-bots-needs-worker-open={r.workspaceId} onClick={() => onOpenWorker(bot.id, r.workspaceId)} className={`wmux-bots-work-link ${FOCUS_RING}`}>
                        {t('botsPage.needsYou.openWorker')}
                      </button>
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </section>
    {openFile && <SideSplitter areaRef={areaRef} split={split} t={t} onChange={(next, done) => { setSplit(next); if (done) writeSideSplit(next); }} />}
    {openFile && (
      <BotsFilePanel
        key={`${openFile.workspaceId}:${openFile.file.id}`}
        open={openFile}
        api={api}
        t={t}
        onClose={() => setOpenFile(null)}
        style={sideWidth(split)}
      />
    )}
    </div>
  );
}
