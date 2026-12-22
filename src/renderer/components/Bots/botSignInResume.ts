// A bot stopped because Claude is signed out here: once the owner opened the
// sign-in from its line (BotParkedLine), wmux asks the engine's readiness
// again, as the first screen does after its Log in (useEngineReadiness), and
// resumes the bot when it answers ready. Outside React: opening the sign-in
// leaves the Bots page. Only that click starts it.
import { getFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../Room/factoryPorts';
import { bridgeEnginePort, type EnginePort } from './botsEngine';

const RECHECK_MS = 3_000;
/** A browser sign-in can take a while; past this, the line's Resume is there. */
const RECHECK_FOR_MS = 10 * 60_000;

/** Whether readiness can tell when this bot's sign-in lands: it runs on the
 *  default Claude sign-in (readiness asks about no other account), and
 *  readiness says signed out now. A stored sign-in that ran out reads as
 *  ready, so its return could not be told. Never throws. */
export async function canTellSignIn(row: FactoryBotRow, engine: EnginePort = bridgeEnginePort()): Promise<boolean> {
  const err = row.status?.lastError;
  if (row.bot.engine.kind !== 'claude-sdk' || err?.code !== 'not_logged_in' || err.account || !engine.readiness) return false;
  try {
    return (await engine.readiness()).reason === 'claude-not-logged-in';
  } catch {
    return false;
  }
}

/** When a sign-in opened from a line was last seen to land. */
let landedAt = 0;

/** Whether the default Claude sign-in landed after the bot stopped for want
 *  of it (opened from another bot's line): it needs only Resume. Pure over
 *  the row but for that time. */
export function signedInSince(row: FactoryBotRow): boolean {
  const err = row.status?.lastError;
  return row.bot.engine.kind === 'claude-sdk' && err?.code === 'not_logged_in' && !err.account && (row.bot.parked?.at ?? Infinity) < landedAt;
}

const watching = new Map<string, ReturnType<typeof setInterval>>();

/** Resume the bot once readiness answers ready, if it is still parked as it
 *  was (`at`): not one the owner paused, turned off or resumed meanwhile. */
export function resumeOnceSignedIn(botId: string, at: number, engine: EnginePort = bridgeEnginePort(), port: Pick<FactoryBotPort, 'list' | 'act'> = getFactoryBotPort()): void {
  const ask = engine.readiness;
  if (!ask) return;
  const stop = () => {
    clearInterval(watching.get(botId));
    watching.delete(botId);
  };
  stop();
  const until = Date.now() + RECHECK_FOR_MS;
  let asking = false;
  const timer = setInterval(() => {
    if (Date.now() > until) { stop(); return; }
    if (asking) return;
    asking = true;
    void (async () => {
      if (!(await ask()).ready || watching.get(botId) !== timer) return;
      landedAt = Date.now();
      const bot = (await port.list()).find((r) => r.bot.id === botId)?.bot;
      const waits = bot?.enabled && bot.parked?.reason === 'error' && bot.parked.at === at;
      // A resume that did not go through is asked again at the next tick.
      if (!waits || (await port.act('resume', botId)).ok) stop();
    })().catch(() => undefined).finally(() => { asking = false; });
  }, RECHECK_MS);
  watching.set(botId, timer);
}
