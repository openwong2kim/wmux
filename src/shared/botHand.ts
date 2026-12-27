// ─── Hand panes to a bot: the shared contract ──────────────────────────────
//
// The owner hands a bot listed panes of one workspace for a while, each at a
// level:
//   watch  the bot reads the pane's screen (terminal_read);
//   drive  watch, plus one wrapped text message at a time to the agent in
//          the pane (pane_send), through the gated submit. Never a key.
// A grant is made, extended and taken back from the wmux window only
// (BOT_HAND_IPC, the main-window sender), lives in main's memory, and ends
// at the first of: take back, its end time, the pane closing, the pane's
// agent changing, the owner stopping the bot's work, the bot being
// disabled, parked or deleted, the bots switch going off, or an app restart.
import { neutralName } from './typedLineName';

export type HandLevel = 'watch' | 'drive';

export const HAND_LEVELS: readonly HandLevel[] = ['watch', 'drive'];

export const HAND_LIMITS = {
  /** Panes one grant lists. */
  PANES_MAX: 16,
  /** Characters of one pane_send text, after control characters are dropped. */
  TEXT_MAX: 2_000,
  /** Sends a grant's log keeps (newest kept). */
  LOG_MAX: 50,
  /** The longest a grant may run from now; there is no "forever". */
  UNTIL_MAX_MS: 24 * 3_600_000,
  /** The shortest. */
  UNTIL_MIN_MS: 60_000,
} as const;

/** Default lengths offered when a grant is made, per level. */
export const HAND_DEFAULT_MS: Readonly<Record<HandLevel, number>> = {
  watch: 2 * 3_600_000,
  drive: 30 * 60_000,
};

/** Why a grant ended. */
export type HandEndReason =
  | 'taken_back'
  | 'expired'
  | 'pane_closed'
  | 'agent_changed'
  | 'bot_off'
  | 'bots_off';

export interface HandedPane {
  ptyId: string;
  level: HandLevel;
  /** The pane's `#tag` when it had one at grant time. */
  tag?: string;
  /** The agent session in the pane at grant time; absent for a shell. */
  incarnationId?: string;
}

/** One send the bot made (or tried) through a drive grant. */
export interface HandLogEntry {
  at: number;
  ptyId: string;
  /** The text as typed, after control characters were dropped. */
  text: string;
  ok: boolean;
  /** The refusal's reason when not ok. */
  reason?: string;
}

export interface HandGrant {
  grantId: string;
  botId: string;
  workspaceId: string;
  panes: HandedPane[];
  createdAt: number;
  until: number;
  log: HandLogEntry[];
}

/** What the window sends to make a grant. */
export interface HandGrantRequest {
  botId: string;
  workspaceId: string;
  /** `tag`: the pane's `#tag` as the window shows it, if any. */
  panes: Array<{ ptyId: string; level: HandLevel; tag?: string }>;
  until: number;
}

export type HandRefusalCode =
  | 'not_authorized'
  | 'invalid_argument'
  | 'not_found'
  | 'not_handed'
  | 'watch_only'
  | 'expired'
  | 'agent_changed'
  | 'not_an_agent'
  | 'read_other_pane'
  | 'not_owner_words'
  | 'tainted'
  | 'drive_refused'
  | 'user_typing'
  | 'busy'
  | 'gate';

export type HandResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; code: HandRefusalCode; message: string };

/** Main-window IPC (the owner only). */
export const BOT_HAND_IPC = {
  list: 'factory:hand:list',
  grant: 'factory:hand:grant',
  extend: 'factory:hand:extend',
  takeBack: 'factory:hand:takeBack',
  /** What each pane of a workspace can be handed as (the dialog). */
  check: 'factory:hand:check',
} as const;

/** Why a pane cannot be handed at the Drive level. */
export type HandNoDrive = 'no_agent' | 'bypass' | 'pointer' | 'app' | 'key' | 'unchecked';

/** One pane's answer to `check`, from main (the dialog shows it; `grant`
 *  applies the same rule). */
export interface HandPaneCheck {
  ptyId: string;
  /** Live in the asked workspace, with its agent state read. */
  live: boolean;
  canDrive: boolean;
  noDrive?: HandNoDrive;
  /** With `app`: the connections its agent was given and the bot does not have. */
  apps?: string[];
  /** With `key`: the keys its agent holds that ask the owner before each use. */
  keys?: string[];
}

/** The end times the dialog offers, by level (`tonight` is 23:59 local). */
export const HAND_DURATIONS = ['30m', '2h', 'tonight'] as const;
export type HandDuration = (typeof HAND_DURATIONS)[number];

/** The end time a duration choice means at `now`, or null when it is not
 *  one `handUntilValid` takes (tonight with under a minute left). Pure. */
export function handUntilFor(choice: HandDuration, now: number): number | null {
  if (choice === '30m') return now + 30 * 60_000;
  if (choice === '2h') return now + 2 * 3_600_000;
  const d = new Date(now);
  d.setHours(23, 59, 0, 0);
  const until = d.getTime();
  return handUntilValid(until, now) ? until : null;
}

/** The RPC method behind a bot's pane_send. */
export const PANE_SEND_RPC = 'bot.paneSend' as const;

/**
 * A bot's text with every control character dropped but the newline: C0
 * (tab and carriage return included), DEL and C1 (so `\x9b`, a one-byte
 * CSI, never reaches the terminal). Pure.
 */
export function handTextClean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');
}

/** The message as the pane's agent reads it: one header line, then the
 *  text. The header comes first so a leading `!` or `/` is never the
 *  start of what is pasted. Pure. */
export function handSendText(botName: string, text: string): string {
  const name = botName.trim() ? neutralName(botName) : 'the bot';
  return `[wmux] ${name}, the bot your owner handed this pane, writes:\n${text.trim()}`;
}

/** Whether `until` is an end the owner may pick at `now`. Pure. */
export function handUntilValid(until: unknown, now: number): until is number {
  return typeof until === 'number'
    && Number.isFinite(until)
    && until - now >= HAND_LIMITS.UNTIL_MIN_MS
    && until - now <= HAND_LIMITS.UNTIL_MAX_MS;
}
