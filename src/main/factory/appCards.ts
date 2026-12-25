// ─── A bot's card for an app: may it ask, and the owner's answer ───────────
//
// The card is a `login_request` room card (refs.label `app`, refs.appId), so it
// is stored, waits over a restart and reaches the phone as one. What the owner
// pressed runs in main (connectors/connectApp.ts); how far that is lives in
// memory only, so after a restart an open card is waiting again.
//
// A bot asks only in a turn the owner is there for, in a conversation with no
// outside text and no signed-in data, and only for an app it could use at
// once: a card that ends in an app nobody can use is worse than none.
//
// Once the owner answered, the bot hears it as main's own notice
// (botNotices.ts), never as the owner's message: that wake is unattended,
// approves nothing, and says how many tools there are, not their names, which
// are the service's text.

import type { BotBinding, BotProfile } from '../../shared/bot';
import { botTemplate } from '../../shared/bot';
import type { Connector } from '../../shared/botConnector';
import type { AppCardAnswer, AppCardRequest, AppCardView, AppOffer, ConnectAppRefusal } from '../../shared/connectApp';
import { CONNECTOR_SERVICES, type ConnectorService } from '../../shared/connectorServices';
import type { RoomCard } from '../../shared/room';
import type { ConnectApp } from '../connectors/connectApp';
import type { BotNoticeInput } from './botNotices';
import type { RoomWriter } from './roomWriter';

export const APP_CARD_LIMITS = { OPEN_PER_BOT: 3 } as const;

export interface AppCardDeps {
  writer: () => Pick<RoomWriter, 'get' | 'find' | 'openCards' | 'setState' | 'append'> | null;
  apps: () => Pick<ConnectApp, 'connect' | 'approve' | 'cancel' | 'give' | 'progress' | 'signedIn'> | null;
  bot: (botId: string) => Pick<BotProfile, 'enabled' | 'template' | 'role' | 'budget'> | null;
  /** The bot's connections now (connectorsForBot). */
  connectors: (botId: string) => readonly Connector[];
  /** The running turn is the owner's own, and clean (runningWakeAttended). */
  attended: (botId: string) => boolean;
  tainted: (botId: string) => boolean;
  signedIn: (botId: string) => boolean;
  /** The owner's message the running turn answers. */
  ownerCard: (botId: string) => string | undefined;
  locked: () => boolean;
  /** Whether a worker can run in the command sandbox here. */
  sandbox: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  notice: (n: BotNoticeInput) => void;
  services?: readonly ConnectorService[];
  platform?: NodeJS.Platform;
  now?: () => number;
}

type Refused = { ok: false; code: 'invalid' | 'not_now'; message: string };
const no = (code: Refused['code'], message: string): Refused => ({ ok: false, code, message });
const REQUEST_KINDS: ReadonlySet<RoomCard['kind']> = new Set(['login_request']);

interface Run { botId: string; service: string; offer?: AppOffer; why?: AppCardView['why']; kept?: true; connecting?: true }

export class AppCards {
  private readonly runs = new Map<string, Run>();
  /** When the owner said Not now, by bot and app. */
  private readonly declined = new Map<string, number>();

  constructor(private readonly deps: AppCardDeps) {}

  private service(id: unknown): ConnectorService | undefined {
    return (this.deps.services ?? CONNECTOR_SERVICES).find((s) => s.id === id);
  }

  /** Put this app to the owner when the bot may: `write` posts the card, in
   *  the same step as the last check, so two calls at once make one. `open`:
   *  the card it has already. */
  async ask<T>(bot: BotBinding, appId: unknown, write: (service: ConnectorService) => T): Promise<{ ok: true; written: T } | { ok: true; open: RoomCard } | Refused> {
    const services = this.deps.services ?? CONNECTOR_SERVICES;
    const service = this.service(appId);
    if (!service) return no('invalid', `app is one of: ${services.map((s) => s.id).join(', ')}`);
    if ((this.deps.platform ?? process.platform) === 'win32') return no('not_now', 'apps do not reach workers on Windows yet: say so to the owner');
    const profile = this.deps.bot(bot.botId);
    if (!profile?.enabled) return no('not_now', 'this bot is not running');
    if (botTemplate(profile) === 'researcher') return no('not_now', 'a researcher reads outside text, and an app is not used beside it: another bot can ask');
    if (profile.budget.maxConcurrentWorkers === 0) return no('not_now', 'your worker limit is 0, and an app is used by workers only: tell the owner that they can allow workers in your settings');
    if (this.deps.signedIn(bot.botId)) return no('not_now', 'this conversation holds data from a connected app, and no app is asked for from it: ask in a new conversation (New conversation)');
    if (this.deps.tainted(bot.botId)) return no('not_now', 'this conversation has taken in outside text, and an app is asked for and used only from one that has not: tell the owner what you wanted it for, and that they can run it in a new conversation');
    if (!this.deps.attended(bot.botId)) return no('not_now', 'an app is asked for only in a turn the owner started: say in your report that you would need it');
    if (this.deps.locked()) return no('not_now', 'the owner has locked all keys and sign-ins for now');
    const has = this.given(bot.botId, service);
    if (has) return no('not_now', `you have ${service.name} already: start a worker with connectors ["${has.name}"] and preset "research"`);
    const support = await this.deps.sandbox().catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
    if (!support.ok) return no('not_now', `a worker with an app runs only in the command sandbox, which is not available here (${support.reason}): tell the owner`);
    const writer = this.deps.writer();
    if (!writer) return no('not_now', 'rooms are not running yet');
    const mine = writer.openCards(bot.workspaceId, REQUEST_KINDS).filter((c) => c.refs?.label === 'app' && c.actor.kind === 'bot' && c.actor.botId === bot.botId);
    const open = mine.find((c) => c.refs?.appId === service.id);
    if (open) return { ok: true, open };
    if (mine.length >= APP_CARD_LIMITS.OPEN_PER_BOT) return no('not_now', `the owner has ${mine.length} cards of yours for apps: wait for their answer`);
    const said = this.declined.get(`${bot.botId} ${service.id}`);
    if (said !== undefined) {
      const words = this.deps.ownerCard(bot.botId);
      const at = words ? writer.get(bot.workspaceId, words)?.at : undefined;
      if (at === undefined || at <= said) return no('not_now', `the owner does not want to connect ${service.name} now: go on without it, and ask again only when they bring it up`);
    }
    return { ok: true, written: write(service) };
  }

  /** What the owner pressed on a card, or how it stands. */
  act(req: AppCardRequest): AppCardAnswer {
    const writer = this.deps.writer();
    const apps = this.deps.apps();
    if (!writer || !apps) return { ok: false, code: 'not_started', message: 'Rooms are not running yet.' };
    const card = typeof req.workspaceId === 'string' && typeof req.cardId === 'string' ? writer.get(req.workspaceId, req.cardId) : null;
    const service = this.service(card?.refs?.appId);
    if (!card || card.kind !== 'login_request' || card.refs?.label !== 'app' || card.actor.kind !== 'bot' || !service) {
      return { ok: false, code: 'invalid_card', message: 'no such request card' };
    }
    if (card.state !== 'open') return this.view(card, service, { phase: 'done' });
    const { botId } = card.actor;
    // The owner gave the bot the app on the Connectors page meanwhile.
    const has = this.given(botId, service);
    if (has) {
      this.cancel(card.id);
      this.connected(card, botId, service, has.name, has.tools);
      return this.view(card, service, { phase: 'done' });
    }
    switch (req.act) {
      case 'connect': if (service.setup === 'oauth') this.connect(card, botId, service, apps); break;
      case 'approve': if (typeof req.consentId === 'string') apps.approve(botId, service.id, req.consentId); break;
      case 'cancel': this.cancel(card.id); break;
      case 'give': return this.give(card, botId, service, apps, req);
      case 'decline':
        this.cancel(card.id);
        this.declined.set(`${botId} ${service.id}`, (this.deps.now ?? Date.now)());
        this.settle(card, botId, { title: `Not connected: ${service.name}`, notice: { code: 'app.declined', args: { app: service.name } } },
          `The owner does not want to connect ${service.name} now.`, 'Go on without it, or say what you cannot do without it. Do not ask for it again unless they bring it up.');
        return this.view(card, service, { phase: 'done' });
      case 'state': break;
      default: return { ok: false, code: 'invalid', message: 'unknown act' };
    }
    return this.view(card, service);
  }

  private view(card: RoomCard, service: ConnectorService, fixed?: Pick<AppCardView, 'phase'>): AppCardAnswer {
    const app = { id: service.id, name: service.name, ...(service.setup !== 'oauth' ? { ownClient: true as const } : {}), ...(!service.readScopes ? { broad: true as const } : {}) };
    if (fixed) return { ok: true, view: { app, ...fixed } };
    const run = this.runs.get(card.id);
    const botId = card.actor.kind === 'bot' ? card.actor.botId : '';
    const progress = run?.connecting ? this.deps.apps()?.progress(botId, service.id) : null;
    if (progress) return { ok: true, view: { app, ...progress } };
    if (run?.offer) return { ok: true, view: { app, phase: 'offer', offer: run.offer } };
    return { ok: true, view: { app, phase: 'waiting', ...(this.deps.apps()?.signedIn(botId, service.id) ? { signedIn: true as const } : {}), ...(run?.why ? { why: run.why } : {}), ...(run?.kept ? { kept: true as const } : {}) } };
  }

  /** Stop what runs for a card. Its sign-in may just have been made: then the
   *  card says that it stays stored (`kept`). */
  private cancel(cardId: string): void {
    const run = this.runs.get(cardId);
    if (!run) return;
    this.runs.set(cardId, { botId: run.botId, service: run.service });
    if (run.connecting) this.deps.apps()?.cancel(run.botId, run.service);
  }

  /** The bot was removed: nothing more is connected for it. */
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
    void apps.connect(botId, service.id).then((r) => {
      if (r.ok) { ended({ offer: r.offer }); return; }
      // `has_it`: the next look at the card closes it (act).
      ended({ ...(r.code === 'canceled' ? {} : { why: r.code }), ...(r.signedIn ? { kept: true as const } : {}) });
    }, () => ended({ why: 'unavailable' }));
  }

  /** The bot's connection to the app, with tools; null when it has none. */
  private given(botId: string, service: ConnectorService): { name: string; tools: number } | null {
    for (const c of this.deps.connectors(botId)) {
      if (c.remote?.url === service.url && c.tools.mode === 'listed' && c.tools.allowed.length > 0) return { name: c.name, tools: c.tools.allowed.length };
    }
    return null;
  }

  private give(card: RoomCard, botId: string, service: ConnectorService, apps: Pick<ConnectApp, 'give'>, req: AppCardRequest): AppCardAnswer {
    const tools = Array.isArray(req.tools) ? req.tools.filter((t): t is string => typeof t === 'string') : [];
    if (!this.deps.bot(botId)) return { ok: false, code: 'invalid_card', message: 'the bot is gone' };
    const r = apps.give(botId, typeof req.offerId === 'string' ? req.offerId : '', tools);
    if (!r.ok) {
      // The same list with nothing ticked stays; every other end needs a new one.
      if (r.code !== 'bad_tools') this.runs.set(card.id, { botId, service: service.id, why: r.code satisfies ConnectAppRefusal });
      return this.view(card, service);
    }
    const name = this.deps.connectors(botId).find((c) => c.id === r.connectorId)?.name ?? service.id;
    this.connected(card, botId, service, name, r.tools);
    return this.view(card, service, { phase: 'done' });
  }

  private connected(card: RoomCard, botId: string, service: ConnectorService, connector: string, tools: number): void {
    this.settle(card, botId, { title: `Connected: ${service.name} · ${tools} reading tools`, notice: { code: 'app.connected', args: { app: service.name, count: tools } } },
      `${service.name} is connected for you, with ${tools} reading tool${tools === 1 ? '' : 's'}.`,
      `Go on with what you wanted it for: start a worker with connectors ["${connector}"] and preset "research". The worker sees the tools; they only read.`);
  }

  /** Close the card, once, and tell the bot that asked. */
  private settle(card: RoomCard, botId: string, done: { title: string; notice: NonNullable<RoomCard['notice']> }, title: string, body: string): void {
    this.runs.delete(card.id);
    const writer = this.deps.writer();
    if (!writer?.setState(card.workspaceId, card.id, 'resolved')) return;
    writer.append({ workspaceId: card.workspaceId, threadId: card.threadId, kind: 'fact', actor: { kind: 'system' }, ...done });
    this.deps.notice({ botId, workspaceId: card.actor.kind === 'bot' ? card.actor.workspaceId : card.workspaceId, key: `app-card:${card.id}`, topic: 'app.answered', title, body, threadId: card.threadId });
  }
}

let current: AppCards | null = null;
export function getAppCards(): AppCards | null { return current; }
export function setAppCards(next: AppCards | null): void { current = next; }
