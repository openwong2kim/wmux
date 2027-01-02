// ─── Bot skills — procedures a bot writes for itself, the owner approves ───
//
// Contract for main/factory/botSkills.ts (the store), the `skills` factory
// module (main/pipe/handlers/skill.rpc.ts), the `skill_propose` /
// `skill_read` bot tools (src/mcp/botSkills.ts) and the bot profile's Skills
// section.
//
// A skill is a procedure: how this bot does one kind of work, learned from an
// owner's correction or from a task that failed and then succeeded. Standing
// facts are not skills. Each bot keeps its own, under its own folder:
//
//   <wmuxDir>/factory/bots/<botId>/skills/<name>/
//     SKILL.md, references/     the approved version (what loads)
//     proposed/SKILL.md, proposed/references/
//                               the pending version (never loads)
//
// Each skill's state, and the content hash of the version the owner
// approved, are kept by main in its own `<wmuxDir>/factory/bot-skills.json`,
// not in the skill folder. Every load hashes the files on disk again and
// uses them only when they are the approved version. The same file counts
// each `skill_read` of an approved skill's body (its use); one unused for
// 30 days is shown stale in the profile, for the owner to archive — it
// still loads, and nothing archives it but the owner.
//
// SKILL.md is markdown with a front matter of exactly `name`, `description`
// and `version` (agentskills.io style). Writing a skill only ever creates a
// proposed version; the owner's Approve on its approval card (action
// `skill`, shared/botApproval.ts) makes it the approved one, Deny archives
// the proposal. Nothing loads before approval: the bot's wake lists its
// approved skills by name and description and `skill_read` returns an
// approved body; a worker it starts in a worktree gets copies of the approved
// skills in its `.claude/skills/bot-<name>/`, excluded from git (a research
// worker's scratch folder gets none), each front matter written again from its
// parsed fields (main/factory/skillFrontmatter.ts), never copied as the bot
// wrote it.
//
// A bot writes and reads only its own skills; main takes the bot from the
// token's binding and builds every path itself — a call never names a path.

export const BOT_SKILL_RPC = {
  /** `skill_propose`: create or update one of the caller's skills, as a
   *  proposed version that waits for the owner (SkillProposeParams). */
  propose: 'skill.propose',
  /** `skill_read`: one of the caller's approved skills, or with no name
   *  the list of them (SkillReadParams). */
  read: 'skill.read',
} as const;

/** Main-window IPC (operator only; the main window's top frame). */
export const BOT_SKILL_IPC = {
  /** One bot's skills (SkillListRequest → SkillListResult). */
  list: 'factory:skill:list',
  /** Archive one skill (SkillArchiveRequest → SkillArchiveResult). */
  archive: 'factory:skill:archive',
  /** One skill's text, for the owner to read (SkillViewRequest →
   *  SkillViewResult). Not a use: only `skill_read` counts. */
  view: 'factory:skill:view',
  /** Offer one of wmux's everyday skills to a bot (SkillOfferRequest →
   *  SkillOfferResult): an approval card in its 1:1. */
  offer: 'factory:skill:offer',
  /** Open the window that shows a skill whole for the owner's approval
   *  (SkillWindowOpenRequest → SkillWindowOpenResult), and their one press
   *  (SkillWindowDecideRequest → SkillWindowDecideResult). */
  windowOpen: 'factory:skill:window-open',
  windowDecide: 'factory:skill:window-decide',
  /** The owner's own skills (main/factory/skillLibrary.ts): the list, one
   *  read from a file or folder they pick (SkillPickRequest → SkillPickResult),
   *  kept (SkillKeepRequest), or removed ({id}). */
  overview: 'factory:skill:overview',
  library: 'factory:skill:library',
  libraryPick: 'factory:skill:library-pick',
  libraryKeep: 'factory:skill:library-keep',
  libraryRemove: 'factory:skill:library-remove',
} as const;

export const SKILL_LIMITS = {
  NAME_MAX: 64,
  DESCRIPTION_MAX: 300,
  VERSION_MAX: 32,
  /** SKILL.md, front matter included. */
  BODY_MAX: 16 * 1024,
  /** One reference file. */
  REFERENCE_MAX: 16 * 1024,
  REFERENCES_MAX: 8,
  /** Every reference of one skill together. */
  REFERENCES_TOTAL_MAX: 64 * 1024,
  /** Skills one bot keeps (archived ones included). */
  PER_BOT: 40,
  REASON_MAX: 300,
  /** The change a proposal shows on the owner's card (every character of
   *  it is shown there): a new skill is all new lines, an update its hunks.
   *  Below ROOM_LIMITS.CARD_BODY_MAX less the card's other lines. */
  DIFF_MAX: 7000,
} as const;

/** A skill's name: a lowercase slug — no separator, no dot, so never `..`
 *  — and never a Windows device name (con, prn, aux, nul, com0-9, lpt0-9),
 *  which no folder on Windows can be called. */
export const SKILL_NAME_RE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)[a-z0-9][a-z0-9-]{0,63}$/;

/** A reference file's name: a slug with a .md or .txt extension, whose
 *  stem is never a Windows device name (`con.md` is reserved too). */
export const SKILL_REFERENCE_NAME_RE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.)[a-z0-9][a-z0-9_-]{0,63}\.(md|txt)$/;

/** `MAJOR.MINOR.PATCH`. */
export const SKILL_VERSION_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** The front matter keys a SKILL.md carries, all required. */
export const SKILL_FRONTMATTER_KEYS = ['name', 'description', 'version'] as const;

/** proposed: written, never approved yet. approved: its approved version
 *  loads (an update may wait beside it). archived: nothing loads. */
export type SkillState = 'proposed' | 'approved' | 'archived';

export interface SkillReferenceInput {
  name: string;
  content: string;
}

/** `skill.propose` params (the bot comes from the binding). */
export interface SkillProposeParams {
  /** The skill's name; equal to the front matter's. */
  name: string;
  /** The whole SKILL.md: front matter, then the procedure. */
  content: string;
  /** The full set of reference files of this version (replaces the last). */
  references?: SkillReferenceInput[];
  /** The bot's one line to the owner: what it learned and from what. */
  reason: string;
}

/** `skill.read` params: a skill, or one of its reference files; no name
 *  lists the approved skills. */
export interface SkillReadParams {
  name?: string;
  reference?: string;
}

/** One skill as the owner's profile and the bot's tools see it. */
export interface BotSkillView {
  name: string;
  state: SkillState;
  /** The approved version's front matter. */
  description?: string;
  version?: string;
  /** A proposed version waits for the owner. */
  proposed?: { version: string; description: string; approvalId?: string; at: number };
  approvedAt?: number;
  /** The approved version's files on disk are not the ones the owner
   *  approved: nothing of it loads until a new proposal is approved. */
  changed?: true;
  /** How many times `skill_read` returned its body, and when last. */
  useCount?: number;
  lastUsedAt?: number;
  /** Unused for SKILL_STALE_AFTER_MS (skillIsStale): a hint for the owner's
   *  Archive only — it still loads. */
  stale?: true;
  /** The approved version holds the value of a key stored since: a hint for
   *  the owner only — it still loads. */
  holdsKey?: true;
  /** The approved version holds an inline command: the bot reads it, its
   *  workers get no copy. */
  notForWorkers?: true;
  /** The approved version before this one is kept: the owner can go back. */
  earlier?: { version: string; at: number };
  updatedAt: number;
}

/** What a wake lists of one approved skill. */
export interface SkillIndexEntry {
  name: string;
  description: string;
  /** Its workers get no copy (BotSkillView.notForWorkers). */
  notForWorkers?: true;
}

export interface SkillListRequest { botId: string; }
export type SkillListResult = { ok: true; skills: BotSkillView[]; reviews?: SkillReviewView[] } | { ok: false; error: string };
export interface SkillArchiveRequest { botId: string; name: string; }
export type SkillArchiveResult = { ok: true; skill: BotSkillView } | { ok: false; error: string };

/** wmux's own sentences on a skill's approval card, as the card stores them.
 *  The app shows them in its language (roomFormat.ts skillCardText). */
export const SKILL_CARD_LINES = {
  add: 'Approve to load this skill in the bot\'s wakes and its workers; Deny archives it.',
  update: 'Approve to load this version in place of the approved one; Deny keeps the approved one and archives this proposal.',
  template: 'This skill comes with the recipe you picked. Nothing loads until you approve it.',
  everyday: 'You picked this skill for the bot. Nothing loads until you approve it.',
  ownerAsked: 'This conversation has read outside text (a pull request, an issue, CI, or work that read them), so nothing it asks for that stays is saved without you. Check that this is what you asked for. Your message:',
  signedIn: 'The text below may hold something from an app you are signed in to. Once saved, later conversations have it and can search the web with it.',
  address: 'The bot wrote this address itself, and wmux would open it at every look. Check that it is the page you asked for.',
  addressPasted: 'This address may be from something you quoted or pasted, and not in words of your own. wmux would open it at every look. Check that it is the page you want.',
  message: 'Your message:',
  yourAsk: 'Nothing this conversation asks for that stays is saved without you. Check that this is what you asked for. Your message:',
  partly: 'The bot read only the first part of a page in this conversation: wmux gives it the start of a long page. If the skill is from that page, it may miss the rest.',
} as const;

/** wmux's own words on the card of a note or a profile entry, as the card
 *  stores them (main/factory/approvals.ts); shown like SKILL_CARD_LINES. */
export const MEMORY_CARD_WORDS = {
  profileAdd: 'Add this to your profile?',
  profileReplace: 'Change this in your profile?',
  profileRemove: 'Remove this from your profile?',
  peopleAdd: 'Add this to your people?',
  peopleReplace: 'Change this in your people?',
  peopleRemove: 'Remove this from your people?',
  notesAdd: 'Add this to the bot\'s notes?',
  notesReplace: 'Change this in the bot\'s notes?',
  notesRemove: 'Remove this from the bot\'s notes?',
  add: 'Approve to add this entry; Deny drops it.',
  replace: 'Approve to replace this entry; Deny keeps it as it is.',
  remove: 'Approve to remove this entry; Deny keeps it.',
  profile: 'Every bot of yours reads your profile when its session starts.',
  people: 'Every bot of yours reads your people when its session starts.',
  notes: 'This bot reads its notes when its session starts.',
  now: 'Now:',
  becomes: 'Becomes:',
} as const;

/** The window a long skill is approved in (main/factory/skillReviews.ts). */
export const SKILL_WINDOW_LIMITS = {
  /** Long proposals one bot may have waiting. */
  WAITING_PER_BOT: 5,
  WAITING_TTL_MS: 24 * 3600_000,
  /** Body and references together of a proposal that came from outside: what
   *  the owner is to read to its end. */
  OUTSIDE_BYTES_MAX: 32 * 1024,
  /** Lines worth a look named in a window. */
  LINES_MAX: 40,
  /** A decided one's record (no text). */
  RETAIN_MS: 30 * 24 * 3600_000,
  /** How long an open window may be decided. */
  TOKEN_TTL_MS: 30 * 60_000,
  /** The versions before the current ones, of one bot together. */
  EARLIER_BYTES_PER_BOT: 1024 * 1024,
  BOTS_MAX: 50,
} as const;

/** A long proposal that waits for the owner to read it. */
export interface SkillReviewView { id: string; name: string; version: string; description: string; at: number; }

/** `review`: a waiting proposal. `give`: a skill the bot has, for other bots.
 *  `back`: the version it had before. `library`: one of the owner's own.
 *  `ready`: one that comes with wmux, in the app's language. */
export type SkillWindowOpenRequest = { kind: 'review' | 'library'; id: string } | { kind: 'ready'; name: string; locale: string } | { kind: 'give' | 'back'; botId: string; name: string };
/** A bot the skill can go to, and what it has of that name now. `waits`: the
 *  version of a proposal of its own that waits, which the press drops. */
export interface SkillWindowBot { botId: string; name: string; has?: string; same?: true; changed?: true; waits?: string; }
export interface SkillWindowView {
  token: string;
  kind: 'proposal' | 'give' | 'back' | 'library';
  /** The bot it is about: its proposal, or the one that has it; empty for
   *  one of the owner's own. */
  botId: string;
  name: string;
  version: string;
  description: string;
  hash: string;
  /** The bot's own line about a proposal. */
  reason?: string;
  /** The file or folder it was read from: text from outside. */
  source?: string;
  /** The text is one that comes with wmux: shown under its title. */
  ready?: true;
  /** `outside`: it came with a file, from another app, or was asked for in a
   *  conversation that had read outside text. `unknown`: no record is left. */
  origin?: 'outside' | 'unknown';
  /** Asked for in a conversation that may hold something from a signed-in app. */
  maybeSignedIn?: true;
  /** The owner's message a proposal from outside was asked for in: it shows
   *  that they wrote, not that they asked for this. */
  asked?: string;
  /** Pages the bot read only the start of before it wrote this. */
  partly?: string[];
  /** With origin `outside`, read to its end before the press: each file is
   *  scrolled through, and these lines come first. */
  lines?: SkillWindowLine[];
  /** How many more such lines there are than `lines` names. */
  moreLines?: number;
  /** `back`: the other bots that still have the version being left. */
  stillHave?: string[];
  /** Every file whole: SKILL.md first, then its references. */
  files: Array<{ name: string; content: string; bytes: number }>;
  /** What changes against the version `botId` has; absent when it has none. */
  diff?: string;
  bots: SkillWindowBot[];
}
/** A line of a text from outside that is worth a look before the rest.
 *  `steers`: it reads like an order to the bot itself (memoryGuard.ts). */
export interface SkillWindowLine { file: string; line: number; kind: 'pipe-to-shell' | 'sudo' | 'sends-file' | 'steers'; }
export type SkillWindowOpenResult = { ok: true; window: SkillWindowView } | { ok: false; error: string };
/** `botIds`: every bot the owner ticked; none with `deny`, which turns a
 *  proposal down. */
export interface SkillWindowDecideRequest { token: string; hash: string; botIds: string[]; deny?: boolean; }
export interface SkillWindowResult { botId: string; ok: boolean; error?: string; }
export type SkillWindowDecideResult = { ok: true; results: SkillWindowResult[] } | { ok: false; error: string };

/** The owner's own skills: read from a file or a folder on this computer,
 *  given to bots in the skill window. Keeping one approves nothing. */
export const SKILL_LIBRARY_LIMITS = {
  SKILLS_MAX: 100,
  /** What is looked at in a folder: entries, and folders below it. */
  ENTRIES_MAX: 300,
  /** A pick that takes longer is given up. */
  READ_MS: 10_000,
  DEPTH_MAX: 3,
  /** Files named in the list of what is left out, and of links. */
  LISTED_MAX: 40,
  /** How long one that was read may be kept. */
  TOKEN_TTL_MS: 30 * 60_000,
} as const;

export interface LibrarySkillView { id: string; name: string; version: string; description: string; source: string; addedAt: number; license?: string; }
/** `unread`: how many kept files could not be read. */
export type SkillLibraryResult = { ok: true; skills: LibrarySkillView[]; unread?: number } | { ok: false; error: string };
export interface SkillPickRequest { what: 'file' | 'folder'; }
/** Why a file of the folder is not part of the skill. */
export type SkillLeftOutWhy = 'script' | 'kind' | 'too-big' | 'too-many' | 'same-name' | 'link' | 'never-read' | 'licence' | 'unreadable';
/** One read, before it is kept: held in main under `token`. */
export interface SkillDraftView {
  token: string;
  name: string;
  version: string;
  source: string;
  /** The description as written, and what fits (SKILL_LIMITS.DESCRIPTION_MAX). */
  described: string;
  description: string;
  files: Array<{ name: string; content: string; bytes: number }>;
  /** A document that has another name here. */
  renamed: Array<{ from: string; to: string }>;
  leftOut: Array<{ file: string; why: SkillLeftOutWhy; bytes?: number }>;
  /** A script is among what is left out. */
  scripts?: true;
  /** The folder holds more than is looked at. */
  partly?: true;
  /** How many more there are than each list names. */
  more: { leftOut: number; named: number; lines: number };
  /** Files the text names by a path that is not in the skill. */
  named: string[];
  /** Invisible characters taken out. */
  hidden: number;
  /** Lines worth a look: a download run at once, sudo, a file sent away. */
  lines: Array<{ file: string; line: number; kind: 'pipe-to-shell' | 'sudo' | 'sends-file' }>;
  /** Header keys not used here; `asks`: tools it asks for, which it does not get. */
  dropped: string[];
  asks?: string;
  license?: string;
  /** One of this name is kept already: this one takes its place. */
  replaces?: string;
}
export type SkillPickResult = { ok: true; draft: SkillDraftView } | { ok: false; error: string; cancelled?: true };
export interface SkillKeepRequest { token: string; description: string; }
export type SkillKeepResult = { ok: true; skill: LibrarySkillView } | { ok: false; error: string };

/** `name`: one of shared/botEverydaySkills.ts; main holds the text. */
/** `locale`: the window's language now; session.json has it only after its
 *  next save. */
export interface SkillOfferRequest { botId: string; name: string; locale?: string; }
export type SkillOfferResult = { ok: true } | { ok: false; error: string };

export interface SkillViewRequest { botId: string; name: string; }
/** One version's text: the whole SKILL.md and its reference files. */
export interface SkillText { content: string; references: SkillReferenceInput[]; }
/** `approved`: the text the owner approved, absent when the files on disk are
 *  no longer that version (main keeps its hash, not a copy). `proposed`: the
 *  text on the open approval card, absent when none waits or its files are
 *  not the ones on the card. */
export type SkillViewResult = { ok: true; skill: BotSkillView; approved?: SkillText; proposed?: SkillText } | { ok: false; error: string };

/** An approved skill neither approved nor used for this long is stale. */
export const SKILL_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** Stale: approved, approved at least SKILL_STALE_AFTER_MS ago (a new or
 *  updated skill gets that long), and not used since that long. Pure. */
export function skillIsStale(s: Pick<BotSkillView, 'state' | 'approvedAt' | 'lastUsedAt'>, now: number): boolean {
  if (s.state !== 'approved' || s.approvedAt === undefined) return false;
  return now - Math.max(s.approvedAt, s.lastUsedAt ?? 0) >= SKILL_STALE_AFTER_MS;
}

/** The folder name of a bot's skill copied into a worker's worktree. */
export function workerSkillDirName(name: string): string {
  return `bot-${name}`;
}

/** The `info/exclude` line that keeps those copies out of git. */
export const WORKER_SKILLS_EXCLUDE_LINE = '/.claude/skills/bot-*/';

export interface SkillFrontmatter {
  name: string;
  description: string;
  version: string;
}

/** a > b for two SKILL_VERSION_RE versions. Pure. */
export function skillVersionNewer(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i];
  }
  return false;
}

/** Every bot's approved skills as recorded, for the Skills page: their files
 *  are not read, so one changed on disk shows only in the bot's settings. */
export interface BotSkillsOverview {
  botId: string;
  name: string;
  /** `ready`: the text is one that comes with wmux. */
  skills: Array<{ name: string; version: string; ready?: true }>;
}

export type SkillOverviewResult = { ok: true; bots: BotSkillsOverview[] } | { ok: false; error: string };

/** Above this many the Skills page advises fewer. */
export const SKILLS_PER_BOT_ADVISED = 15;
