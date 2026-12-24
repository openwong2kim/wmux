// ─── The owner connects a folder to a bot ──────────────────────────────────
//
// The handlers behind the bot page's Connected folders (shared/
// botConnectedFolder.ts, registered by pipe/handlers/workFolder.rpc.ts): the
// window alone may call them, main asks for the folder in the system's own
// dialog and keeps its real path; the window only names one that is connected
// already. What may be connected is placeRefusal's (connectedFolders.ts).

import os from 'node:os';
import type { BrowserWindow } from 'electron';
import { CONNECTED_FOLDERS_MAX, type BotConnectedView, type ConnectedFolder } from '../../shared/botConnectedFolder';
import { BOT_ID_RE, type BotProfile } from '../../shared/bot';
import { isMainWindowSender } from '../ipc/mainWindowSender';
import { homeShortPath } from './botCreate';
import { isDownloads, placeRefusal, type PlaceContext } from './connectedFolders';
import { probeFolder } from './folderProbe';

export interface ConnectedOwnerDeps {
  bot: (botId: string) => BotProfile | null;
  save: (botId: string, folders: readonly ConnectedFolder[]) => boolean;
  /** The folder the owner picks; null: none. */
  pick: () => Promise<string | null>;
  places: () => Pick<PlaceContext, 'secrets' | 'workRoots' | 'platform'>;
  probe?: typeof probeFolder;
  home?: string;
}

type Sender = Parameters<typeof isMainWindowSender>[0];
const fail = (error: string): BotConnectedView => ({ ok: false, error });

export function connectedFolderHandlers(getWindow: () => BrowserWindow | null, deps: ConnectedOwnerDeps) {
  const home = deps.home ?? os.homedir();
  const view = (botId: string, note?: 'downloads' | 'repository'): BotConnectedView => {
    const bot = deps.bot(botId);
    if (!bot) return fail('no such bot');
    return {
      ok: true,
      available: bot.engine.kind === 'claude-sdk',
      folders: (bot.connected ?? []).map((f) => ({ path: f.path, shown: homeShortPath(f.path, home), outside: f.outside === true, noSearch: f.noSearch === true })),
      ...(note ? { note } : {}),
    };
  };
  const named = (e: Sender, req: unknown): { bot: BotProfile; req: Record<string, unknown> } | { ok: false; error: string } => {
    if (!isMainWindowSender(e, getWindow())) return { ok: false, error: 'only the wmux window may do this' };
    const r = req && typeof req === 'object' ? (req as Record<string, unknown>) : {};
    const bot = typeof r.botId === 'string' && BOT_ID_RE.test(r.botId) ? deps.bot(r.botId) : null;
    return bot ? { bot, req: r } : { ok: false, error: 'no such bot' };
  };
  const keep = (botId: string, folders: readonly ConnectedFolder[], note?: 'downloads' | 'repository'): BotConnectedView => (deps.save(botId, folders) ? view(botId, note) : fail('It could not be saved.'));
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
      const at = await (deps.probe ?? probeFolder)({ op: 'place', path: picked });
      if (!at.ok) return fail(at.code === 'timeout' ? 'That folder does not answer. Is its drive on? Try again.' : 'That folder cannot be read. Pick another one.');
      if (!at.dir) return fail('That is not a folder.');
      if (at.network !== false) return fail(at.network ? 'That is on a network drive, which a bot does not read yet. Pick a folder on this computer.' : 'wmux could not tell what drive that is on. Pick another folder.');
      // Read again: the dialog and the look took a while.
      const bot = deps.bot(n.bot.id);
      if (!bot) return fail('no such bot');
      const had = bot.connected ?? [];
      if (had.length >= CONNECTED_FOLDERS_MAX) return fail(`A bot has at most ${CONNECTED_FOLDERS_MAX} connected folders.`);
      let why: string | null;
      try {
        why = placeRefusal(at.real, { ...deps.places(), connected: had, home, ...(bot.repo ? { repo: bot.repo.repoPath } : {}) });
      } catch {
        why = 'wmux could not check that folder. Try again.';
      }
      if (why) return fail(why);
      const downloads = isDownloads(at.real, home);
      return keep(bot.id, [...had, { path: at.real, access: 'ask', ...(downloads ? { outside: true as const } : {}) }], downloads ? 'downloads' : at.git ? 'repository' : undefined);
    },
    set: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      const { path: which, outside, noSearch } = n.req;
      const had = n.bot.connected ?? [];
      if (!had.some((f) => f.path === which)) return fail('That folder is not connected.');
      if ([outside, noSearch].some((v) => v !== undefined && typeof v !== 'boolean')) return fail('A switch is on or off.');
      return keep(n.bot.id, had.map((f) => {
        if (f.path !== which) return f;
        const on = { outside: outside ?? f.outside === true, noSearch: noSearch ?? f.noSearch === true };
        return { path: f.path, access: f.access, ...(on.outside ? { outside: true as const } : {}), ...(on.noSearch ? { noSearch: true as const } : {}) };
      }));
    },
    disconnect: async (e: Sender, req: unknown): Promise<BotConnectedView> => {
      const n = named(e, req);
      if ('error' in n) return n;
      return keep(n.bot.id, (n.bot.connected ?? []).filter((f) => f.path !== n.req.path));
    },
  };
}
