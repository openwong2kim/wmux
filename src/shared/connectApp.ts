// ─── A bot asks for an app of wmux's list — what main and its window say ────
//
// A bot's `login_request` with service `app` posts a card (refs.label `app`,
// refs.appId a service of connectorServices.ts). The owner answers it on this
// computer: the window names the card and what they pressed (APP_CARD_IPC),
// and main does the steps (main/connectors/connectApp.ts).

import type { ConnectorOAuthResult } from './connectorOAuth';
import type { RoomCard } from './room';
import { APP_ROUTINE_FAILED } from './botRoutine';

export type ConnectAppRefusal =
  /** No service of the catalog. */
  | 'unknown_app'
  /** No bot can use a signed-in connection on this system (Windows). */
  | 'platform'
  /** It signs in with the owner's own OAuth client. */
  | 'own_client'
  /** The owner set its connection up in another way: they look at it. */
  | 'review'
  /** The bot has it, with tools. */
  | 'has_it'
  | 'busy'
  /** The library or the secure store cannot be used now. */
  | 'unavailable'
  | 'canceled'
  /** Not signed in: refused, or timed out. */
  | 'not_signed_in'
  /** Its tools could not be read. */
  | 'no_list'
  /** It marks no tool as reading. */
  | 'no_tools'
  /** No such offer, or it is too old. */
  | 'no_offer'
  /** The connection or its sign-in is another one by now. */
  | 'changed'
  /** Tools that are not of the offer, or none. */
  | 'bad_tools';

export interface AppOffer {
  id: string;
  botId: string;
  service: string;
  connectorId: string;
  /** The connection's name: with several for one service, which one it is. */
  connector: string;
  /** The tools to pick from; `title` is the service's own text. */
  tools: Array<{ name: string; title?: string }>;
  /** The connection has these tools already: they are not picked here. */
  fixed?: true;
  /** Its tools that are left out: they may change things, or a worker cannot
   *  name them. */
  leftOut: number;
  /** Reading tools beyond the most a connection holds. */
  beyond?: number;
  /** The other bots that have this connection. */
  alsoFor: string[];
  /** The sign-in itself may change things at the service: the owner's
   *  terminals asked for that, or it has no reading rights apart, or it gave
   *  more than asked (`wider`). The bot still gets the tools above only. */
  mayChange?: true;
  wider?: string[];
}

/** Where a request under way stands. `confirm`: the service signs in at other
 *  addresses than the catalog knows, and the browser opens once the owner
 *  approves them (`approve`). */
/** `signedIn`: a sign-in was made for it, which stays stored. */
export interface AppProgress { phase: 'sign_in' | 'confirm' | 'tools'; consent?: ConnectorOAuthResult['consent']; signedIn?: true }

/** Main-window IPC ({workspaceId, cardId, act, ...}); answers AppCardAnswer. */
export const APP_CARD_IPC = 'factory:app-card';
/** `state` reads; the others are what the owner pressed. */
/** Stop on the line of an app that is being looked up ({workspaceId,
 *  cardId}, main/factory/appAsks.ts); answers `{ok}`. */
export const APP_LOOK_STOP_ACT = 'stop_look';
export type AppCardAct = 'state' | 'connect' | 'approve' | 'cancel' | 'give' | 'decline' | typeof APP_LOOK_STOP_ACT;

export interface AppCardRequest {
  workspaceId: string;
  cardId: string;
  act: AppCardAct;
  /** approve: the addresses that were shown. */
  consentId?: string;
  /** give: the offer that was shown, and the tools of it that stay ticked. */
  offerId?: string;
  tools?: string[];
}

/** Where a card stands. `waiting`: Connect not pressed, or it ended without a
 *  connection (`why`). */
export interface AppCardView {
  /** The bot's name. */
  bot: string;
  app: {
    id: string;
    name: string;
    /** The owner makes an OAuth client at the service first. */
    ownClient?: true;
    /** Its sign-in has no reading rights apart. */
    broad?: true;
  };
  /** Connect opens no browser: that sign-in is stored. */
  signedIn?: true;
  /** No worker of the bot can use an app now: only its questions are looked up. */
  noWorkers?: true;
  phase: 'waiting' | AppProgress['phase'] | 'offer' | 'done';
  consent?: AppProgress['consent'];
  offer?: AppOffer;
  why?: ConnectAppRefusal | 'locked';
  /** It ended after the sign-in, which stays stored. */
  kept?: true;
  /** `done`, but the report the sign-in was for could not begin: main's reason. */
  notRun?: string;
}
export type AppCardAnswer = { ok: true; view: AppCardView } | { ok: false; code: string; message: string };

/** Whether a card answers a question the owner had looked up in an app, or says
 *  why there is no answer: wmux's own line, and still a message to them. Pure. */
export function isAppReply(card: Pick<RoomCard, 'actor' | 'notice'>): boolean {
  return card.actor.kind === 'system' && (isAppText(card) || card.notice?.code === 'app.notAnswered' || card.notice?.code === APP_ROUTINE_FAILED);
}

/** Whether a card holds what an app answered: to a question, or in a routine's
 *  report. It shows whole, as a message does. Pure. */
export function isAppText(card: Pick<RoomCard, 'actor' | 'notice'>): boolean {
  return card.actor.kind === 'system' && ['app.answer', 'app.report', 'app.reportLate'].includes(card.notice?.code ?? '');
}

/** Whether a routine's report did not come, or came without this app, because a
 *  sign-in is over: its card takes that sign-in (main/factory/appCards.ts). Pure. */
export function isSignInOver(card: Pick<RoomCard, 'actor' | 'notice' | 'refs'>): boolean {
  return card.actor.kind === 'system' && card.notice?.args?.why === 'sign_in'
    && (card.notice.code === APP_ROUTINE_FAILED || (card.notice.code === 'app.notAnswered' && !!card.refs?.routineId));
}
