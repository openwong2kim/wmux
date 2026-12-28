// ─── A bot's card for an app: may it ask, and the owner's answer ───────────
//
// The card is a `login_request` room card (refs.label `app`, refs.appId), so it
// is stored, waits over a restart and reaches the phone as one. What the owner
// pressed runs in main (connectors/connectApp.ts); how far that is lives in
// memory only, so after a restart an open card is waiting again.
//
// A bot asks only in a turn on the owner's words, in a conversation with no
// outside text and no signed-in data, and only for an app it could use at
// once: a card that ends in an app nobody can use is worse than none.
//
// Once the owner answered, the bot hears it as main's own notice
// (botNotices.ts), never as the owner's message: that wake is unattended,
// approves nothing, and says how many tools there are, not their names, which
// are the service's text.

import type { BotBinding, BotProfile } from '../../shared/bot';
import { botEngineGatesTools, botTemplate } from '../../shared/bot';
import type { Connector } from '../../shared/botConnector';
import { isSignInOver, type AppCardAnswer, type AppCardRequest, type AppCardView, type AppOffer, type ConnectAppRefusal } from '../../shared/connectApp';
import { CONNECTOR_SERVICES, type ConnectorService } from '../../shared/connectorServices';
import type { RoomCard } from '../../shared/room';
import type { ConnectApp } from '../connectors/connectApp';
import type { BotNoticeInput } from './botNotices';
import type { RoomWriter } from './roomWriter';

export const APP_CARD_LIMITS = { OPEN_PER_BOT: 3 } as const;

export interface AppCardDeps {
  writer: () => Pick<RoomWriter, 'get' | 'find' | 'openCards' | 'setState' | 'append'> | null;
  apps: () => Pick<ConnectApp, 'connect' | 'approve' | 'cancel' | 'give' | 'progress' | 'signedIn' | 'works'> | null;
  bot: (botId: string) => Pick<BotProfile, 'name' | 'enabled' | 'engine' | 'template' | 'role' | 'budget'> | null;
  /** The bot's connections now (connectorsForBot). */
  connectors: (botId: string) => readonly Connector[];
  /** The running wake's id when it is on the owner's words (their message, the
   *  run button, their answer to a question of the bot's) and clean. */
  turn: (botId: string) => string | null;
  tainted: (botId: string) => boolean;
  signedIn: (botId: string) => boolean;
  /** The owner's message the running turn answers. */
  ownerCard: (botId: string) => string | undefined;
  locked: () => boolean;
  /** Whether a worker can run in the command sandbox here. */
  sandbox: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  notice: (n: BotNoticeInput) => void;
  /** Run a routine now: its app is signed in again. */
  runRoutine?: (botId: string, routineId: string) => { ok: true } | { ok: false; message: string };
  services?: readonly ConnectorService[];
  platform?: NodeJS.Platform;
}

type Refused = { ok: false; code: 'invalid' | 'not_now'; message: string };
const no = (code: Refused['code'], message: string): Refused => ({ ok: false, code, message });
/** The notices of a Not now. */
const NOT_NOW: ReadonlySet<string> = new Set(['app.declined', 'app.declinedKept']);
const REQUEST_KINDS: ReadonlySet<RoomCard['kind']> = new Set(['login_request']);

/** `signedIn`: a sign-in was made from this card. `kept`: say that it stays. */
interface Run { botId: string; service: string; offer?: AppOffer; why?: AppCardView['why']; signedIn?: true; kept?: true; connecting?: true; notRun?: string }

/** The bot an app card is for: the one that asked, or the one whose routine
 *  brought no report because a sign-in is over (appRoutines.ts). */
function botOfCard(card: RoomCard): string | null {
  if (card.kind === 'login_request' && card.refs?.label === 'app' && card.actor.kind === 'bot') return card.actor.botId;
  return isSignInOver(card) ? card.refs?.botId ?? null : null;
}

export class AppCards {
  private readonly runs = new Map<string, Run>();
  /** The last try of each bot and app; settles once it stopped, never rejects. */
  private readonly tries = new Map<string, Promise<void>>();
  /** Whether a worker can run with an app here; undefined: not looked yet. */
  private sandboxed: boolean | undefined;

  constructor(private readonly deps: AppCardDeps) {}

  private service(id: unknown): ConnectorService | undefined {
    return (this.deps.services ?? CONNECTOR_SERVICES).find((s) => s.id === id);
  }

  /** Why the bot may not ask for this app now. Asked after the wait
   *  in `ask`: outside text, Stop or Lock all may have come meanwhile. `turn`:
   *  the wake that asks. */
  private refusal(botId: string, service: ConnectorService, turn: string | null): Refused | null {
    if ((this.deps.platform ?? process.platform) === 'win32') return no('not_now', 'apps do not reach workers on Windows yet: say so to the owner');
    const profile = this.deps.bot(botId);
    if (!profile?.enabled) return no('not_now', 'this bot is not running');
    if (botTemplate(profile) === 'researcher') return no('not_now', 'a researcher reads outside text, and an app is not used beside it: another bot can ask');
    // A bot that looks things up itself (appAsks.ts) needs no worker for it.
    if (profile.budget.maxConcurrentWorkers === 0 && !botEngineGatesTools(profile.engine)) return no('not_now', 'your worker limit is 0, and an app is used by workers only: tell the owner that they can allow workers in your settings');
    if (this.deps.signedIn(botId)) return no('not_now', 'this conversation holds data from a connected app, and no app is asked for from it: ask in a new conversation (New conversation)');
    if (this.deps.tainted(botId)) return no('not_now', 'this conversation has taken in outside text, and an app is asked for and used only from one that has not: tell the owner what you wanted it for, and that they can run it in a new conversation');
    if (turn === null || this.deps.turn(botId) !== turn) return no('not_now', 'an app is asked for only in a turn on the owner\'s own words: say in your report that you would need it');
    if (this.deps.locked()) return no('not_now', 'the owner has locked all keys and sign-ins for now');
    const has = this.given(botId, service);
    if (has) return no('not_now', `you have ${service.name} already: ${this.howTo(botId, service, has.name, has.byKey)}`);
    return null;
  }

  private async support(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const support = await this.deps.sandbox().catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
    this.sandboxed = support.ok;
    return support;
  }

  /** No worker of the bot can use an app here, or it is not known yet: the card
   *  promises none, and the bot is not told to start one. */
  private alone(botId: string): boolean {
    return this.sandboxed !== true || this.deps.bot(botId)?.budget.maxConcurrentWorkers === 0;
  }

  /** How the bot uses an app it has. */
  private howTo(botId: string, service: ConnectorService, connector: string, byKey: boolean): string {
    const worker = `start a worker with connectors ["${connector}"] and preset "research"`;
    // A connection with a key is not looked up in (connectorServices.ts isAppOf).
    if (byKey || !botEngineGatesTools(this.deps.bot(botId)?.engine)) return worker;
    return `when the owner's message asks for something in it, call app_ask with app "${service.id}"${this.alone(botId) ? '' : `; for work that goes on from what is there, ${worker}`}`;
  }

  /** Put this app to the owner when the bot may: `write` posts the card, in
   *  the same step as the last check, so two calls at once make one. `open`:
   *  the card it has already. */
  async ask<T>(bot: BotBinding, appId: unknown, write: (service: ConnectorService) => T): Promise<{ ok: true; written: T } | { ok: true; open: RoomCard } | Refused> {
    const services = this.deps.services ?? CONNECTOR_SERVICES;
    const service = this.service(appId);
    if (!service) return no('invalid', `app is one of: ${services.map((s) => s.id).join(', ')}`);
    const turn = this.deps.turn(bot.botId);
    const support = await this.support();
    const refused = this.refusal(bot.botId, service, turn);
    if (refused) return refused;
    if (!support.ok && !botEngineGatesTools(this.deps.bot(bot.botId)?.engine)) return no('not_now', `a worker with an app runs only in the command sandbox, which is not available here (${support.reason}): tell the owner`);
    const writer = this.deps.writer();
    if (!writer) return no('not_now', 'rooms are not running yet');
    const mine = writer.openCards(bot.workspaceId, REQUEST_KINDS).filter((c) => c.refs?.label === 'app' && c.actor.kind === 'bot' && c.actor.botId === bot.botId);
    const open = mine.find((c) => c.refs?.appId === service.id);
    if (open) return { ok: true, open };
    if (mine.length >= APP_CARD_LIMITS.OPEN_PER_BOT) return no('not_now', `the owner has ${mine.length} cards of yours for apps: wait for their answer`);
    // The last Not now to this bot for this app, as its card keeps it.
    const said = writer.find(bot.workspaceId, (c) => c.actor.kind === 'system' && NOT_NOW.has(c.notice?.code ?? '') && c.refs?.appId === service.id && c.refs.botId === bot.botId)?.at;
    if (said !== undefined) {
      const words = this.deps.ownerCard(bot.botId);
      const at = words ? writer.get(bot.workspaceId, words)?.at : undefined;
      if (at === undefined || at <= said) return no('not_now', `the owner does not want to connect ${service.name} now: go on without it, and ask again only when they bring it up`);
    }
    return { ok: true, written: write(service) };
  }

  /** `act`, once it is known whether a worker can run here: a card of before a
   *  restart is read first of all, and says what the app is for. */
  async answer(req: AppCardRequest): Promise<AppCardAnswer> {
    if (this.sandboxed === undefined) await this.support();
    return this.act(req);
  }

  /** What the owner pressed on a card, or how it stands. */
  act(req: AppCardRequest): AppCardAnswer {
    const writer = this.deps.writer();
    const apps = this.deps.apps();
    if (!writer || !apps) return { ok: false, code: 'not_started', message: 'Rooms are not running yet.' };
    const card = typeof req.workspaceId === 'string' && typeof req.cardId === 'string' ? writer.get(req.workspaceId, req.cardId) : null;
    const service = this.service(card?.refs?.appId);
    const botId = card ? botOfCard(card) : null;
    if (!card || !botId || !service) {
      return { ok: false, code: 'invalid_card', message: 'no such request card' };
    }
    if (card.state !== 'open' && !(card.state === undefined && isSignInOver(card))) return this.view(card, service, { phase: 'done' });
    if (!this.deps.bot(botId)) {
      // Removed since: nobody waits for the answer.
      this.cancel(card.id);
      this.runs.delete(card.id);
      writer.setState(card.workspaceId, card.id, 'resolved');
      return this.view(card, service, { phase: 'done' });
    }
    // The owner gave the bot the app on the Connectors page meanwhile.
    const has = this.given(botId, service);
    if (has && isSignInOver(card)) {
      // Signed in from this card: the last step ends it (connect). Elsewhere:
      // the card stays, for its Run again.
      return this.runs.get(card.id)?.connecting ? this.view(card, service) : this.view(card, service, { phase: 'done' });
    }
    if (has) {
      this.cancel(card.id);
      return this.connected(card, botId, service, has.name, has.tools, has.byKey);
    }
    switch (req.act) {
      case 'connect': if (service.setup === 'oauth') this.connect(card, botId, service, apps); break;
      case 'approve': if (typeof req.consentId === 'string') apps.approve(botId, service.id, req.consentId); break;
      case 'cancel': this.cancel(card.id); break;
      case 'give': return this.give(card, botId, service, apps, req);
      case 'decline': {
        this.cancel(card.id);
        // Nobody asked: the card stays, with its sign-in and Run again.
        if (isSignInOver(card)) break;
        const words = this.runs.get(card.id)?.kept
          ? { title: `Not connected: ${service.name}. Your sign-in stays stored until you disconnect it in Connectors`, code: 'app.declinedKept' }
          : { title: `Not connected: ${service.name}`, code: 'app.declined' };
        return this.settle(card, service, botId, { title: words.title, notice: { code: words.code, args: { app: service.name } } },
          `The owner does not want to connect ${service.name} now.`, 'Go on without it, or say what you cannot do without it. Do not ask for it again unless they bring it up.');
      }
      case 'state': break;
      default: return { ok: false, code: 'invalid', message: 'unknown act' };
    }
    return this.view(card, service);
  }

  private view(card: RoomCard, service: ConnectorService, fixed?: Pick<AppCardView, 'phase'>): AppCardAnswer {
    const app = { id: service.id, name: service.name, ...(service.setup !== 'oauth' ? { ownClient: true as const } : {}), ...(!service.readScopes ? { broad: true as const } : {}) };
    const botId = botOfCard(card) ?? '';
    const bot = this.deps.bot(botId)?.name ?? '';
    const run = this.runs.get(card.id);
    if (fixed) return { ok: true, view: { bot, app, ...fixed, ...(run?.notRun ? { notRun: run.notRun } : {}) } };
    const progress = run?.connecting ? this.deps.apps()?.progress(botId, service.id) : null;
    if (progress) return { ok: true, view: { bot, app, phase: progress.phase, ...(progress.consent ? { consent: progress.consent } : {}) } };
    // Waiting for a canceled one to stop.
    if (run?.connecting) return { ok: true, view: { bot, app, phase: 'tools' } };
    if (run?.offer) return { ok: true, view: { bot, app, phase: 'offer', offer: run.offer } };
    return { ok: true, view: { bot, app, phase: 'waiting', ...(this.alone(botId) ? { noWorkers: true as const } : {}), ...(this.deps.apps()?.signedIn(botId, service.id) ? { signedIn: true as const } : {}), ...(run?.why ? { why: run.why } : {}), ...(run?.kept ? { kept: true as const } : {}) } };
  }

  /** Stop what runs for a card. Its sign-in may just have been made: then the
   *  card says that it stays stored (`kept`). */
  private cancel(cardId: string): void {
    const run = this.runs.get(cardId);
    if (!run) return;
    // Read before the try is gone: its tools may still be listed.
    const kept = run.signedIn || run.kept || (run.connecting && this.deps.apps()?.progress(run.botId, run.service)?.signedIn);
    this.runs.set(cardId, { botId: run.botId, service: run.service, ...(kept ? { kept: true as const } : {}) });
    if (run.connecting) this.deps.apps()?.cancel(run.botId, run.service);
  }

  /** The app's bots stop: nothing goes on without this. */
  stop(): void {
    for (const cardId of [...this.runs.keys()]) this.cancel(cardId);
  }

  /** The bot was removed: nothing more is connected for it; its cards close when
   *  they are looked at next (act). */
  botRemoved(botId: string): void {
    for (const [cardId, run] of [...this.runs]) {
      if (run.botId !== botId) continue;
      this.cancel(cardId);
      this.runs.delete(cardId);
    }
  }

  private connect(card: RoomCard, botId: string, service: ConnectorService, apps: Pick<ConnectApp, 'connect'>): void {
    if (this.runs.get(card.id)?.connecting) return;
    const of = { botId, service: service.id };
    if (this.deps.locked()) { this.runs.set(card.id, { ...of, why: 'locked' }); return; }
    const run: Run = { ...of, connecting: true };
    this.runs.set(card.id, run);
    const ended = (next: Partial<Run>): void => {
      const now = this.runs.get(card.id);
      if (now === run) this.runs.set(card.id, { ...of, ...next });
      // Canceled, and nothing begun since: only that the sign-in stays counts.
      else if (now && !now.connecting && next.kept) this.runs.set(card.id, { ...now, kept: true });
    };
    const key = `${botId} ${service.id}`;
    // A canceled try may still be reading: this one begins once it stopped.
    const before = this.tries.get(key) ?? Promise.resolve();
    const tried = before.then(async () => {
      if (this.runs.get(card.id) !== run) return;
      const r = await apps.connect(botId, service.id);
      if (r.ok) { ended({ offer: r.offer, ...(r.signedIn ? { signedIn: true as const } : {}) }); return; }
      // The app of a routine is the bot's already, with its tools: signed in
      // again is all there was to do, and the report comes now.
      if (r.code === 'has_it' && isSignInOver(card) && this.runs.get(card.id) === run) { this.reportNow(card, botId, service.id); return; }
      // `has_it`: the next look at the card closes it (act).
      ended({ ...(r.code === 'canceled' ? {} : { why: r.code }), ...(r.signedIn ? { kept: true as const } : {}) });
    }).catch(() => ended({ why: 'unavailable' })).then(() => { if (this.tries.get(key) === tried) this.tries.delete(key); });
    this.tries.set(key, tried);
  }

  /** The bot's connection to the app that it can use: with tools, and with a
   *  sign-in that works or a key of its own. Null when it has none. */
  private given(botId: string, service: ConnectorService): { name: string; tools: number; byKey: boolean } | null {
    for (const c of this.deps.connectors(botId)) {
      if (c.remote?.url === service.url && c.tools.mode === 'listed' && c.tools.allowed.length > 0
        && (c.secrets.length > 0 || this.deps.apps()?.works(c.id))) return { name: c.name, tools: c.tools.allowed.length, byKey: c.secrets.length > 0 };
    }
    return null;
  }

  private give(card: RoomCard, botId: string, service: ConnectorService, apps: Pick<ConnectApp, 'give'>, req: AppCardRequest): AppCardAnswer {
    const tools = Array.isArray(req.tools) ? req.tools.filter((t): t is string => typeof t === 'string') : [];
    // Only what this card shows: an offer of another card must not close it.
    const run = this.runs.get(card.id);
    if (!run?.offer || run.offer.id !== req.offerId) {
      if (!run?.offer && !run?.connecting) this.runs.set(card.id, { ...run, botId, service: service.id, why: 'no_offer' });
      return this.view(card, service);
    }
    const r = apps.give(botId, typeof req.offerId === 'string' ? req.offerId : '', tools);
    if (!r.ok) {
      // The same list with nothing ticked stays; every other end needs a new one.
      if (r.code !== 'bad_tools') this.runs.set(card.id, { botId, service: service.id, why: r.code satisfies ConnectAppRefusal, ...(this.runs.get(card.id)?.signedIn ? { kept: true as const } : {}) });
      return this.view(card, service);
    }
    if (isSignInOver(card)) {
      this.reportNow(card, botId, service.id);
      return this.view(card, service, { phase: 'done' });
    }
    const name = this.deps.connectors(botId).find((c) => c.id === r.connectorId)?.name ?? service.id;
    return this.connected(card, botId, service, name, r.tools);
  }

  /** Signed in again from the card of a report that did not come: the report
   *  comes now, and only then the card closes. One that cannot run says why, and
   *  the card keeps its Run again. */
  private reportNow(card: RoomCard, botId: string, service: string): void {
    const r = (card.refs?.routineId ? this.deps.runRoutine?.(botId, card.refs.routineId) : undefined) ?? { ok: false as const, message: 'the routine is not there any more' };
    if (r.ok) {
      this.runs.delete(card.id);
      this.deps.writer()?.setState(card.workspaceId, card.id, 'resolved');
    } else this.runs.set(card.id, { botId, service, notRun: r.message });
  }

  private connected(card: RoomCard, botId: string, service: ConnectorService, connector: string, tools: number, byKey = false): AppCardAnswer {
    return this.settle(card, service, botId, { title: `Connected: ${service.name} · ${tools} tool${tools === 1 ? '' : 's'}`, notice: { code: 'app.connected', args: { app: service.name, count: tools } } },
      `${service.name} is connected for you, with ${tools} tool${tools === 1 ? '' : 's'}.`,
      `Go on with what you wanted it for: ${this.howTo(botId, service, connector, byKey)}.`);
  }

  /** Close the card, once, and tell the bot that asked. Not closed: nobody is
   *  told, and the owner presses again. In this order: a bot told first would
   *  hold an answer that was not saved, and hear no second one. */
  private settle(card: RoomCard, service: ConnectorService, botId: string, done: { title: string; notice: NonNullable<RoomCard['notice']> }, title: string, body: string): AppCardAnswer {
    const writer = this.deps.writer();
    if (!writer?.setState(card.workspaceId, card.id, 'resolved')) {
      return { ok: false, code: 'not_saved', message: 'The answer could not be saved, so the bot was not told. Try again.' };
    }
    this.runs.delete(card.id);
    writer.append({ workspaceId: card.workspaceId, threadId: card.threadId, kind: 'fact', actor: { kind: 'system' }, refs: { appId: service.id, botId }, ...done });
    this.deps.notice({ botId, workspaceId: card.actor.kind === 'bot' ? card.actor.workspaceId : card.workspaceId, key: `app-card:${card.id}`, topic: 'app.answered', title, body, threadId: card.threadId, overCap: true });
    return this.view(card, service, { phase: 'done' });
  }
}

let current: AppCards | null = null;
export function getAppCards(): AppCards | null { return current; }
export function setAppCards(next: AppCards | null): void { current = next; }
