// bot.paneSend — a bot's one message to a pane the owner handed it at the
// drive level (main/factory/handSend.ts), registered as the `hand-send`
// factory module. Only a bot (the binding names it), only while the
// factory runs and the bot may act.

import { ipcMain } from 'electron';
import { BOT_HAND_IPC, HAND_LIMITS, PANE_SEND_RPC, type HandGrant, type HandGrantRequest, type HandResult } from '../../../shared/botHand';
import { isMainWindowSender } from '../../ipc/mainWindowSender';
import type { GatedSubmitResult } from '../../../shared/ptyMessageDelivery';
import type { RpcContext } from '../../../shared/rpc';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryRouter } from '../../factory/factoryHost';
import { getFactorySettings, onFactorySettingsChanged } from '../../factory/factorySettings';
import { getBotRuntime } from '../../factory/BotRuntime';
import { getBotStore } from '../../factory/botStore';
import { isWakeStoppedByOwner } from '../../factory/factoryStop';
import { conversationSignedIn, conversationTainted } from '../../factory/conversationMarks';
import { currentWakeItem } from '../../factory/wakeQueue';
import { runningWakeTainted } from '../../factory/wakeTaint';
import { getRoutineStore } from '../../factory/routines';
import { getHandGrants, getHandReads } from '../../factory/handGrants';
import { deliverHandSend, type HandSendPorts } from '../../factory/handSend';
import { readWorkspaceAutonomyEntry } from '../../workspace/workspaceFactsFeed';
import { turnOnOwnerWords } from './routine.rpc';
import { sessionRunsBypassClaude } from '../../worktask/fanoutInheritedMode';
import type { DaemonClient } from '../../DaemonClient';

type HandSubmit = HandSendPorts['submit'];

/** The gated submit (main/index.ts sets it: input.rpc's, waiting for quiet). */
let handSubmit: HandSubmit | null = null;

export function setHandPaneSubmit(fn: HandSubmit | null): void {
  handSubmit = fn;
}

/** The running wake may drive a pane: it came with no outside text and no
 *  signed-in task's data, and it is the owner's own words or a routine the
 *  owner wrote. */
export function handWakeVerdict(botId: string): ReturnType<HandSendPorts['wake']> {
  const item = currentWakeItem(botId);
  if (!item) return { ok: false, code: 'not_owner_words', message: 'only a turn your owner started may send to a pane' };
  if (runningWakeTainted(botId) || conversationSignedIn(botId)) {
    return { ok: false, code: 'tainted', message: 'this turn carries outside text, so it sends nothing to a pane' };
  }
  // The owner's own message, an answered handoff, or the owner's Run.
  if (turnOnOwnerWords(botId) || item.reason.kind === 'manual') return { ok: true };
  if (item.reason.kind === 'routine' && getRoutineStore()?.get(item.reason.routineId)?.author === 'owner') return { ok: true };
  return { ok: false, code: 'not_owner_words', message: 'only your owner\'s own words, or a routine your owner wrote, may send to a pane' };
}

/** Why a bot may not act now, or null (the same check as worker_message). */
export function handBotRefusal(botId: string): string | null {
  if (!getFactorySettings().enabled) return 'the agent factory is off';
  const wakeId = getBotRuntime()?.currentTurn(botId)?.wakeId ?? '';
  if (wakeId && isWakeStoppedByOwner(wakeId)) return 'your work was stopped in this turn';
  const profile = getBotStore()?.get(botId) ?? null;
  if (!profile || !profile.enabled) return 'the bot was removed or disabled';
  if (profile.parked) return `the bot is parked (${profile.parked.reason})`;
  return null;
}

/**
 * Whether the pane's agent runs with its permission prompts bypassed, from
 * the daemon's session list (`liveClaudeBypass`). No daemon, an error, or no
 * row for the pane: 'unknown', which refuses the send. An agent whose mode
 * the daemon does not report reads as not bypassed (the grant dialog warns).
 */
export async function paneBypassVerdict(ptyId: string, dc: Pick<DaemonClient, 'isConnected' | 'rpc'> | null): Promise<boolean | 'unknown'> {
  if (!dc?.isConnected) return 'unknown';
  try {
    const reply = await dc.rpc('daemon.listSessions', {}, { timeoutMs: 2_000 });
    const rows: unknown[] = Array.isArray(reply) ? reply : Array.isArray((reply as { sessions?: unknown } | null)?.sessions) ? (reply as { sessions: unknown[] }).sessions : [];
    const row = rows.find((s) => !!s && typeof s === 'object' && (s as { id?: unknown }).id === ptyId);
    return row ? sessionRunsBypassClaude(row) : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface HandSendRpcDeps {
  ports: () => HandSendPorts | null;
}

export function registerHandSendRpc(router: Pick<FactoryRouter, 'register'>, deps: HandSendRpcDeps): void {
  router.register(PANE_SEND_RPC, async (raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return { ok: false, code: 'not_authorized', message: 'only a bot sends to a pane handed to it' };
    const ports = deps.ports();
    if (!ports) return { ok: false, code: 'not_authorized', message: 'the agent factory has not started' };
    return deliverHandSend(ports, ctx.bot.botId, raw);
  });
}

const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * The owner's grant from the window: each pane must be live in the named
 * workspace; its agent session is read from the daemon now (none, or no
 * daemon: a shell pane, which takes no drive send).
 */
export async function grantFromWindow(
  raw: unknown,
  deps: Pick<FactoryHostDeps, 'getDaemonClient' | 'resolvePtyWorkspace'>,
): Promise<HandResult<{ grant: HandGrant }>> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<HandGrantRequest>;
  if (!getFactorySettings().enabled) return { ok: false, code: 'not_authorized', message: 'bots are off' };
  const profile = typeof r.botId === 'string' ? getBotStore()?.get(r.botId) ?? null : null;
  if (!profile || !profile.enabled || profile.parked) return { ok: false, code: 'not_found', message: 'no such bot that is on' };
  // Taken before any await: a Stop or a bot going off meanwhile refuses it.
  const epoch = getHandGrants().epoch();
  const facts = new Map<string, { live: boolean; incarnationId?: string; tag?: string }>();
  let unknownAgent = false;
  if (Array.isArray(r.panes) && r.panes.length <= HAND_LIMITS.PANES_MAX && typeof r.workspaceId === 'string') {
    const dc = deps.getDaemonClient();
    await Promise.all(r.panes.map(async (p) => {
      const ptyId = (p as { ptyId?: unknown })?.ptyId;
      if (typeof ptyId !== 'string' || facts.has(ptyId)) return;
      const owner = await deps.resolvePtyWorkspace(ptyId).catch(() => null);
      // No answer is not "no agent": a grant made on it would skip the
      // agent check for good. The daemon answers a shell pane with a state
      // whose agentName is null; null itself means it could not be read.
      const state = dc?.isConnected ? await dc.getAgentState(ptyId, { timeoutMs: 1_000 }).catch(() => null) : null;
      if (!state) unknownAgent = true;
      const tag = (p as { tag?: unknown }).tag;
      facts.set(ptyId, {
        live: owner === r.workspaceId,
        ...(state?.agentName && state.incarnationId ? { incarnationId: state.incarnationId } : {}),
        ...(typeof tag === 'string' && TAG_RE.test(tag.replace(/^#/, '')) ? { tag: tag.replace(/^#/, '') } : {}),
      });
    }));
  }
  if (unknownAgent) return { ok: false, code: 'not_found', message: 'a pane\'s agent could not be read right now; try again' };
  // Read again after the awaits.
  const now = typeof r.botId === 'string' ? getBotStore()?.get(r.botId) ?? null : null;
  if (!getFactorySettings().enabled || !now || !now.enabled || now.parked) return { ok: false, code: 'not_authorized', message: 'the bot was stopped or turned off; hand it again' };
  return getHandGrants().grant(raw, (ptyId) => facts.get(ptyId) ?? { live: false }, { epoch });
}

/** The main-window IPC handlers (the owner only). Each answers only the main
 *  window's top frame and never throws. */
export function registerHandIpc(deps: Pick<FactoryHostDeps, 'getMainWindow' | 'getDaemonClient' | 'resolvePtyWorkspace'>): () => void {
  const channels = Object.values(BOT_HAND_IPC);
  for (const c of channels) ipcMain.removeHandler(c);
  const denied = { ok: false, code: 'not_authorized', message: 'only the wmux window may do this' } as const;
  const guard = <R>(fn: (req: unknown) => R | Promise<R>) =>
    async (e: Electron.IpcMainInvokeEvent, req: unknown): Promise<R | typeof denied | { ok: false; code: 'invalid_argument'; message: string }> => {
      if (!isMainWindowSender(e, deps.getMainWindow())) return denied;
      try {
        return await fn(req);
      } catch {
        return { ok: false, code: 'invalid_argument', message: 'The request failed.' };
      }
    };
  ipcMain.handle(BOT_HAND_IPC.list, guard(() => ({ ok: true as const, grants: getHandGrants().list() })));
  ipcMain.handle(BOT_HAND_IPC.grant, guard((req) => grantFromWindow(req, deps)));
  ipcMain.handle(BOT_HAND_IPC.extend, guard((req) => {
    const p = (req && typeof req === 'object' ? req : {}) as { grantId?: unknown; until?: unknown };
    return getHandGrants().extend(p.grantId, p.until);
  }));
  ipcMain.handle(BOT_HAND_IPC.takeBack, guard((req) => getHandGrants().takeBack(req)));
  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
  };
}

registerFactoryRpcModule('hand-send', (router, hostDeps) => {
  registerHandSendRpc(router, {
    ports: () => {
      const submit = handSubmit;
      if (!submit) return null;
      return {
        grants: getHandGrants(),
        reads: getHandReads(),
        botName: (botId) => getBotStore()?.get(botId)?.name || 'the bot',
        refusal: handBotRefusal,
        wake: handWakeVerdict,
        wakeId: (botId) => currentWakeItem(botId)?.id ?? null,
        conversationTainted,
        approvalPress: (workspaceId) => {
          const entry = readWorkspaceAutonomyEntry(workspaceId);
          return !!entry?.mode && entry.mode !== 'off' && entry.approvalPress === true;
        },
        paneWorkspace: (ptyId) => hostDeps.resolvePtyWorkspace(ptyId),
        bypass: (ptyId) => paneBypassVerdict(ptyId, hostDeps.getDaemonClient()),
        submit: (ptyId, text, opts): Promise<GatedSubmitResult> => submit(ptyId, text, opts),
      };
    },
  });
  let off: (() => void) | null = null;
  let offIpc: (() => void) | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  return {
    start() {
      offIpc = registerHandIpc(hostDeps);
      // Ends fire at their time, not only at the next use, so the window's
      // who-drives marker goes when the grant does.
      sweepTimer = setInterval(() => getHandGrants().sweep(), 15_000);
      sweepTimer.unref?.();
      // The bots switch going off ends every grant.
      off = onFactorySettingsChanged(() => {
        if (!getFactorySettings().enabled) getHandGrants().endAll('bots_off');
      });
    },
    dispose() {
      off?.();
      off = null;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      offIpc?.();
      offIpc = null;
      getHandGrants().endAll('bots_off');
    },
  };
});
