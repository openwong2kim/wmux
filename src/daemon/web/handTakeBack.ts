// Take a handed pane back from the phone (contract: shared/phoneHand.ts):
//
//   POST /api/sessions/:id/hand/take-back   {}
//
// The caller is gated by the server before this runs, as for any other
// phone write (a view-only pairing is refused there). This ends the
// hand-off of the one pane named in the path: the body carries nothing, so
// no grant, time or level can be asked for. Main ends it, the Take back the
// desktop's chip runs. No desktop, or one that did not announce the
// command, is 503.

import { DesktopPhoneError } from '../phone/DesktopPhoneBridge';
import { isSidebarId } from '../../shared/phoneFleetSidebar';
import { PHONE_HAND_TAKE_BACK_COMMAND, isPhoneHandTakeBackBody, parsePhoneHandTakeBackReply } from '../../shared/phoneHand';

export const HAND_TAKE_BACK_ROUTE = /^\/api\/sessions\/([^/]+)\/hand\/take-back$/;

export interface HandTakeBackDesktop {
  supports(command: string): boolean;
  request(command: string, payload: Record<string, unknown>): Promise<unknown>;
}

/** Whether the attached desktop takes the command. */
export function handTakeBackSupported(desktop: HandTakeBackDesktop | null): boolean {
  return !!desktop && desktop.supports(PHONE_HAND_TAKE_BACK_COMMAND);
}

/** The route's answer for an admitted caller and the parsed body. Never throws. */
export async function handTakeBackResponse(rawId: string, body: unknown, desktop: HandTakeBackDesktop | null): Promise<{ status: number; body: Record<string, unknown> }> {
  let ptyId: string;
  try {
    ptyId = decodeURIComponent(rawId);
  } catch {
    return { status: 404, body: { error: 'session-not-found' } };
  }
  if (!isSidebarId(ptyId)) return { status: 404, body: { error: 'session-not-found' } };
  if (!isPhoneHandTakeBackBody(body)) return { status: 400, body: { error: 'invalid-take-back-request', detail: 'the body is {} and nothing else' } };
  if (!desktop) return { status: 503, body: { error: 'desktop-unavailable' } };
  if (!handTakeBackSupported(desktop)) return { status: 503, body: { error: 'take-back-unavailable' } };
  let raw: unknown;
  try {
    raw = await desktop.request(PHONE_HAND_TAKE_BACK_COMMAND, { ptyId });
  } catch (error) {
    return error instanceof DesktopPhoneError && error.tag === 'desktop-timeout'
      ? { status: 504, body: { error: 'desktop-timeout' } }
      : { status: 503, body: { error: 'desktop-unavailable' } };
  }
  const reply = parsePhoneHandTakeBackReply(raw);
  if (!reply) return { status: 502, body: { error: 'desktop-bad-reply' } };
  if ('invalid' in reply) return { status: 400, body: { error: 'invalid-take-back-request' } };
  return { status: 200, body: { ended: reply.ended } };
}
