// ─── Access requests over the pipe — the owner's only ──────────────────────
//
// The asks a bot dropped because their author may not ask it
// (main/factory/accessRequests.ts), and the owner's answer to each:
//
//   access.list   — the requests, newest activity first; a request whose bot
//                   is gone or now acts on another repository is closed as
//                   gone first.
//   access.decide — allow, deny or dismiss (Not now) one open request. Allow
//                   grants that person for that repository on the bot
//                   (shared/botAskers.ts grantAsker): never the factory's
//                   trusted authors, which it does not touch. It is refused
//                   for a bot whose engine cannot hold its tools back, or on
//                   the owner's own Hermes, and when the bot's list is full;
//                   the request then stays open.
//
// Both are the operator's only: no bot and no pane reads or answers them.

import type { RpcContext } from '../../../shared/rpc';
import { ACCESS_RPC, grantAsker } from '../../../shared/botAskers';
import { normalizeRepoKey } from '../../../shared/repoKey';
import { registerFactoryRpcModule } from '../../factory/factoryHost';
import { getAccessRequestStore, type AccessRequestStore } from '../../factory/accessRequests';
import { askerGrantRefusal, getBotStore, type BotStore } from '../../factory/botStore';
import { getBotRuntime } from '../../factory/BotRuntime';

type Refusal = { ok: false; code: string; message: string };
const refuse = (code: string, message: string): Refusal => ({ ok: false, code, message });

export interface AccessRpcDeps {
  requests: () => AccessRequestStore | null;
  bots: () => BotStore | null;
  profileChanged?: (botId: string) => void;
  now?: () => number;
}

const operator = (ctx: RpcContext | undefined): boolean => ctx?.operator === true && !ctx.bot;

/** Close as gone each open request whose bot is missing or now acts on another repository. */
function reconcile(requests: AccessRequestStore, bots: BotStore): void {
  for (const r of requests.list({ open: true })) {
    const bot = bots.get(r.botId);
    if (!bot || normalizeRepoKey(bot.repo?.repoKey) !== r.repoKey) requests.decide(r.id, 'gone');
  }
}

export function handleAccessList(deps: AccessRpcDeps, params: Record<string, unknown>, ctx: RpcContext | undefined): unknown {
  if (!operator(ctx)) return refuse('forbidden', 'access.list is for the operator only');
  const requests = deps.requests();
  const bots = deps.bots();
  if (!requests || !bots) return refuse('not_started', 'access requests are not running');
  reconcile(requests, bots);
  const botId = typeof params.botId === 'string' ? params.botId : undefined;
  const list = requests.list({ ...(botId ? { botId } : {}), open: params.open === true });
  const overflow: Record<string, number> = {};
  for (const id of new Set(list.map((r) => r.botId))) {
    const n = requests.overflowOf(id);
    if (n > 0) overflow[id] = n;
  }
  return { ok: true, requests: list, overflow };
}

export function handleAccessDecide(deps: AccessRpcDeps, params: Record<string, unknown>, ctx: RpcContext | undefined): unknown {
  if (!operator(ctx)) return refuse('forbidden', 'access.decide is for the operator only');
  const requests = deps.requests();
  const bots = deps.bots();
  if (!requests || !bots) return refuse('not_started', 'access requests are not running');
  const id = typeof params.id === 'string' ? params.id : '';
  const decision = params.decision;
  if (decision !== 'allow' && decision !== 'deny' && decision !== 'dismiss') return refuse('invalid_argument', 'decision must be allow, deny or dismiss');
  const req = requests.get(id);
  if (!req || req.state !== 'open') return refuse('not_open', 'that request is not open');
  if (decision === 'deny' || decision === 'dismiss') {
    requests.decide(id, decision === 'deny' ? 'denied' : 'dismissed');
    return { ok: true, state: decision === 'deny' ? 'denied' : 'dismissed' };
  }
  const bot = bots.get(req.botId);
  if (!bot || normalizeRepoKey(bot.repo?.repoKey) !== req.repoKey) {
    requests.decide(id, 'gone');
    return refuse('gone', 'the bot is gone or now acts on another repository');
  }
  const engine = askerGrantRefusal(bot.engine);
  if (engine) return refuse('engine', engine);
  const grant = grantAsker(bot.askers, req.identity, req.repoKey, (deps.now ?? Date.now)());
  if (grant.kind === 'full') return refuse('full', 'this bot already lets 50 people ask it; remove one first');
  if (grant.kind === 'add') {
    const r = bots.update(bot.id, { askers: grant.askers });
    if (!r.ok) return refuse(r.code, r.message);
    deps.profileChanged?.(bot.id);
  }
  requests.decide(id, 'allowed');
  return { ok: true, state: 'allowed', result: grant.kind === 'add' ? 'added' : 'listed' };
}

registerFactoryRpcModule('access', (router) => {
  const deps: AccessRpcDeps = {
    requests: getAccessRequestStore,
    bots: getBotStore,
    profileChanged: (botId) => getBotRuntime()?.profileChanged(botId),
  };
  router.register(ACCESS_RPC.list, async (params, ctx) => handleAccessList(deps, params, ctx));
  router.register(ACCESS_RPC.decide, async (params, ctx) => handleAccessDecide(deps, params, ctx));
  return { start() { /* the store starts with the trigger module */ }, dispose() { /* nothing held */ } };
});
