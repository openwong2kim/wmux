// folder_move — move, rename and put away files in the bot's work folder
// (shared/botWorkFolder.ts); folder_propose — changes in the folders the owner
// connected, for the owner to approve (shared/botFolderChange.ts). Registered with registerToolModule
// (src/mcp/toolModules.ts). Main takes the bot from its token, decides from
// its running wake, and checks every path.

import { z } from 'zod';
import { FOLDER_MOVE_LIMITS, FOLDER_RPC } from '../shared/botWorkFolder';
import { FOLDER_CHANGE_LIMITS, FOLDER_CHANGE_RPC } from '../shared/botFolderChange';
import { registerToolModule } from './toolModules';

const PATH = z.string().min(1).max(FOLDER_MOVE_LIMITS.PATH);
const CHANGE_PATH = z.string().min(1).max(FOLDER_CHANGE_LIMITS.PATH);

registerToolModule({
  name: 'bot-work-folder',
  tools: ['folder_move', 'folder_propose'],
  register(host, deps) {
    host.tool(
      'folder_move',
      'Move, rename or sort files and folders in your work folder, and put what the owner no longer wants into the Trash. '
        + 'Folders on the way are made; nothing is overwritten. It stops at the first item it cannot do and lists what was done. '
        + 'In a routine, or after outside text, it takes only files you made.',
      {
        moves: z.array(z.object({
          from: PATH,
          to: PATH.describe('The whole new path; an existing folder, or a path ending with /, keeps the name.'),
        })).max(FOLDER_MOVE_LIMITS.ITEMS).optional(),
        trash: z.array(PATH).max(FOLDER_MOVE_LIMITS.ITEMS).optional().describe('Files or folders, after the moves.'),
      },
      async ({ moves, trash }) => ({ ...(await deps.callRpc(FOLDER_RPC.move, { ...(moves ? { moves } : {}), ...(trash ? { trash } : {}) })) }),
    );
    host.tool(
      'folder_propose',
      'Propose new files, moves and, on macOS and Windows, files for the Trash in the folders the owner connected. Nothing happens before the owner approves the whole proposal on a card, so say in the chat that it waits there. '
        + 'It never overwrites or changes a file: put a changed file beside the original under a new name. Moves stay on one drive. A new proposal in the same folder replaces your waiting one.',
      {
        steps: z.array(z.object({
          trash: CHANGE_PATH.optional().describe('Alone, without to: the whole path of a file in a connected folder that goes to the Trash. Only files the owner asked to clear away.'),
          put: CHANGE_PATH.optional().describe('A file in your work folder, copied.'),
          move: CHANGE_PATH.optional().describe('Instead of put: the whole path of a file in a connected folder.'),
          to: CHANGE_PATH.optional().describe('For put and move: the whole new path in a connected folder; ending with / keeps the name.'),
        })).min(1).max(FOLDER_CHANGE_LIMITS.STEPS),
        reason: z.string().max(FOLDER_CHANGE_LIMITS.REASON).optional().describe('Why, in one sentence for the owner.'),
      },
      async ({ steps, reason }) => ({ ...(await deps.callRpc(FOLDER_CHANGE_RPC.propose, { steps, ...(reason ? { reason } : {}) })) }),
    );
  },
});
