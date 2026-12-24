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
        + 'Folders on the way are made. Nothing is overwritten: a name that is taken stops it. '
        + 'It works in order and stops at the first item it cannot do; the answer lists what was done. '
        + 'In a routine, or once the conversation has taken in outside text, it takes only files you made.',
      {
        moves: z.array(z.object({
          from: PATH,
          to: PATH.describe('The whole new path. A folder that exists, or a path ending with /, takes the file under its own name.'),
        })).max(FOLDER_MOVE_LIMITS.ITEMS).optional(),
        trash: z.array(PATH).max(FOLDER_MOVE_LIMITS.ITEMS).optional().describe('Files or folders for the Trash, after the moves.'),
      },
      async ({ moves, trash }) => ({ ...(await deps.callRpc(FOLDER_RPC.move, { ...(moves ? { moves } : {}), ...(trash ? { trash } : {}) })) }),
    );
  },
});
