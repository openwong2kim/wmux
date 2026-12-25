// The owner stopped a bot: its turn, the bot itself, or every bot. For what runs
// beside a turn and would go on without it (appAsks.ts). BotRuntime.ts tells.

const listeners = new Set<(botId: string | null) => void>();

/** `botId` null: every bot. Returns the way out. */
export function onBotHalted(fn: (botId: string | null) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function botHalted(botId: string | null): void {
  for (const fn of listeners) {
    try {
      fn(botId);
    } catch (err) {
      console.warn(`[factory] a stop of ${botId ?? 'every bot'} was not heard: ${String(err)}`);
    }
  }
}
