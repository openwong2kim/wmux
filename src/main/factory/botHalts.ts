// The owner stopped a bot: its turn, the bot itself, or every bot. For what runs
// beside a turn and would go on without it (appAsks.ts). BotRuntime.ts tells.

type Listener = (botId: string | null, wakeId?: string) => void;
const listeners = new Set<Listener>();

/** `botId` null: every bot. `wakeId`: only what that turn began. Returns the way out. */
export function onBotHalted(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function botHalted(botId: string | null, wakeId?: string): void {
  for (const fn of listeners) {
    try {
      fn(botId, wakeId);
    } catch (err) {
      console.warn(`[factory] a stop of ${botId ?? 'every bot'} was not heard: ${String(err)}`);
    }
  }
}
