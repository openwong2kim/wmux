// ─── Bot command rules — the owner's per-bot command list ──────────────────
//
// `<wmuxDir>/factory/bot-command-rules.json` holds, per bot, the commands the
// owner lets that bot run on top of the built-in read-only set
// (botCommandAllow.ts). Main reads it when a bot's command is decided; only
// the owner's own path writes it (`setRules`, called from main for the
// owner's settings — no bot RPC reaches this module, and no bot tool names
// it). The floor applies whatever a rule says, a rule never names a
// built-in command (its option checks stay), and a rule for a shell or an
// interpreter is exactly the interpreter and its script: no option, no other
// argument. A rule covers a line only when it is that one command, with no
// redirect (botCommandAllow.ts decideBotCommand).
//
// It also holds the owner's per-bot switch: a bot listed in `off` runs no
// commands at all (no Bash, Write or Edit, and no Read of its own folder).
//
// A missing file is an empty list with every bot on. A file of another
// version, or one that cannot be read, is an empty list too (logged), is
// never overwritten, and turns every bot's commands off.

import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { createSerialChain } from '../deck/serialChain';
import { isBuiltinCommandName, ruleMatches, type BotCommandRule } from './botCommandAllow';
import { commandName, isShellOrInterpreter, normalizeCommand } from './botCommandFloor';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';

export const BOT_COMMAND_RULES_FILE = 'bot-command-rules.json';
export const BOT_COMMAND_RULES_VERSION = 1 as const;
export const BOT_COMMAND_RULES_LIMITS = { RULES_PER_BOT: 100, WORDS: 16, WORD_MAX: 200 } as const;

export function botCommandRulesPath(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', BOT_COMMAND_RULES_FILE);
}

/** Why `value` is not a rule, or null when it is one. Pure. */
export function botCommandRuleRefusal(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'a command rule is malformed';
  const v = value as { argv?: unknown; anyArgs?: unknown };
  if (!Array.isArray(v.argv) || v.argv.length === 0) return 'a command rule names no command';
  if (v.argv.length > BOT_COMMAND_RULES_LIMITS.WORDS) return `a command rule has more than ${BOT_COMMAND_RULES_LIMITS.WORDS} words`;
  for (const w of v.argv) {
    if (typeof w !== 'string' || w.length === 0 || w.length > BOT_COMMAND_RULES_LIMITS.WORD_MAX || /[\0\r\n]/.test(w)) return 'a command rule has an empty, overlong or multi-line word';
  }
  if (v.anyArgs !== undefined && typeof v.anyArgs !== 'boolean') return 'a command rule is malformed';
  const argv = v.argv as string[];
  // A built-in command keeps its checks: a rule would let the options they
  // refuse (an output file, a program to run) through.
  if (isBuiltinCommandName(commandName(argv[0]))) return `${commandName(argv[0])} is a built-in command; its blocked options stay blocked`;
  // A shell or interpreter rule is exactly `[interpreter, script]`: any
  // option (`-m`, `-c`, `-r`, `-o`) or other word could run other code.
  if (isShellOrInterpreter(commandName(argv[0])) && (v.anyArgs === true || argv.length !== 2 || argv[1].startsWith('-'))) {
    return `a rule for ${commandName(argv[0])} must name the script it runs and nothing else (no options, no other arguments)`;
  }
  return null;
}

/** One rule from the file or the owner, or null when malformed. Pure. */
export function parseBotCommandRule(value: unknown): BotCommandRule | null {
  if (botCommandRuleRefusal(value) !== null) return null;
  const v = value as { argv: string[]; anyArgs?: boolean };
  const argv = [...v.argv];
  return v.anyArgs ? { argv, anyArgs: true } : { argv };
}

/** A rule as one command line (its words quoted as main runs them). Pure. */
export function botCommandRuleText(rule: BotCommandRule): string {
  return normalizeCommand([[{ assignments: [], argv: rule.argv, redirects: [] }]]);
}

/** Whether `wide` allows every command `narrow` allows. Pure. */
function covers(wide: BotCommandRule, narrow: BotCommandRule): boolean {
  return ruleMatches(wide, narrow.argv) && (wide.anyArgs === true || narrow.anyArgs !== true);
}

/** Rules that allow just what both lists allow. Pure. */
function allowedByBoth(before: readonly BotCommandRule[], now: readonly BotCommandRule[]): BotCommandRule[] {
  const kept = now.filter((r) => before.some((b) => covers(b, r)));
  return [...kept, ...before.filter((b) => !kept.some((k) => covers(k, b)) && now.some((r) => covers(r, b)))];
}

/** A change whose save failed; its message says what is in force now. */
export class CommandRulesNotSaved extends Error {}

export class BotCommandRulesStore {
  private readonly rules = new Map<string, BotCommandRule[]>();
  /** Bots the owner switched commands off for. */
  private readonly off = new Set<string>();
  private readonly persister: FilePersister;
  /** The file could not be read as this version: nothing is written over it. */
  private readonly locked: boolean;

  private readonly chain = createSerialChain();
  /** What the write under way puts into the file. */
  private next: unknown = null;
  /** How often each bot was switched off: a switch-on that waits for its
   *  save does not undo a later switch-off. */
  private readonly offs = new Map<string, number>();

  /** Set while what took something from a bot waits to be saved again. */
  private again: NodeJS.Timeout | null = null;
  /** That was logged: said once, not at every try. */
  private unsaved = false;

  constructor(private readonly file: string, private readonly retryMs = 60_000) {
    this.persister = createFilePersister(file, () => this.next, { durable: true });
    let locked = false;
    try {
      const raw = readVersionedFile(file, BOT_COMMAND_RULES_VERSION);
      const bots = raw && raw.bots && typeof raw.bots === 'object' && !Array.isArray(raw.bots) ? (raw.bots as Record<string, unknown>) : {};
      for (const [botId, list] of Object.entries(bots)) {
        if (!Array.isArray(list)) continue;
        const parsed = list.map(parseBotCommandRule).filter((r): r is BotCommandRule => r !== null);
        if (parsed.length < list.length) console.warn(`[factory] bot command rules: dropped ${list.length - parsed.length} malformed or unsafe rule(s) of ${botId}`);
        if (parsed.length > 0) this.rules.set(botId, parsed.slice(0, BOT_COMMAND_RULES_LIMITS.RULES_PER_BOT));
      }
      if (raw && Array.isArray(raw.off)) for (const botId of raw.off) if (typeof botId === 'string' && botId.length > 0) this.off.add(botId);
    } catch (err) {
      locked = true;
      console.warn(`[factory] bot command rules not loaded (every bot keeps the built-in list only): ${String(err)}`);
    }
    this.locked = locked;
  }

  /**
   * Writes what is in force with `change` made to it, one change after the
   * other. What gives a bot less is in force before this is called; what
   * gives it more comes into force in `saved`, once it is on the disk.
   * `held`: what the owner reads when the save failed though the change is
   * in force, or null when it is not. What is in force is saved again until
   * it holds.
   */
  private save(change: (rules: Map<string, BotCommandRule[]>, off: Set<string>) => void, saved: () => void, held: () => string | null): Promise<void> {
    return this.chain(async () => {
      const rules = new Map(this.rules);
      const off = new Set(this.off);
      change(rules, off);
      this.next = { version: BOT_COMMAND_RULES_VERSION, bots: Object.fromEntries(rules), off: [...off] };
      try {
        await this.persister.schedule();
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        const text = held();
        if (text && !this.again) {
          if (!this.unsaved) console.warn(`[factory] bot command rules not saved; what is in force is tried again until it holds: ${why}`);
          this.unsaved = true;
          this.again = setTimeout(() => {
            this.again = null;
            void this.save(() => undefined, () => undefined, () => text).catch(() => undefined);
          }, this.retryMs);
          this.again.unref();
        }
        throw new CommandRulesNotSaved(text ? `${text} (${why})` : `It could not be saved, so it does not hold: ${why}`);
      }
      if (this.again) clearTimeout(this.again);
      this.again = null;
      this.unsaved = false;
      saved();
    });
  }

  /** The owner's rules for one bot ([] when none). */
  rulesFor(botId: string): BotCommandRule[] {
    return (this.rules.get(botId) ?? []).map((r) => ({ ...r, argv: [...r.argv] }));
  }

  /**
   * Replace one bot's rules; a function makes the list from the rules in
   * force, so a change beside another one still being saved keeps both. The
   * owner's path only (settings, main side); never reachable from a bot.
   * Throws on a malformed rule, a file this version cannot write, or a save
   * that failed (CommandRulesNotSaved).
   */
  async setRules(botId: string, rules: readonly unknown[] | ((now: BotCommandRule[]) => readonly unknown[])): Promise<void> {
    if (this.locked) throw new Error(`${this.file} is from another version of wmux and is not changed`);
    if (typeof botId !== 'string' || botId.length === 0) throw new Error('a bot id is required');
    const wanted = (): BotCommandRule[] => {
      const list = typeof rules === 'function' ? rules(this.rulesFor(botId)) : rules;
      if (list.length > BOT_COMMAND_RULES_LIMITS.RULES_PER_BOT) throw new Error('too many command rules');
      const refusal = list.map(botCommandRuleRefusal).find((r) => r !== null);
      if (refusal) throw new Error(refusal);
      return list.map(parseBotCommandRule) as BotCommandRule[];
    };
    const put = (to: Map<string, BotCommandRule[]>, list: BotCommandRule[]) => { if (list.length === 0) to.delete(botId); else to.set(botId, list); };
    // What it takes away is gone at once.
    const [before, want] = [this.rulesFor(botId), wanted()];
    const both = allowedByBoth(before, want);
    put(this.rules, both);
    // Told from the change itself: another one may have been made by the time
    // its save fails.
    const beyond = (list: readonly BotCommandRule[]): boolean => list.some((r) => !both.some((b) => covers(b, r)));
    const failed = !beyond(want) ? 'The rule no longer holds, but this could not be saved: after a restart it would hold again.'
      : beyond(before) ? 'What was taken away no longer holds, and what was added does not hold, for this could not be saved: after a restart the rules from before would hold again.'
      : null;
    await this.save((to) => put(to, wanted()), () => put(this.rules, wanted()), () => failed);
  }

  /** A removed bot's rules and switch go (none when the file is locked). */
  async forgetBot(botId: string): Promise<void> {
    if (this.locked) return;
    const clear = (): boolean => { const had = this.rules.delete(botId); return this.off.delete(botId) || had; };
    const had = clear();
    // A change of its still being saved lands first, and goes too.
    await this.chain(async () => undefined);
    if (!clear() && !had) return;
    await this.save(() => undefined, () => undefined, () => 'They are gone now, but this could not be saved.');
  }

  /** Whether `botId` may run commands: on unless the owner switched it off,
   *  and off for every bot while the file cannot be read. */
  commandsEnabled(botId: string): boolean {
    return !this.locked && !this.off.has(botId);
  }

  /** The owner's switch for one bot. The owner's path only, as setRules. */
  async setCommandsEnabled(botId: string, enabled: boolean): Promise<void> {
    if (this.locked) throw new Error(`${this.file} is from another version of wmux and is not changed`);
    if (typeof botId !== 'string' || botId.length === 0) throw new Error('a bot id is required');
    if (!enabled) {
      this.off.add(botId);
      this.offs.set(botId, (this.offs.get(botId) ?? 0) + 1);
    }
    const offs = this.offs.get(botId);
    await this.save(
      (_rules, off) => { if (enabled) off.delete(botId); },
      () => { if (enabled && this.offs.get(botId) === offs) this.off.delete(botId); },
      () => (enabled ? null : 'Commands are off now, but this could not be saved: after a restart they would be on again.'),
    );
  }
}

let store: BotCommandRulesStore | null = null;

/** The store on wmux's data folder, opened on first use. */
export function getBotCommandRulesStore(): BotCommandRulesStore {
  store ??= new BotCommandRulesStore(botCommandRulesPath(getWmuxDir()));
  return store;
}

/** The owner's rules for `botId`; [] when they cannot be read. */
export function botCommandRulesFor(botId: string): BotCommandRule[] {
  try {
    return getBotCommandRulesStore().rulesFor(botId);
  } catch {
    return [];
  }
}

/** Whether `botId` may run commands (the owner's switch); false when the
 *  switch cannot be read. */
export function botCommandsEnabled(botId: string): boolean {
  try {
    return getBotCommandRulesStore().commandsEnabled(botId);
  } catch {
    return false;
  }
}

/** Test-only. */
export function __setBotCommandRulesStoreForTesting(next: BotCommandRulesStore | null): void {
  store = next;
}
