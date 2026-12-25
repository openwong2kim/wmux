// ─── app_ask: a bot has the owner's question looked up in a connected app ──
//
// The bot names only the app. The question is the owner's own message of this
// turn; connectors/appReader.ts answers it in a closed call, and the answer
// goes on a card in the bot's 1:1 with the owner. The bot does not see it: the
// card's marks keep it out of every prompt, and its next prompt says only that
// it is there (wakePrompt.ts). So the bot's conversation holds nothing of the
// app, and goes on as before.
//
// In the chat: a line "Looking in …" (open while it runs, with Stop), then the
// answer, or why there is none. A quit in between is said at the next start.

import { randomUUID } from 'node:crypto';
import type { BotBinding, BotProfile } from '../../shared/bot';
import { botEngineGatesTools } from '../../shared/bot';
import type { Connector } from '../../shared/botConnector';
import { CONNECTOR_SERVICES, serviceVendor, type ConnectorService } from '../../shared/connectorServices';
import { dmThreadId, type CardKind, type RoomCard } from '../../shared/room';
import type { AppReadCode, AppReader } from '../connectors/appReader';
import { appAnswerMarks, isAppAnswer } from './appAnswerCard';
import type { RoomWriter } from './roomWriter';

/** Earlier answers a follow-up is shown: so many, so long, so old. */
export const APP_ASK_LIMITS = { EARLIER: 3, EARLIER_CHARS: 4_000, EARLIER_MS: 24 * 3_600_000, CARDS_READ: 40 } as const;

export interface AppAskDeps {
  writer: () => Pick<RoomWriter, 'post' | 'append' | 'setState' | 'openCards' | 'read' | 'find'> | null;
  reader: () => Pick<AppReader, 'read' | 'stop' | 'isReading'> | null;
  bot: (botId: string) => Pick<BotProfile, 'name' | 'enabled' | 'engine' | 'workspaceId'> | null;
  connectors: (botId: string) => readonly Connector[];
  /** Whether the connection's sign-in works, as far as is known. */
  works: (connectorId: string) => boolean;
  /** The running wake's id, when it is on the owner's words. */
  turn: (botId: string) => string | null;
  /** What the owner wrote in it, or ''. */
  ownerWords: (botId: string) => string;
  locked: () => boolean;
  /** What it came to counts in the bot's budget. */
  cost: (botId: string, usd: number) => void;
  /** The workspaces that have bots. */
  workspaces: () => readonly string[];
  /** When the bot's conversation last began. */
  since: (botId: string) => number;
  services?: readonly ConnectorService[];
  platform?: NodeJS.Platform;
  now?: () => number;
}

export type AppAskAnswer = { ok: true; app: string; next: string } | { ok: false; code: 'invalid' | 'not_now'; message: string };
const no = (code: 'invalid' | 'not_now', message: string): AppAskAnswer => ({ ok: false, code, message });

/** A connection of a listed app with tools the owner ticked, and no key of its
 *  own: the reader uses a sign-in. Pure. */
const isAppOf = (c: Connector, s: ConnectorService): boolean => c.transport === 'http' && c.secrets.length === 0 && c.remote?.url === s.url && c.tools.mode === 'listed' && c.tools.allowed.length > 0;

/** The bot's connection to an app, one whose sign-in works first. Pure. */
export function appConnection(connectors: readonly Connector[], s: ConnectorService, works: (connectorId: string) => boolean): Connector | undefined {
  const mine = connectors.filter((c) => isAppOf(c, s));
  return mine.find((c) => works(c.id)) ?? mine[0];
}

/** The apps a bot may ask, of the connections it was given. Pure. */
export function appsGiven(connectors: readonly Connector[], services: readonly ConnectorService[] = CONNECTOR_SERVICES, platform: NodeJS.Platform = process.platform): { id: string; name: string }[] {
  return platform === 'win32' ? [] : services.filter((s) => connectors.some((c) => isAppOf(c, s))).map(({ id, name }) => ({ id, name }));
}

/** What a bot with apps is told of them. Pure. */
export function appsPrompt(apps: readonly { id: string; name: string }[]): string {
  return `Your owner gave you these apps: ${apps.map((a) => `${a.name} (${a.id})`).join(', ')}. When their message asks for something that is in one of them, such as an appointment, a mail or a note, call app_ask with its id. wmux looks the message up there and gives them the answer in your 1:1. You do not see it, so never guess what it says; do not start a worker for a question alone. When you can start workers, one with the connection is for work that goes on from what is there. For the same each day ("every morning my calendar and mail"), set a routine with these apps: wmux brings that report without you, and you are not told when one came: when their message may be about a report, call app_ask.`;
}

const LOOKING = 'app.looking';
const APP_ANSWER = 'app.answer';
const FIRST = 'app.first';
const LINE_KINDS: ReadonlySet<CardKind> = new Set<CardKind>(['fact']);
/** Why there is no answer, in the English the card keeps. */
export const APP_WHY: Readonly<Record<AppReadCode | 'quit' | 'budget', string>> = {
  busy: 'it was looking something else up',
  no_app: 'its access changed meanwhile',
  locked: 'you locked all keys and sign-ins',
  sign_in: 'the sign-in is over; sign in again on the Connectors page',
  no_tools: 'it does not mark its tools clearly enough to be read here',
  unavailable: 'the app could not be reached',
  stopped: 'you stopped it',
  timeout: 'it took too long',
  no_answer: 'no answer came',
  no_claude: 'Claude cannot be used right now (its sign-in or its usage limit)',
  quit: 'wmux was closed meanwhile',
  budget: 'the bot has used up its turns for now',
};

/** A line ends once: with its answer, or with why there is none. */
const endOf = (line: Pick<RoomCard, 'id'>): string => `app-answer:${line.id}`;

export class AppAsks {
  /** The wake and the owner's words each bot last asked with (a turn can take
   *  in another message), and the apps it asked. */
  private readonly asked = new Map<string, { on: string; apps: Set<string> }>();
  /** The open line of each bot that looks something up, and the turn it is of. */
  private readonly lines = new Map<string, { id: string; wake: string }>();

  constructor(private readonly deps: AppAskDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  ask(bot: BotBinding, appId: unknown): AppAskAnswer {
    const services = this.deps.services ?? CONNECTOR_SERVICES;
    const service = services.find((s) => s.id === appId);
    if (!service) return no('invalid', `app is one of: ${services.map((s) => s.id).join(', ')}`);
    if ((this.deps.platform ?? process.platform) === 'win32') return no('not_now', 'apps are not read on Windows yet: say so to the owner');
    const profile = this.deps.bot(bot.botId);
    if (!profile?.enabled) return no('not_now', 'this bot is not running');
    if (!botEngineGatesTools(profile.engine)) return no('not_now', 'this is for bots on Claude: start a worker with the connection instead');
    if (this.deps.locked()) return no('not_now', 'the owner has locked all keys and sign-ins for now');
    const wake = this.deps.turn(bot.botId);
    const question = wake ? this.deps.ownerWords(bot.botId).trim() : '';
    if (!wake || !question) return no('not_now', 'an app is asked only with the owner\'s own message of this turn, and there is none: say what you would look up');
    const c = appConnection(this.deps.connectors(bot.botId), service, this.deps.works);
    if (!c && this.deps.connectors(bot.botId).some((x) => x.remote?.url === service.url && x.secrets.length > 0)) return no('not_now', `your ${service.name} connection uses a key, and app_ask reads only with a sign-in: start a worker with it`);
    if (!c) return no('not_now', `you do not have ${service.name}: ask for it with login_request, service "app", app "${service.id}"`);
    if (!this.deps.works(c.id)) return no('not_now', `the sign-in to ${service.name} is over: tell the owner to sign in again on the Connectors page`);
    const before = this.asked.get(bot.botId);
    const on = `${wake} ${question}`;
    if (before?.on === on && before.apps.has(service.id)) return no('not_now', `${service.name} was asked with this message already: its answer goes to the owner`);
    const reader = this.deps.reader();
    const writer = this.deps.writer();
    if (!reader || !writer) return no('not_now', 'apps are not running yet');
    if (reader.isReading(bot.botId)) return no('not_now', 'one app at a time: another one is being looked up; say so, and that they can ask again');
    const threadId = dmThreadId(bot.botId);
    const line = writer.append({
      workspaceId: profile.workspaceId, threadId, kind: 'fact', actor: { kind: 'system' }, state: 'open',
      title: `Looking in ${service.name}`, notice: { code: LOOKING, args: { app: service.name } }, refs: { appId: service.id, botId: bot.botId },
    });
    if (!line) return no('not_now', 'the room could not be written: try again');
    this.asked.set(bot.botId, { on, apps: new Set([...(before?.on === on ? before.apps : []), service.id]) });
    this.lines.set(bot.botId, { id: line.id, wake });
    void this.run(bot, profile.workspaceId, service, c, question, line).catch((err) => {
      console.warn(`[factory] app_ask of ${bot.botId}: ${err instanceof Error ? err.message : 'failed'}`);
      this.notAnswered(profile.workspaceId, line, service.name, 'unavailable');
    });
    return {
      ok: true, app: service.name,
      next: `The owner gets the answer from ${service.name} in your 1:1 with them. You do not see it, so do not guess it or promise what it says. End the turn, or go on with what else they asked.`,
    };
  }

  private async run(bot: BotBinding, workspaceId: string, service: ConnectorService, c: Connector, question: string, line: RoomCard): Promise<void> {
    const threadId = line.threadId;
    const refs = { appId: service.id, botId: bot.botId };
    try {
      const r = await (this.deps.reader()?.read({ botId: bot.botId, apps: [{ connectorId: c.id, name: service.name }], question, earlier: this.earlier(workspaceId, bot.botId, service) }));
      if (r?.costUsd !== undefined) this.deps.cost(bot.botId, r.costUsd);
      const writer = this.deps.writer();
      if (!r || !writer) return;
      if (!r.ok) { this.notAnswered(workspaceId, line, service.name, r.code); return; }
      const posted = writer.post({
        workspaceId, threadId, kind: 'fact', actor: { kind: 'system' },
        title: `From ${service.name}`, body: r.text, refs, notice: { code: APP_ANSWER, args: { app: service.name } }, marks: appAnswerMarks(bot.botId, randomUUID()), clientPostId: endOf(line),
      });
      if (!posted.ok) { this.notAnswered(workspaceId, line, service.name, 'unavailable'); return; }
      if (r.cut) {
        writer.append({
          workspaceId, threadId, kind: 'fact', actor: { kind: 'system' }, refs,
          title: `Not everything from ${service.name} fitted; ask for less at once for the rest`, notice: { code: 'app.cut', args: { app: service.name } },
        });
      }
      const name = this.deps.bot(bot.botId)?.name;
      // Once per bot and app: those given for its workers are read by it as well.
      if (name && !writer.find(workspaceId, (x) => x.actor.kind === 'system' && x.notice?.code === FIRST && x.refs?.appId === service.id && x.refs.botId === bot.botId)) {
        writer.append({
          workspaceId, threadId, kind: 'fact', actor: { kind: 'system' }, refs,
          title: `${name} now reads ${service.name} itself`, notice: { code: FIRST, args: { app: service.name, bot: name } },
        });
      }
      writer.setState(workspaceId, line.id, 'resolved');
    } finally {
      if (this.lines.get(bot.botId)?.id === line.id) this.lines.delete(bot.botId);
    }
  }

  private notAnswered(workspaceId: string, line: RoomCard, app: string, why: AppReadCode | 'quit'): void {
    const writer = this.deps.writer();
    // One that has its answer keeps it. What could not be saved is said at the
    // next start: its line stays open.
    const said = writer?.post({
      workspaceId, threadId: line.threadId, kind: 'fact', actor: { kind: 'system' }, clientPostId: endOf(line), refs: { appId: line.refs?.appId, botId: line.refs?.botId },
      title: `No answer from ${app}: ${APP_WHY[why]}`, notice: { code: 'app.notAnswered', args: { app, why } },
    });
    if (said?.ok) writer?.setState(workspaceId, line.id, 'resolved');
  }

  /** The latest answers of the same vendor in this 1:1, oldest first: another
   *  vendor's text would steer what is asked here. */
  private earlier(workspaceId: string, botId: string, service: ConnectorService): string[] {
    const services = this.deps.services ?? CONNECTOR_SERVICES;
    const from = Math.max(this.deps.since(botId), this.now() - APP_ASK_LIMITS.EARLIER_MS);
    const { cards = [] } = this.deps.writer()?.read(workspaceId, { threadId: dmThreadId(botId), dmReader: botId, limit: APP_ASK_LIMITS.CARDS_READ }) ?? {};
    return cards
      .filter((x) => isAppAnswer(x) && x.at >= from && x.body
        && services.some((s) => s.id === x.refs?.appId && serviceVendor(s) === serviceVendor(service)))
      .slice(-APP_ASK_LIMITS.EARLIER)
      .map((x) => (x.body ?? '').slice(0, APP_ASK_LIMITS.EARLIER_CHARS));
  }

  stopAll(): void {
    for (const botId of [...this.lines.keys()]) this.stop(botId);
  }

  /** Stop: of the bot, of its turn `wake` alone, or on the line itself.
   *  Whether one ran. */
  stop(botId: string, wake?: string): boolean {
    const line = this.lines.get(botId);
    if (!line || (wake !== undefined && line.wake !== wake)) return false;
    this.deps.reader()?.stop(botId, 'question');
    return true;
  }

  /** The owner pressed Stop on a line. */
  stopLine(cardId: unknown): boolean {
    for (const [botId, line] of this.lines) if (line.id === cardId) return this.stop(botId);
    return false;
  }

  /** At the start: what a quit cut short is said, once. */
  sweep(): void {
    for (const ws of new Set(this.deps.workspaces())) {
      for (const card of this.deps.writer()?.openCards(ws, LINE_KINDS) ?? []) {
        if (card.actor.kind === 'system' && card.notice?.code === LOOKING && ![...this.lines.values()].some((l) => l.id === card.id)) this.notAnswered(ws, card, String(card.notice?.args?.app ?? 'the app'), 'quit');
      }
    }
  }
}

let current: AppAsks | null = null;
export function getAppAsks(): AppAsks | null { return current; }
export function setAppAsks(next: AppAsks | null): void { current = next; }
