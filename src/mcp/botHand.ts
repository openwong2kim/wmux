// pane_send — a bot's one message to the agent in a pane its owner handed
// it to drive (shared/botHand.ts, PANE_SEND_RPC). Registered with
// registerToolModule (src/mcp/toolModules.ts). The bot's token names the bot.

import { z } from 'zod';
import { HAND_LIMITS, PANE_SEND_RPC } from '../shared/botHand';
import { registerToolModule } from './toolModules';

/** The gated delivery waits up to two minutes while someone types. */
const SEND_TIMEOUT_MS = 150_000;

registerToolModule({
  name: 'bot-hand',
  tools: ['pane_send'],
  register(host, deps) {
    host.tool(
      'pane_send',
      'Send one message to the agent in a pane your owner handed you to drive (by #tag). '
        + 'Typed into its prompt once nobody types there; never keys. ok means it was sent. '
        + 'Refused unless your owner asked in this turn and this conversation read no other pane.',
      {
        pane: z.string().min(1).max(130).describe('The handed pane: #tag or id.'),
        text: z.string().min(1).max(HAND_LIMITS.TEXT_MAX).describe('What the agent should read.'),
      },
      async ({ pane, text }) => ({ ...(await deps.callRpc(PANE_SEND_RPC, { pane, text }, SEND_TIMEOUT_MS)) }),
    );
  },
});
