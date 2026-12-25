// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-look-around.ts), MIT
//
// ─── Look around: a bot looks, read-only, and suggests next steps ──────────
//
// Per bot, off by default: on a schedule (or Look now) a Claude bot runs a
// turn that can only read its repository, its connected folders and this workspace, and leaves at
// most LOOK_LIMITS.PER_LOOK suggestions. The owner's Start drafts one into
// the bot's message box, unsent; Dismiss hides it for a while. Main keeps
// the settings, runs and suggestions (main/factory/lookAround.ts).

/** The bot's one look-around tool (main/pipe/handlers/look.rpc.ts). */
export const LOOK_RPC = {
  /** `look_suggest`: one next step, in a look turn only (LookSuggestParams). */
  suggest: 'look.suggest',
} as const;

export interface LookSuggestParams {
  title: string;
  why: string;
  ask: string;
  link?: string;
}

export type LookSuggestResult = { ok: true; kept: number } | { ok: false; code: 'not_bot' | 'not_a_look' | 'too_many' | 'invalid'; message: string };

export const LOOK_EVERY = ['every4h', 'every2h', 'twiceDaily', 'mornings'] as const;
export type LookEvery = (typeof LOOK_EVERY)[number];

export const LOOK_LIMITS = {
  PER_LOOK: 5,
  TITLE_MAX: 80,
  WHY_MAX: 400,
  ASK_MAX: 2000,
  FOCUS_MAX: 500,
  /** A look is stopped after this long. */
  TURN_MS: 10 * 60_000,
  /** Open suggestions expire. */
  OPEN_MS: 3 * 24 * 3_600_000,
  /** A dismissed link or title stays hidden. */
  DISMISS_MS: 30 * 24 * 3_600_000,
  /** Engine errors in a row that turn it off. */
  FAILURES_OFF: 10,
} as const;

/** The local hours each preset looks at (minutes past midnight). */
export const LOOK_SLOTS: Readonly<Record<LookEvery, readonly number[]>> = {
  every4h: [8 * 60, 12 * 60, 16 * 60, 20 * 60],
  every2h: [8 * 60, 10 * 60, 12 * 60, 14 * 60, 16 * 60, 18 * 60, 20 * 60],
  twiceDaily: [8 * 60, 13 * 60],
  mornings: [8 * 60],
};

export interface LookSettings {
  on: boolean;
  every: LookEvery;
  weekdaysOnly: boolean;
  /** What to look for, in the owner's words (optional). */
  focus?: string;
}

export const DEFAULT_LOOK_SETTINGS: LookSettings = { on: false, every: 'every4h', weekdaysOnly: true };

/** One next step a look suggests. Its text came from what the bot read. */
export interface LookSuggestion {
  id: string;
  botId: string;
  title: string;
  why: string;
  /** What Start drafts into the bot's message box. */
  ask: string;
  /** A pull request, issue or CI run of the bot's own repository. */
  link?: string;
  createdAt: number;
  /** The look had read a folder the owner keeps out of web searches. */
  noSearch?: true;
  /** The connected folders the look had read: disconnecting one clears it. */
  folders?: string[];
  /** Where its words come from, the bot's saved texts among them
   *  (conversationMarks.ts foldersOfWords). */
  from?: string[];
  /** Scan hits on its text, shown as warnings beside it. */
  warnings?: Array<'pipe-to-shell' | 'sudo' | 'sends-file' | 'hidden-unicode'>;
}

/** The last look, as the settings show it. */
export interface LookRun {
  at: number;
  ms: number;
  suggestions: number;
  outcome: 'ok' | 'failed' | 'stopped';
}

/** A bot's look-around state, as the renderer reads it. */
export interface LookView {
  settings: LookSettings;
  /** Why it cannot be turned on for this bot, or null (`no_repo`: it has
   *  no repository, and no connected folder it may read: none is connected, or
   *  its file tools are switched off). */
  unavailable: null | 'engine' | 'no_repo' | 'guest';
  running: boolean;
  lastRun?: LookRun;
  nextAt?: number;
  suggestions: LookSuggestion[];
}

// ── The main window's look-around calls (lookAround.handler.ts) ─────────────

export type LookRefusal = { ok: false; code: 'refused' | 'not_found' | 'unavailable' | 'running' | 'off'; message: string };
export type LookViewResult = { ok: true; view: LookView } | LookRefusal;
export type LookSettingsResult = { ok: true; view: LookView } | LookRefusal;
export type LookActionResult = { ok: true } | LookRefusal;
/** Start: the ask to draft into the bot's message box. */
export type LookStartResult = { ok: true; ask: string } | LookRefusal;

/** Whether `text` still holds a drafted ask's words: not empty, and some run
 *  of the draft (12 characters, or all of a shorter one) is in it. Pure. */
export function sharesDraftWords(draft: string, text: string): boolean {
  if (!text.trim() || !draft) return false;
  const k = Math.min(12, draft.length);
  for (let i = 0; i + k <= draft.length; i++) if (text.includes(draft.slice(i, i + k))) return true;
  return false;
}
