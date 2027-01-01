// memory_update — a bot's own notes, the owner's profile and their people
// (shared/botMemory.ts), registered with registerToolModule
// (src/mcp/toolModules.ts). Every call carries the bot's token; main takes
// the bot from its binding and decides from its running wake and its
// conversation whether it may write its notes or propose a shared change
// (which the owner approves on a card), so the tool names no bot and no file.

import { z } from 'zod';
import { BOT_MEMORY_RPC, MEMORY_LIMITS, MEMORY_TARGETS, MEMORY_TOOL_ACTIONS, REMOVED_NOTES_LIMITS } from '../shared/botMemory';
import { registerToolModule } from './toolModules';

registerToolModule({
  name: 'bot-memory',
  tools: ['memory_update'],
  register(host, deps) {
    host.tool(
      'memory_update',
      'Keep a short note for your later sessions. target memory: your own notes (a non-obvious environment fact, a convention '
        + `the owner wants, a lesson), ${MEMORY_LIMITS.MEMORY_CHARS} characters, saved at once. Shared by all the owner's bots: `
        + `user, the owner (who they are, their preferences), ${MEMORY_LIMITS.USER_CHARS}; people, others they mention, one entry each `
        + `(Name: who they are, what to mind), ${MEMORY_LIMITS.PEOPLE_CHARS}. Propose those two in a turn on the owner's words; they apply once the `
        + 'owner approves the card. In a conversation that has read outside text, a change the owner asked for goes to their card for any '
        + 'target (pending). All load when a session starts, so a change applies from your next one. add saves an entry; replace and remove take the one holding '
        + `match; removed (target memory, read only) lists notes that left your notes in the last ${REMOVED_NOTES_LIMITS.KEEP_DAYS} days. `
        + 'Over the limit it is refused with the entries: remove or merge some. Keep lasting facts and '
        + 'preferences only (no task progress, repository content or secrets). The owner sees and edits all.',
      {
        target: z.enum(MEMORY_TARGETS).describe('Whose notes: yours, the owner\'s, their people\'s.'),
        action: z.enum(MEMORY_TOOL_ACTIONS),
        text: z.string().min(1).max(MEMORY_LIMITS.MEMORY_CHARS).optional()
          .describe('add, replace: the entry, one fact or preference in a sentence or two, in your own words.'),
        match: z.string().min(1).max(MEMORY_LIMITS.MATCH_MAX).optional()
          .describe('replace, remove: a piece of the entry\'s text that no other entry holds.'),
      },
      async ({ target, action, text, match }) => ({
        ...(await deps.callRpc(BOT_MEMORY_RPC.update, { target, action, ...(text !== undefined ? { text } : {}), ...(match !== undefined ? { match } : {}) })),
      }),
    );
  },
});
