// ─── The owner connects a folder to a bot ──────────────────────────────────
//
// The handlers behind the bot page's Connected folders (shared/
// botConnectedFolder.ts, registered by pipe/handlers/workFolder.rpc.ts): the
// window alone may call them, main asks for the folder in the system's own
// dialog and keeps its real path; the window only names one that is connected
// already. What may be connected is placeRefusal's (connectedFolders.ts).

import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { BrowserWindow } from 'electron';
import { CONNECTED_FOLDERS_MAX, type BotConnectedPick, type BotConnectedView, type ConnectedFolder } from '../../shared/botConnectedFolder';
import { BOT_ID_RE, type BotProfile } from '../../shared/bot';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { homeShortPath } from './botCreate';
import { isDownloads, placeRefusal, type PlaceContext } from './connectedFolders';
import { probeFolder } from './folderProbe';

export interface ConnectedOwnerDeps {
  bot: (botId: string) => BotProfile | null;
  /** In force at once. */
  save: (botId: string, folders: readonly ConnectedFolder[]) => boolean;
  /** Resolves once that is on disk; rejects when it could not be written. */
  saved: () => Promise<void>;
  /** The folder the owner picks; null: none. */
  pick: () => Promise<string | null>;
  places: () => Pick<PlaceContext, 'secrets' | 'workRoots' | 'platform'>;
  /** A folder was disconnected. */
  disconnected?: (botId: string, path: string) => void;
  /** A folder was set to read only. */
  readOnly?: (botId: string) => void;
  probe?: typeof probeFolder;
  home?: string;
}

type Sender = Parameters<typeof isMainWindowSender>[0];
const TOO_MANY = `A bot has at most ${CONNECTED_FOLDERS_MAX} connected folders.`;
/** Folders picked in a form that was left stay this many picks. */
const PICKS_MAX = 40;
const fail = (error: string): BotConnectedView => ({ ok: false, error });

export function connectedFolderHandlers(getWindow: () => BrowserWindow | null, deps: ConnectedOwnerDeps) {
  const home = deps.home ?? os.homedir();
  const view = (botId: string, note?: 'downloads' | 'repository'): BotConnectedView => {
    const bot = deps.bot(botId);
    if (!bot) return fail('no such bot');
    return {
      ok: true,
      available: bot.engine.kind === 'claude-sdk',
      folders: (bot.connected ?? []).map((f) => ({ path: f.path, shown: homeShortPath(f.path, home), outside: f.outside === true, noSearch: f.noSearch === true, access: f.access === 'read' ? 'read' as const : 'ask' as const })),
      ...(note ? { note } : {}),
    };
  };
  const named = (e: Sender, req: unknown): { bot: BotProfile; req: Record<string, unknown> } | { ok: false; error: string } => {
    if (!isMainWindowSender(e, getWindow())) return { ok: false, error: 'only the wmux window may do this' };
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {};
    const bot = typeof r.botId === 'string' && BOT_ID_RE.test(r.botId) ? deps.bot(r.botId) : null;
    return bot ? { bot, req: r } : { ok: false, error: 'no such bot' };
  };
  /** Set them, and answer once that is on disk. A write that fails takes
   *  nothing back: what the owner closed stays closed, and the answer says
   *  that a restart may bring the old state again. */
  const keep = async (botId: string, folders: readonly ConnectedFolder[], note?: 'downloads' | 'repository'): Promise<BotConnectedView> => {
    if (!deps.save(botId, folders)) return fail('It could not be saved.');
    const unsaved = await deps.saved().then(() => false, () => true);
    const v = view(botId, note);
    return v.ok && unsaved ? { ...v, unsaved: true } : v;
  };
  type Picked = { ok: true; real: string; git: boolean };
  /** Picked for a bot that is not made yet: until used, or crowded out. */
  const picks = new Map<string, Picked>();
  const tokensOf = (req: unknown): string[] => {
    const t = req && typeof req === 'object' ? (req as { tokens?: unknown }).tokens : undefined;
    return Array.isArray(t) ? [...new Set(t.filter((k): k is string => typeof k === 'string'))].slice(0, CONNECTED_FOLDERS_MAX) : [];
  };
  const noteOf = (at: Picked): 'downloads' | 'repository' | undefined => (isDownloads(at.real, home) ? 'downloads' : at.git ? 'repository' : undefined);
  /** A picked folder, looked at. */
  const look = async (picked: string): Promise<Picked | { ok: false; error: string }> => {
    const no = (error: string) => ({ ok: false as const, error });
    const at = await (deps.probe ?? probeFolder)({ op: 'place', path: picked });
    if (!at.ok) return no(at.code === 'timeout' ? 'That folder does not answer. Is its drive on? Try again.' : 'That folder cannot be read. Pick another one.');
    if (!at.dir) return no('That is not a folder.');
    if (at.network !== false) return no(at.network ? 'That is on a network drive, which a bot does not read yet. Pick a folder on this computer.' : 'wmux could not tell what drive that is on. Pick another folder.');
    return { ok: true, real: at.real, git: at.git };
  };
  const refusal = (real: string, had: readonly ConnectedFolder[], repo: string | undefined): string | null => {
    try {
      return placeRefusal(real, { ...deps.places(), connected: had, home, ...(repo ? { repo } : {}) });
    } catch {
      return 'wmux could not check that folder. Try again.';
    }
  };
  /** Connect each that may be, as the bot is now, and say why another is not
   *  (`named`: with its path). */
  const add = async (botId: string, found: readonly Picked[], named = false): Promise<BotConnectedView> => {
    const bot = deps.bot(botId);
    if (!bot) return fail('no such bot');
    const next = [...(bot.connected ?? [])];
    const why: string[] = [];
    let note: 'downloads' | 'repository' | undefined;
    for (const at of found) {
      const no = next.length >= CONNECTED_FOLDERS_MAX ? TOO_MANY : refusal(at.real, next, bot.repo?.repoPath);
      if (no) {
        why.push(named ? `${homeShortPath(at.real, home)}: ${no}` : no);
        continue;
      }
      note = noteOf(at);
      next.push({ path: at.real, access: 'ask', ...(note === 'downloads' ? { outside: true as const } : {}) });
    }
    const saved = next.length > (bot.connected ?? []).length ? await keep(botId, next, note) : null;
    return saved && !saved.ok ? saved : why.length > 0 ? fail(why.join(' ')) : saved ?? view(botId);
  };
  return {
    list: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      return 'error' in n ? n : view(n.bot.id);
    },
    connect: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      if (n.bot.engine.kind !== 'claude-sdk') return fail('This bot reads no folders.');
      const picked = await deps.pick();
      if (!picked) return view(n.bot.id);
      const at = await look(picked);
      // Read again: the dialog and the look took a while.
      return at.ok ? add(n.bot.id, [at]) : at;
    },
    pick: async (e: Sender, req: unknown): Promise<BotConnectedPick> => {
      if (!isMainWindowSender(e, getWindow())) return { ok: false, error: 'only the wmux window may do this' };
      const had = tokensOf(req).flatMap((k) => picks.get(k) ?? []);
      const picked = await deps.pick();
      if (!picked) return { ok: true, folder: null };
      const at = await look(picked);
      if (!at.ok) return at;
      const why = had.length >= CONNECTED_FOLDERS_MAX ? TOO_MANY : refusal(at.real, had.map((p) => ({ path: p.real, access: 'ask' })), undefined);
      if (why) return { ok: false, error: why };
      const token = randomUUID();
      picks.set(token, at);
      for (const k of picks.keys()) {
        if (picks.size <= PICKS_MAX) break;
        picks.delete(k);
      }
      const note = noteOf(at);
      return { ok: true, folder: { token, path: at.real, shown: homeShortPath(at.real, home), ...(note ? { note } : {}) } };
    },
    attach: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      if (n.bot.engine.kind !== 'claude-sdk') return fail('This bot reads no folders.');
      const lost: string[] = [];
      const found = tokensOf(n.req).flatMap((k) => {
        const p = picks.get(k);
        picks.delete(k);
        if (!p) lost.push(k);
        return p ? [p] : [];
      });
      const r = found.length > 0 ? await add(n.bot.id, found, true) : view(n.bot.id);
      // Only the form still knows their names.
      return lost.length > 0 ? { ok: false, error: r.ok ? '' : r.error, lost } : r;
    },
    set: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      const { path: which, outside, noSearch, access } = n.req;
      const had = n.bot.connected ?? [];
      if (!had.some((f) => f.path === which)) return fail('That folder is not connected.');
      if ([outside, noSearch].some((v) => v !== undefined && typeof v !== 'boolean')) return fail('A switch is on or off.');
      if (access !== undefined && access !== 'read' && access !== 'ask') return fail('A folder is read only, or changes there are asked for.');
      const done = keep(n.bot.id, had.map((f) => {
        if (f.path !== which) return f;
        const on = { outside: outside ?? f.outside === true, noSearch: noSearch ?? f.noSearch === true };
        return { path: f.path, access: access ?? f.access, ...(on.outside ? { outside: true as const } : {}), ...(on.noSearch ? { noSearch: true as const } : {}) };
      }));
      if (access === 'read' && deps.bot(n.bot.id)?.connected?.some((f) => f.path === which && f.access === 'read')) deps.readOnly?.(n.bot.id);
      return done;
    },
    disconnect: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      const done = keep(n.bot.id, (n.bot.connected ?? []).filter((f) => f.path !== n.req.path));
      // In force already: what came from it goes now, whatever the disk says.
      if (typeof n.req.path === 'string' && !deps.bot(n.bot.id)?.connected?.some((f) => f.path === n.req.path)) deps.disconnected?.(n.bot.id, n.req.path);
      return done;
    },
  };
}
