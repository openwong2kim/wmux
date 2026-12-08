// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-import.ts), MIT
//
// ─── Bring over a bot from OpenClaw or Hermes ──────────────────────────────
//
// Main finds the bots another app keeps on this computer
// (main/factory/botImportApps.ts) and turns one into a bot file's document,
// which then takes the bot file's whole path (shared/botPackage.ts): the
// same preview, the same checks, added off with each skill on its own
// approval card. The renderer never sends a path: it gets entries with a
// key, behind a token bound to its window.

export const BOT_IMPORT_APPS = ['openclaw', 'hermes'] as const;
export type BotImportApp = (typeof BOT_IMPORT_APPS)[number];

export const BOT_IMPORT_APP_NAMES: Readonly<Record<BotImportApp, string>> = { openclaw: 'OpenClaw', hermes: 'Hermes' };

export const BOT_IMPORT_APP_LIMITS = {
  /** Bots listed per app. */
  PER_APP: 24,
  /** One source of the job (SOUL.md, IDENTITY.md, AGENTS.md), in bytes. */
  JOB_SOURCE_BYTES: 8 * 1024,
  /** Reference files offered beside one SKILL.md. */
  REFERENCES: 8,
} as const;

/** One bot found, as the list shows it. */
export interface BotImportAppEntry {
  /** Stable for this folder (a hash of the app and its real path). */
  key: string;
  app: BotImportApp;
  name: string;
  /** The folder, with `~` for home. */
  shownPath: string;
  /** Its app's folder came from $OPENCLAW_STATE_DIR or $HERMES_HOME. */
  fromEnv?: string;
  /** A bot here was already brought over from this folder. */
  importedAs?: { botId: string; name: string };
  /** A bot here runs on this Hermes profile (My Hermes): not offered. */
  usedBy?: { botId: string; name: string };
}

export type BotImportAppsListResult =
  | { ok: true; token: string; entries: BotImportAppEntry[]; looked: string[] }
  | { ok: false; code: 'refused' | 'not_started'; message: string };

export interface BotImportAppsPickRequest {
  token: string;
  key: string;
}

/** Where a bot brought over came from, kept on it ("Already added as"). */
export interface BotImportedFrom {
  app: BotImportApp;
  /** 64 hex. */
  key: string;
}

const IMPORTED_KEY_RE = /^[0-9a-f]{64}$/;

/** The stored field, or null. Pure. */
export function parseImportedFrom(v: unknown): BotImportedFrom | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { app, key } = v as Record<string, unknown>;
  return (BOT_IMPORT_APPS as readonly unknown[]).includes(app) && typeof key === 'string' && IMPORTED_KEY_RE.test(key) ? { app: app as BotImportApp, key } : null;
}

/** A bot name from a folder id: "research-desk" → "Research desk". Pure. */
export function botNameFromId(id: string): string {
  const words = id.replace(/[-_.]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Bot';
}
