// bot.paneSend — a bot's one message to a pane the owner handed it at the
// drive level (main/factory/handSend.ts), registered as the `hand-send`
// factory module. Only a bot (the binding names it), only while the
// factory runs and the bot may act.

import { ipcMain } from 'electron';
import { appsNotOf } from '../../connectors/appPanes';
import { askingKeysOf } from '../../factory/keyPanes';
import { botMayUseKeys } from '../../factory/secretGrants';
import { BOT_HAND_IPC, HAND_LIMITS, PANE_SEND_RPC, type HandGrant, type HandGrantRequest, type HandEndReason, type HandNoDrive, type HandPaneCheck, type HandResult, type HandedPane } from '../../../shared/botHand';
import { parseDeliveryPresence } from '../../../shared/deliveryPresence';
import { isAgentSlug } from '../../../shared/agentIdentity';
import { isMainWindowSender } from '../../ipc/mainWindowSender';
import type { GatedSubmitResult } from '../../../shared/ptyMessageDelivery';
import type { RpcContext } from '../../../shared/rpc';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryRouter } from '../../factory/factoryHost';
import { getFactorySettings, onFactorySettingsChanged } from '../../factory/factorySettings';
import { getBotRuntime } from '../../factory/BotRuntime';
import { getBotStore } from '../../factory/botStore';
import { noteSent } from '../../factory/budget';
import { isWakeStoppedByOwner } from '../../factory/factoryStop';
import { conversationMarks, conversationSignedIn, conversationTainted, noteMarkRefusal, signedInHeldForWake } from '../../factory/conversationMarks';
import { currentWakeItem } from '../../factory/wakeQueue';
import { conversationHoldsBoth, runningWakeTainted } from '../../factory/wakeTaint';
import { getRoutineStore } from '../../factory/routines';
import { getHandGrants, getHandReads, setHandChangeListener, type HandChange } from '../../factory/handGrants';
import { getRoomWriter } from '../../factory/roomWriter';
import { BOT_EVENT, type BotEventPayload } from '../../../shared/bot';
import { dmThreadId } from '../../../shared/room';
import { deliverHandSend, type HandSendPorts } from '../../factory/handSend';
import { readWorkspaceAutonomyEntry } from '../../workspace/workspaceAutonomy';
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
 *  owner wrote. A conversation marked signed-in only by reading a pane its
 *  owner handed it is left to the read rule (HandReads.mayDrive: back into
 *  that pane only). */
export function handWakeVerdict(botId: string): ReturnType<HandSendPorts['wake']> {
  const item = currentWakeItem(botId);
  if (!item) return { ok: false, code: 'not_owner_words', message: 'only a turn your owner started may send to a pane' };
  const signedInByHandedRead = !signedInHeldForWake(botId) && conversationMarks(botId)?.signedIn === true && getHandReads().onlyHandedMarks(botId);
  if (runningWakeTainted(botId) || (conversationSignedIn(botId) && !signedInByHandedRead)) {
    if (!runningWakeTainted(botId)) noteMarkRefusal(botId, 'signedIn');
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

const NO_DRIVE_MESSAGE: Record<HandNoDrive, string> = {
  no_agent: 'a pane runs no agent, so it can be handed to read only',
  bypass: 'a pane\'s agent runs with its permission prompts bypassed, so it can be handed to read only',
  pointer: 'a pane\'s agent takes only wmux\'s own pointer line, so it can be handed to read only',
  app: 'a pane\'s agent can use an app this bot does not have, so it can be handed to read only',
  key: 'a pane\'s agent holds a key that asks you before each use, so it can be handed to read only',
  unchecked: 'wmux could not check how a pane\'s agent was started, so it can be handed to read only for now',
};

/** What main reads of a pane to hand it. `state` null: the agent state
 *  could not be read (not the same as no agent). */
export interface HandPaneFacts {
  workspaceId: string | null;
  state: { agentName: string | null; incarnationId: string } | null;
  bypass: boolean | 'unknown';
  /** The connections its agent was given and the bot does not have. */
  apps: string[];
  /** The keys it holds that ask the owner before each use; null: not readable. */
  keys: string[] | null;
  /** The daemon answered that its agent gets only wmux's pointer line. */
  pointer: boolean;
}

type FactsDeps = Pick<FactoryHostDeps, 'getDaemonClient' | 'resolvePtyWorkspace'>;

export async function readHandPaneFacts(ptyId: string, botId: string, deps: FactsDeps): Promise<HandPaneFacts> {
  const dc = deps.getDaemonClient();
  const [workspaceId, state, bypass, presence, keys] = await Promise.all([
    deps.resolvePtyWorkspace(ptyId).catch(() => null),
    (async () => {
      try {
        return dc?.isConnected ? await dc.getAgentState(ptyId, { timeoutMs: 1_000 }) : null;
      } catch {
        return null;
      }
    })(),
    paneBypassVerdict(ptyId, dc),
    (async () => {
      if (!dc?.isConnected) return undefined;
      try {
        return parseDeliveryPresence(await dc.rpc('daemon.deliveryPresence', { id: ptyId, phase: 'paste' }, { timeoutMs: 1_500 }), isAgentSlug);
      } catch {
        return undefined;
      }
    })(),
    askingKeysOf(ptyId).catch(() => null),
  ]);
  return {
    workspaceId,
    state: state ? { agentName: state.agentName, incarnationId: state.incarnationId } : null,
    bypass,
    apps: appsNotOf(ptyId, botId),
    keys,
    // Only a positive answer: a passing "none" (a busy composer) is not it.
    pointer: !!presence && presence.tier !== 'none' && presence.input === 'pointer',
  };
}

/** Whether a pane may be handed at the Drive level (the dialog and grant
 *  apply this one rule). A pane whose launch could not be read (the daemon
 *  did not answer, or has no row for it) is not driven, as at send time;
 *  Watch stays open. */
export function handDriveVerdict(f: HandPaneFacts): { ok: true } | { ok: false; why: HandNoDrive } {
  if (!f.state?.agentName) return { ok: false, why: 'no_agent' };
  if (f.bypass === true) return { ok: false, why: 'bypass' };
  if (f.bypass === 'unknown') return { ok: false, why: 'unchecked' };
  if (f.apps.length > 0) return { ok: false, why: 'app' };
  if (!f.keys) return { ok: false, why: 'unchecked' };
  if (f.keys.length > 0) return { ok: false, why: 'key' };
  if (f.pointer) return { ok: false, why: 'pointer' };
  return { ok: true };
}

/** The dialog's question: what each listed pane of a workspace can be handed as. */
export async function checkFromWindow(raw: unknown, deps: FactsDeps): Promise<{ ok: true; panes: HandPaneCheck[] } | { ok: false; code: 'invalid_argument'; message: string }> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { workspaceId?: unknown; ptyIds?: unknown; botId?: unknown };
  if (typeof r.workspaceId !== 'string' || !Array.isArray(r.ptyIds) || r.ptyIds.length > HAND_LIMITS.PANES_MAX * 4 || !r.ptyIds.every((id) => typeof id === 'string')) {
    return { ok: false, code: 'invalid_argument', message: 'name a workspace and its panes' };
  }
  const ws = r.workspaceId;
  const panes = await Promise.all((r.ptyIds as string[]).map(async (ptyId): Promise<HandPaneCheck> => {
    const f = await readHandPaneFacts(ptyId, typeof r.botId === 'string' ? r.botId : '', deps);
    const live = f.workspaceId === ws && f.state !== null;
    const drive = handDriveVerdict(f);
    return { ptyId, live, canDrive: live && drive.ok, ...(drive.ok ? {} : { noDrive: drive.why, ...(drive.why === 'app' ? { apps: f.apps } : drive.why === 'key' ? { keys: f.keys ?? [] } : {}) }) };
  }));
  return { ok: true, panes };
}

/**
 * The owner's grant from the window: each pane must be live in the named
 * workspace, with its agent state read now. A pane at the Drive level must
 * pass handDriveVerdict, the dialog's own rule.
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
  let noDrive: HandNoDrive | null = null;
  if (Array.isArray(r.panes) && r.panes.length <= HAND_LIMITS.PANES_MAX && typeof r.workspaceId === 'string') {
    await Promise.all(r.panes.map(async (p) => {
      const ptyId = (p as { ptyId?: unknown })?.ptyId;
      if (typeof ptyId !== 'string' || facts.has(ptyId)) return;
      const f = await readHandPaneFacts(ptyId, typeof r.botId === 'string' ? r.botId : '', deps);
      // No answer is not "no agent": a grant made on it would skip the
      // agent check for good. The daemon answers a shell pane with a state
      // whose agentName is null; null itself means it could not be read.
      if (!f.state) unknownAgent = true;
      if ((p as { level?: unknown }).level === 'drive') {
        const v = handDriveVerdict(f);
        if (!v.ok) noDrive = v.why;
      }
      const tag = (p as { tag?: unknown }).tag;
      facts.set(ptyId, {
        live: f.workspaceId === r.workspaceId,
        ...(f.state?.agentName ? { incarnationId: f.state.incarnationId } : {}),
        ...(typeof tag === 'string' && TAG_RE.test(tag.replace(/^#/, '')) ? { tag: tag.replace(/^#/, '') } : {}),
      });
    }));
  }
  if (unknownAgent) return { ok: false, code: 'not_found', message: 'a pane\'s agent could not be read right now; try again' };
  if (noDrive) return { ok: false, code: 'drive_refused', message: NO_DRIVE_MESSAGE[noDrive as HandNoDrive] };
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
  ipcMain.handle(BOT_HAND_IPC.check, guard((req) => checkFromWindow(req, deps)));
  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
  };
}

/** "15:04", local time. */
function clock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function paneName(p: HandedPane): string {
  return p.tag ? `#${p.tag}` : 'a pane';
}

const END_WORDS: Record<HandEndReason, string> = {
  taken_back: 'you took it back',
  expired: 'its time ran out',
  pane_closed: 'the pane closed',
  agent_changed: 'the agent in it changed',
  bot_off: 'the bot was stopped or turned off',
  bots_off: 'bots were turned off',
};

/** The centred line in the bot's 1:1 for a hand-off made, extended or
 *  ended; null for a logged send, which posts none. Pure. */
export function handLine(grant: HandGrant | null, change: HandChange, endedPanes: readonly HandedPane[]): string | null {
  if (change.kind === 'granted' && grant) {
    const panes = grant.panes.map((p) => `${paneName(p)} (${p.level === 'drive' ? 'can type' : 'can read'})`).join(', ');
    return `You handed it ${panes}, until ${clock(grant.until)}.`;
  }
  if (change.kind === 'extended' && grant) {
    return `You gave it more time with ${grant.panes.map(paneName).join(', ')}, until ${clock(grant.until)}.`;
  }
  if (change.kind === 'ended') {
    const names = endedPanes.length > 0 ? endedPanes.map(paneName).join(', ') : 'the handed panes';
    return `${names} ${endedPanes.length === 1 ? 'is' : 'are'} yours again: ${END_WORDS[change.reason]}.`;
  }
  return null;
}

/**
 * Told of every grant change: the window reads the grants again
 * (BOT_EVENT hands-changed) and a hand-off made or ended leaves a line in
 * the bot's 1:1, as does an extension; `drives`: with a pane it may type
 * into. `known` remembers each grant's panes, so an end names them.
 */
export function handChangeReporter(deps: { send: (payload: BotEventPayload) => void; post: (botId: string, line: string, drives: boolean) => void }) {
  const known = new Map<string, HandedPane[]>();
  return (botId: string, grant: HandGrant | null, change: HandChange): void => {
    let ended: HandedPane[] = [];
    if (change.kind === 'ended') {
      const ids = new Set(change.ptyIds);
      const all = [...known.entries()].filter(([, panes]) => panes.some((p) => ids.has(p.ptyId)));
      ended = all.flatMap(([, panes]) => panes.filter((p) => ids.has(p.ptyId)));
      if (!grant) for (const [id] of all) known.delete(id);
    }
    if (grant) known.set(grant.grantId, grant.panes.map((p) => ({ ...p })));
    try {
      deps.send({ type: 'hands-changed', botId });
    } catch { /* the window reads the grants on its next event */ }
    const line = handLine(grant, change, ended);
    if (line) {
      try {
        deps.post(botId, line, (change.kind === 'ended' ? ended : grant?.panes ?? []).some((p) => p.level === 'drive'));
      } catch (err) {
        console.warn(`[factory] hand line for ${botId} not posted: ${String(err)}`);
      }
    }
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
        holdsBoth: (botId) => conversationHoldsBoth(botId) !== null,
        approvalPress: (workspaceId) => {
          const entry = readWorkspaceAutonomyEntry(workspaceId);
          return !!entry?.mode && entry.mode !== 'off' && entry.approvalPress === true;
        },
        paneWorkspace: (ptyId) => hostDeps.resolvePtyWorkspace(ptyId),
        bypass: (ptyId) => paneBypassVerdict(ptyId, hostDeps.getDaemonClient()),
        apps: appsNotOf,
        askingKeys: askingKeysOf,
        mayUseKeys: botMayUseKeys,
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
      setHandChangeListener(handChangeReporter({
        send: (payload) => {
          const win = hostDeps.getMainWindow();
          if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
        },
        post: (botId, line, drives) => {
          const bot = getBotStore()?.get(botId);
          if (!bot) return;
          getRoomWriter()?.append({ workspaceId: bot.workspaceId, threadId: dmThreadId(bot.id), kind: 'fact', actor: { kind: 'system' }, title: line });
          // Made, extended or ended: it could write to a pane until now.
          if (drives) getBotStore()?.mutateUsage(botId, (u) => noteSent(u, { panes: Date.now() }));
        },
      }));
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
      // Quitting: the grants end with the app, with no line and no push.
      setHandChangeListener(null);
      getHandGrants().endAll('bots_off');
    },
  };
});
