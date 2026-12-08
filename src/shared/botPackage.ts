// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-package.ts), MIT
//
// ─── A bot as a file: export to one, add a bot from one ─────────────────────
//
// Contract for main/factory/botPackage.ts (the build, the parse with the
// store's own validators, the add), the factory IPC and the export and
// "Add from a file…" dialogs.
//
// The file is one UTF-8 JSON document, `<name>.wmuxbot`, at most
// BOT_PACKAGE_LIMITS.BYTES:
//
//   { "format": "wmux.bot", "version": 1,
//     "bot": { name, job?, template, engine, triggers, budget?, recipe? },
//     "avatar"?: "data:image/png;base64,…",
//     "skills": [ { name, skill: <SKILL.md>, references: [ { name, text } ] } ],
//     "connections"?: [ <connector preset id> ] }
//
// It never carries the bot's repository, workspace, id, notes, Gmail and
// Calendar rules, conversations or any key: the export path reads none of
// them. Every part of it is a field: no file path ever comes from a file.
// A file someone else made is outside text: the bot it adds arrives off,
// each skill waits on its own approval card, and no connection is ticked.

import type { BotTemplate, BotTrigger } from './bot';
import type { BotImportApp } from './botImportApps';
import type { BotTextFlagKind } from './botTextScan';

export const BOT_PACKAGE_FORMAT = 'wmux.bot';
export const BOT_PACKAGE_VERSION = 1;
export const BOT_PACKAGE_EXTENSION = 'wmuxbot';

export const BOT_PACKAGE_LIMITS = {
  /** Bytes read from a file, whatever its size says. */
  BYTES: 512 * 1024,
  /** Nesting of the JSON document. */
  DEPTH: 8,
  /** Any one array in it. */
  ARRAY: 200,
  /** Skills one file offers: the approval cards one bot may have waiting. */
  SKILLS: 20,
  CONNECTIONS: 32,
  /** How long a parsed file waits for the owner's Add. */
  TOKEN_TTL_MS: 10 * 60_000,
} as const;

export type BotPackageEngine = { kind: 'claude-sdk'; model?: string; effort?: string } | { kind: 'hermes-managed' };

export interface BotPackageSkill {
  name: string;
  /** The SKILL.md text. */
  skill: string;
  references: Array<{ name: string; text: string }>;
}

export interface BotPackageDoc {
  format: typeof BOT_PACKAGE_FORMAT;
  version: typeof BOT_PACKAGE_VERSION;
  bot: {
    name: string;
    job?: string;
    template: BotTemplate;
    engine: BotPackageEngine;
    triggers: BotTrigger[];
    recipe?: string;
  };
  avatar?: string;
  skills: BotPackageSkill[];
  connections?: string[];
}

/** A scan hit as the preview shows it: where, which kind, which line. */
export interface BotPackageWarning {
  /** 'job', or 'skill <name>' / 'skill <name> · <reference>'. */
  where: string;
  /** 'instruction': memoryGuard found an instruction-shaped line. */
  kind: Exclude<BotTextFlagKind, 'secret'> | 'instruction';
  line: number;
}

/** What the owner sees before Add. */
export interface BotImportPreview {
  /** The file's base name, for the cards. */
  fileName: string;
  /** Where it came from: a file, or another app's bot on this computer
   *  (shared/botImportApps.ts), with the folder shown (`~` for home). */
  source?: { kind: 'file' } | { kind: 'app'; app: BotImportApp; shownPath: string };
  /** The job was cut to fit (at a paragraph). */
  jobShortened?: true;
  name: string;
  job?: string;
  template: BotTemplate;
  engine: BotPackageEngine;
  triggers: BotTrigger[];
  avatar?: string;
  /** Each comes as an approval card. */
  skills: Array<{ name: string; description: string }>;
  /** Dropped, with why ("too big for its card", "not a valid skill"). */
  droppedSkills: Array<{ name: string; why: string }>;
  /** Connector preset ids it names, for the owner to set up. */
  connections: string[];
  /** Keys and fields left out (unknown to this build, or refused). */
  notIncluded: string[];
  warnings: BotPackageWarning[];
}

export type BotImportPickResult =
  | { ok: true; token: string; preview: BotImportPreview }
  | { ok: false; code: 'cancelled' | 'invalid' | 'refused' | 'not_started' | 'expired'; message: string };

export interface BotImportRequest {
  token: string;
  workspaceId: string;
}

export type BotImportResult =
  | { ok: true; botId: string; skillsOffered: number; skillsTotal: number }
  | { ok: false; code: string; message: string };

/** What an export would write, shown before Save. */
export interface BotExportPreview {
  name: string;
  job?: string;
  triggers: number;
  avatar: boolean;
  skills: string[];
  connections: string[];
  notIncluded: string[];
  /** Why it cannot be exported (a key in it), naming where. */
  refusal?: string;
}

export type BotExportPreviewResult = { ok: true; preview: BotExportPreview } | { ok: false; code: string; message: string };
export type BotExportResult = { ok: true; fileName: string } | { ok: false; code: 'cancelled' | 'refused' | 'invalid' | 'write_failed' | 'not_started'; message: string };

const DROPPED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** The document as JSON, safely: at most BYTES of text, keys that could
 *  reach a prototype dropped, nesting and arrays bounded. Null when it is
 *  not JSON or breaks a bound. Pure. */
export function parseBotPackageJson(text: string): unknown {
  if (text.length > BOT_PACKAGE_LIMITS.BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text, (key, value: unknown) => (DROPPED_KEYS.has(key) ? undefined : value));
  } catch {
    return null;
  }
  const within = (v: unknown, depth: number): boolean => {
    if (depth > BOT_PACKAGE_LIMITS.DEPTH) return false;
    if (Array.isArray(v)) return v.length <= BOT_PACKAGE_LIMITS.ARRAY && v.every((x) => within(x, depth + 1));
    if (v && typeof v === 'object') {
      const values = Object.values(v);
      return values.length <= BOT_PACKAGE_LIMITS.ARRAY && values.every((x) => within(x, depth + 1));
    }
    return true;
  };
  return within(raw, 0) ? raw : null;
}

/** The file name an export suggests: the bot's name, kept to safe
 *  characters. Pure. */
export function botPackageFileName(name: string): string {
  const base = name.normalize('NFKC').replace(/[^\p{L}\p{N} ._-]+/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'bot';
  return `${base}.${BOT_PACKAGE_EXTENSION}`;
}

/** Whether any trigger wakes the bot on repository facts (issues, pull
 *  requests, CI) whose author need not be trusted: only `authorTrusted:
 *  true` limits them. Pure. */
export function wakesOnUntrustedAuthors(triggers: readonly BotTrigger[]): boolean {
  return triggers.some((t) => /^(issue|pr|ci)\./.test(t.kind) && t.filter?.authorTrusted !== true);
}

/** A trigger as it goes into a file: no repository or bot of the
 *  exporter's own setup. Pure. */
export function portableTrigger(t: BotTrigger): BotTrigger {
  const { repoKey: _r, botIdNot: _b, ...filter } = t.filter ?? {};
  return {
    kind: t.kind,
    ...(Object.keys(filter).length > 0 ? { filter } : {}),
    ...(t.batch ? { batch: { ...t.batch } } : {}),
  };
}
