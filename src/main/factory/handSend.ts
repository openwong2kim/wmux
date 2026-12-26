// ─── pane_send: a bot's one message to a pane the owner handed it ──────────
//
// Drive level only, and only to the agent the pane was handed with: one
// wrapped text message (handSendText) through the gated submit, never a
// key. It waits for the pane to be quiet (a draft or someone typing holds
// it), pastes, and presses Enter; right before the paste and right before
// the Enter it asks again whether the grant, the bot and the conversation
// still allow it (a take-back in between stops it there). A pane whose
// workspace lets automation answer approvals takes no drive send, and an
// approval or trust prompt on screen refuses it (the delivery gate), and so
// does an agent wmux can tell runs with its permission prompts bypassed.
//
// Who may send: the bot that holds the grant, in a wake that came clean
// (no outside text), on the owner's own words or a routine the owner wrote,
// in a conversation that has read no pane but this one (HandReads). Every
// attempt goes to the grant's log.
import {
  HAND_LIMITS,
  handSendText,
  handTextClean,
  type HandRefusalCode,
  type HandResult,
} from '../../shared/botHand';
import type { GatedSubmitResult } from '../../shared/ptyMessageDelivery';
import { registerDeliveryCheck } from '../pipe/deliveryGuards';
import { noteMarkRefusal } from './conversationMarks';
import type { HandGrants, HandReads } from './handGrants';

export interface HandSendPorts {
  grants: HandGrants;
  reads: HandReads;
  botName: (botId: string) => string;
  /** Why the bot may not act now (bots off, the bot off or parked, its
   *  wake stopped by the owner), or null. */
  refusal: (botId: string) => string | null;
  /** The running wake: clean by origin, and the owner's own words or a
   *  routine the owner wrote; else why not. */
  wake: (botId: string) => { ok: true } | { ok: false; code: 'not_owner_words' | 'tainted'; message: string };
  /** The id of the wake the bot is running now, or null. */
  wakeId: (botId: string) => string | null;
  /** Whether the bot's live conversation is tainted (none: yes). */
  conversationTainted: (botId: string) => boolean;
  /** Whether it holds both outside text and what the bot read in a connected
   *  folder (wakeTaint.ts conversationHoldsBoth). */
  holdsBoth: (botId: string) => boolean;
  /** Whether the workspace lets automation answer approvals. */
  approvalPress: (workspaceId: string) => boolean;
  /** The workspace that holds the pane now (null: none, or unknown). */
  paneWorkspace: (ptyId: string) => Promise<string | null>;
  /** Whether the pane's agent runs with its permission prompts bypassed,
   *  as far as wmux can tell from its launch; 'unknown' when the daemon
   *  could not be asked or does not list the pane (refused). */
  bypass: (ptyId: string) => Promise<boolean | 'unknown'>;
  /** The connections its agent was given and the bot does not have
   *  (connectors/appPanes.ts). */
  apps: (ptyId: string, botId: string) => string[];
  /** The keys its agent holds that ask the owner before each use; null: that
   *  could not be read (refused). */
  askingKeys: (ptyId: string) => Promise<string[] | null>;
  /** Whether the bot may use these keys itself: only then are they named to it. */
  mayUseKeys: (botId: string, names: readonly string[]) => boolean;
  /** The gated submit (main/index.ts wires input.rpc's). */
  submit: (ptyId: string, text: string, opts: { guardKey: string; expectIncarnation: string }) => Promise<GatedSubmitResult>;
  now?: () => number;
}

function refuse(code: HandRefusalCode, message: string): Extract<HandResult, { ok: false }> {
  return { ok: false, code, message };
}

const HOLDS_BOTH = 'this conversation has read outside text (a pane\'s output counts) and one of the owner\'s connected folders, so it sends nothing to a pane; tell the owner what you would send';

let guardSeq = 0;
/** Panes with a send in flight: one at a time per pane. */
const inFlight = new Set<string>();

export async function deliverHandSend(ports: HandSendPorts, botId: string, raw: unknown): Promise<HandResult> {
  const p = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as { pane?: unknown; text?: unknown };
  if (typeof p.pane !== 'string' || !p.pane.trim()) return refuse('invalid_argument', 'pane is the #tag or id of a pane your owner handed you');
  const found = ports.grants.resolve(botId, p.pane.trim());
  if (!found) return refuse('not_handed', 'that pane is not handed to you (or its grant ended)');
  const { grant, pane } = found;
  const text = typeof p.text === 'string' ? handTextClean(p.text).trim() : '';
  const now = ports.now ?? Date.now;
  const log = (ok: boolean, reason?: string) =>
    ports.grants.note(grant.grantId, { at: now(), ptyId: pane.ptyId, text, ok, ...(reason ? { reason } : {}) });
  const refused = (code: HandRefusalCode, message: string) => {
    log(false, code);
    return refuse(code, message);
  };
  // Every attempt at a handed pane is in its grant's log, a malformed one too.
  if (!text) return refused('invalid_argument', 'text is empty');
  if (text.length > HAND_LIMITS.TEXT_MAX) return refused('invalid_argument', `text is at most ${HAND_LIMITS.TEXT_MAX} characters`);

  if (pane.level !== 'drive') return refused('watch_only', 'your owner handed you that pane to read, not to type in');
  if (!pane.incarnationId) return refused('not_an_agent', 'that pane runs no agent; you can only send messages to an agent');
  const why = ports.refusal(botId);
  if (why) return refused('not_authorized', why);
  const wake = ports.wake(botId);
  if (!wake.ok) return refused(wake.code, wake.message);
  // The send belongs to this turn: a later turn does not carry it on.
  const startWake = ports.wakeId(botId);
  const reads = ports.reads.mayDrive(botId, pane.ptyId, ports.conversationTainted(botId));
  if (!reads.ok) {
    noteMarkRefusal(botId, reads.code === 'tainted' ? 'tainted' : 'reads');
    return refused(reads.code, reads.code === 'read_other_pane'
      ? 'this conversation has read another pane, so it sends only to that one; ask your owner to start a new conversation'
      : 'this conversation has taken in outside text, so it sends nothing to a pane');
  }
  if (ports.holdsBoth(botId)) return refused('tainted', HOLDS_BOTH);
  // A pane moved out of the workspace it was handed in leaves its grant; a
  // lookup that gave no answer refuses this send only.
  const holder = await ports.paneWorkspace(pane.ptyId).catch(() => null);
  if (holder === null) return refused('gate', 'that pane\'s workspace could not be read right now; try again');
  if (holder !== grant.workspaceId) {
    log(false, 'not_handed');
    ports.grants.endPane(pane.ptyId, 'pane_closed', grant.grantId);
    return refuse('not_handed', 'that pane is no longer in the workspace it was handed in');
  }
  if (ports.approvalPress(grant.workspaceId)) {
    return refused('drive_refused', 'that pane\'s workspace lets automation answer approvals, so no bot types into it');
  }
  const apps = ports.apps(pane.ptyId, botId).join(', ');
  if (apps) return refused('drive_refused', `the agent in that pane can use ${apps}, which you do not have; ask the owner to give you ${apps}, or to do it themselves`);
  const keys = await ports.askingKeys(pane.ptyId).catch(() => null);
  if (!keys) return refused('gate', 'wmux could not check which keys that pane\'s agent holds, so it can be read only for now; tell the owner');
  if (keys.length > 0) {
    return refused('drive_refused', ports.mayUseKeys(botId, keys)
      ? `the agent in that pane holds ${keys.join(', ')}, and the owner is asked before each use of it, which a message there cannot do; ask them to do it themselves, or start a worker with the key`
      : 'the agent in that pane holds a key that asks the owner first, which a message there cannot do; ask them to do it themselves');
  }
  const bypass = await ports.bypass(pane.ptyId).catch(() => 'unknown' as const);
  if (bypass === 'unknown') return refused('gate', 'that pane\'s agent could not be checked right now; try again');
  if (bypass) {
    return refused('drive_refused', 'the agent in that pane runs with its permission prompts bypassed, so no bot types into it');
  }
  // No await between this check and inFlight.add below.
  if (inFlight.has(pane.ptyId)) return refused('busy', 'a message to that pane is still being delivered; wait for it');

  // Asked again right before the paste and right before the Enter.
  const stillOk = async (): Promise<string | null> => {
    const live = ports.grants.lookup(botId, pane.ptyId);
    if (!live || live.grant.grantId !== grant.grantId || live.pane.level !== 'drive' || live.pane.incarnationId !== pane.incarnationId) {
      return 'the pane is no longer handed to you';
    }
    const r = ports.refusal(botId);
    if (r) return r;
    if (ports.wakeId(botId) !== startWake) return 'the turn that sent it has ended';
    const w = ports.wake(botId);
    if (!w.ok) return w.message;
    if (ports.approvalPress(grant.workspaceId)) return 'that pane\'s workspace now lets automation answer approvals';
    if (ports.apps(pane.ptyId, botId).length > 0) return 'that pane\'s agent can use an app you do not have';
    const asked = await ports.askingKeys(pane.ptyId).catch(() => null);
    if (asked?.length !== 0) return 'that pane\'s agent may hold a key the owner is asked about before each use';
    // A switch to bypassed prompts during the wait stops it too.
    const b = await ports.bypass(pane.ptyId).catch(() => 'unknown' as const);
    if (b !== false) return 'that pane\'s agent may now run with its permission prompts bypassed';
    const again = ports.reads.mayDrive(botId, pane.ptyId, ports.conversationTainted(botId));
    if (ports.holdsBoth(botId)) return HOLDS_BOTH;
    return again.ok ? null : 'this conversation may no longer send to that pane';
  };

  inFlight.add(pane.ptyId);
  const key = `hand-send:${process.pid}:${++guardSeq}`;
  const off = registerDeliveryCheck(key, { beforePaste: stillOk, beforeEnter: stillOk });
  try {
    let res: GatedSubmitResult;
    try {
      res = await ports.submit(pane.ptyId, handSendText(ports.botName(botId), text), { guardKey: key, expectIncarnation: pane.incarnationId });
    } catch (err) {
      return refused('gate', `the message was not delivered (${String(err).slice(0, 200)})`);
    }
    if (res.ok) {
      log(true);
      return { ok: true };
    }
    if (res.reason === 'agent_changed') {
      log(false, 'agent_changed');
      ports.grants.endPane(pane.ptyId, 'agent_changed', grant.grantId);
      return refuse('agent_changed', 'the agent in that pane changed, so it is no longer handed to you');
    }
    // Pasted but not sent: the text sits in the pane's input (the owner's
    // view shows it, 17b); the log says so.
    const left = res.pasted === true && res.cleared !== true;
    if (res.reason === 'user_typing') {
      log(false, left ? 'user_typing:pasted' : 'user_typing');
      return refuse('user_typing', 'your owner is typing in that pane; wait and try again later');
    }
    log(false, left ? `${res.reason}:pasted` : res.reason);
    return refuse('gate', res.detail || 'the message was not delivered');
  } finally {
    off();
    inFlight.delete(pane.ptyId);
  }
}

/** Test-only. */
export function __resetHandSendForTesting(): void {
  inFlight.clear();
}
