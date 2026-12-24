// folder_move — move, rename and put away files in the bot's work folder
// (shared/botWorkFolder.ts), registered with registerToolModule
// (src/mcp/toolModules.ts). Main takes the bot from its token, decides from
// its running wake, and checks every path.

import { z } from 'zod';
import { FOLDER_MOVE_LIMITS, FOLDER_RPC } from '../shared/botWorkFolder';
import { registerToolModule } from './toolModules';

const PATH = z.string().min(1).max(FOLDER_MOVE_LIMITS.PATH);

registerToolModule({
  name: 'bot-work-folder',
  tools: ['folder_move'],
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
  },
});
