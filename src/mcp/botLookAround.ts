// look_suggest — one next step from a look around (shared/botLookAround.ts),
// registered with registerToolModule (src/mcp/toolModules.ts). Every call
// carries the bot's token; main takes the bot from its binding and accepts
// the call only in that bot's look turn (wakeTaint.ts lookGate), so the tool
// names no bot.

import { z } from 'zod';
import { LOOK_LIMITS, LOOK_RPC } from '../shared/botLookAround';
import { registerToolModule } from './toolModules';

registerToolModule({
  name: 'bot-look-around',
  tools: ['look_suggest'],
  register(host, deps) {
    host.tool(
      'look_suggest',
      `In a look around only: suggest one next step for the owner, at most ${LOOK_LIMITS.PER_LOOK} per look.`,
      {
        title: z.string().min(1).max(LOOK_LIMITS.TITLE_MAX),
        why: z.string().min(1).max(LOOK_LIMITS.WHY_MAX),
        ask: z.string().min(1).max(LOOK_LIMITS.ASK_MAX).describe('What the owner would send you to do it.'),
        link: z.string().max(300).optional().describe('Its PR, issue or CI run URL in your repository.'),
      },
      async ({ title, why, ask, link }) => ({
        ...(await deps.callRpc(LOOK_RPC.suggest, { title, why, ask, ...(link !== undefined ? { link } : {}) })),
      }),
    );
  },
});
