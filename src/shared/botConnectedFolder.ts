// ─── Folders the owner connected to a bot ──────────────────────────────────
//
// A bot reads (Read, Grep, Glob) in the folders its owner connected to it
// (main/factory/connectedFolders.ts decides every call) and changes nothing
// there. The owner connects one in the system's own dialog, on the bot's page;
// the window never names a path (main/pipe/handlers/workFolder.rpc.ts).

/** What a bot may do in a connected folder. Every value is read-only today;
 *  one this build does not know reads as 'read'. */
export const CONNECTED_ACCESS = ['read', 'ask', 'write'] as const;
export type ConnectedAccess = (typeof CONNECTED_ACCESS)[number];

export interface ConnectedFolder {
  /** As the disk resolves it. */
  path: string;
  access: ConnectedAccess;
  /** Its files count as outside text: a read marks the conversation. */
  outside?: true;
  /** A conversation that read there searches the web no more. */
  noSearch?: true;
}

export const CONNECTED_FOLDERS_MAX = 8;

export const BOT_CONNECTED_IPC = {
  /** The bot's folders ({ botId } → BotConnectedView). */
  list: 'factory:connected:list',
  /** Ask the owner for one, in the system's own dialog ({ botId }). */
  connect: 'factory:connected:connect',
  /** Set a rule of one ({ botId, path, outside?, noSearch?, access? }). */
  set: 'factory:connected:set',
  disconnect: 'factory:connected:disconnect',
  /** The new-bot forms, where there is no bot yet: ask the owner for a folder
   *  (→ BotConnectedPick), kept by main under a token, */
  pick: 'factory:connected:pick',
  /** and connect what was picked to the bot once it is made
   *  ({ botId, tokens } → BotConnectedView). */
  attach: 'factory:connected:attach',
} as const;

export interface ConnectedFolderView {
  path: string;
  /** For showing: the home folder is `~`. */
  shown: string;
  outside: boolean;
  noSearch: boolean;
  /** Read only, or the bot may propose changes (shared/botFolderChange.ts). */
  access: 'read' | 'ask';
}

export type BotConnectedView =
  | {
      ok: true;
      /** Whether this bot reads folders at all (a Claude SDK bot). */
      available: boolean;
      folders: ConnectedFolderView[];
      /** What the last connect should say: it is Downloads, so `outside` is
       *  on; it is a git repository, which has a place of its own. */
      note?: 'downloads' | 'repository';
      /** In force now, but not on disk: a restart may undo it. */
      unsaved?: true;
    }
  /** `lost`, from attach: the tokens main no longer knows (`error` may then
   *  be empty). */
  | { ok: false; error: string; lost?: string[] };

/** A folder picked for a bot that is not made yet. Null: none was picked. */
export type BotConnectedPick =
  | { ok: true; folder: null | { token: string; path: string; shown: string; note?: 'downloads' | 'repository' } }
  | { ok: false; error: string };

export interface BotConnectedSetRequest {
  botId: string;
  path: string;
  outside?: boolean;
  noSearch?: boolean;
  access?: 'read' | 'ask';
}
