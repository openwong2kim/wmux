// web_read: the bot tool over `bot.webRead` (main/factory/botWebReadModule.ts).
// The bot token on the call is the identity; main decides which addresses.

import { z } from 'zod';
import { BOT_RPC } from '../shared/bot';
import { registerToolModule } from './toolModules';

registerToolModule({
  name: 'bot-web-read',
  tools: ['web_read'],
  register(host, deps) {
    host.tool(
      'web_read',
      'Read a public web page as text, with its links: one your search found, a link on a page you read here, an address the owner wrote or a page of a site they named. None that needs a sign-in.',
      { url: z.string().min(1).max(2000) },
      async ({ url }) => ({ ...(await deps.callRpc(BOT_RPC.webRead, { url }, 30_000)) }),
    );
  },
});
