// Panes handed to a bot, on the phone (contract: shared/phoneHand.ts).
//
// The sidebar's pane rows get a `hand` — the bot's name, the level and the
// end time, nothing else of the hand-off — and the phone's Take back ends
// the hand-off of one pane, the Take back the desktop's chip runs. Nothing
// here grants, extends or changes a level.

import type { HandGrant } from '../../shared/botHand';
import { PHONE_SIDEBAR_LIMITS, clampSidebarString, isSidebarId, type PhoneSidebarSnapshot } from '../../shared/phoneFleetSidebar';
import { PHONE_HAND_TAKE_BACK_COMMAND, type PhoneHandTakeBackReply } from '../../shared/phoneHand';
import { getHandGrants } from '../factory/handGrants';
import { getBotStore } from '../factory/botStore';

export interface PhoneHandPorts {
  grants: () => HandGrant[];
  botName: (botId: string) => string | null;
  takeBackPane: (ptyId: string) => number;
}

function defaultPorts(): PhoneHandPorts {
  return {
    grants: () => getHandGrants().list(),
    botName: (botId) => getBotStore()?.get(botId)?.name ?? null,
    takeBackPane: (ptyId) => {
      const r = getHandGrants().takeBack({ ptyId });
      return r.ok ? r.ended : 0;
    },
  };
}

/** The sidebar with each handed pane's `hand`, from main's grants only: a
 *  `hand` the renderer's snapshot carried is dropped first. A pane whose
 *  bot cannot be named is shown as "a bot"; a failure to read the grants
 *  shows no hand at all. */
export function withPhoneHands(sidebar: PhoneSidebarSnapshot, ports: PhoneHandPorts = defaultPorts()): PhoneSidebarSnapshot {
  const bare: PhoneSidebarSnapshot = { ...sidebar, panes: sidebar.panes.map(({ hand: _hand, ...pane }) => pane) };
  let grants: HandGrant[];
  try {
    grants = ports.grants();
  } catch (err) {
    console.warn(`[phone] hand-offs left out: ${String(err)}`);
    return bare;
  }
  if (grants.length === 0) return bare;
  const byPty = new Map<string, { botName: string; level: 'watch' | 'drive'; until: number }>();
  for (const g of grants) {
    let name: string | null = null;
    try {
      name = ports.botName(g.botId);
    } catch {
      name = null;
    }
    // The sidebar's own text rules (bidi controls out), so the daemon's
    // strict parse keeps the name.
    const botName = clampSidebarString(name, PHONE_SIDEBAR_LIMITS.handBotName) ?? 'a bot';
    for (const p of g.panes) byPty.set(p.ptyId, { botName, level: p.level, until: g.until });
  }
  return {
    ...bare,
    panes: bare.panes.map((pane) => {
      const hand = byPty.get(pane.ptyId);
      return hand ? { ...pane, hand } : pane;
    }),
  };
}

/** The phone's Take back for one pane; null for any other command. */
export function handlePhoneHandCommand(command: string, payload: Record<string, unknown>, ports: PhoneHandPorts = defaultPorts()): PhoneHandTakeBackReply | null {
  if (command !== PHONE_HAND_TAKE_BACK_COMMAND) return null;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { invalid: true };
  // The pane, and nothing else: no grant id, no bot, no time or level.
  const keys = Object.keys(payload).filter((k) => k !== 'deviceId');
  if (keys.length !== 1 || keys[0] !== 'ptyId' || !isSidebarId(payload.ptyId)) return { invalid: true };
  return { ended: ports.takeBackPane(payload.ptyId) };
}
