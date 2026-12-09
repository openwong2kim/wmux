// ─── Take a handed pane back from the phone
//
//   POST /api/sessions/:id/hand/take-back   {} → 200 {ended: n}
//
// A pane the owner handed to a bot (shared/botHand.ts) shows on the phone as
// the sidebar pane's `hand` (shared/phoneFleetSidebar.ts). The phone can only
// end a hand-off: there is no route that grants one, extends it or changes
// its level. The end is Electron main's, the same Take back the desktop's
// chip runs (factory/handGrants.ts takeBack); the daemon gates the caller as
// for any other phone write and asks main over the desktop bridge.
// Taking back a pane that is no longer handed answers {ended: 0}.

// Under `workspaces.`: main hands that prefix to PhoneWorkspaces.ts.
export const PHONE_HAND_TAKE_BACK_COMMAND = 'workspaces.handTakeBack';

/** Main's reply to the command. */
export type PhoneHandTakeBackReply = { ended: number } | { invalid: true };

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The route's body: an empty object, nothing else. Pure. */
export function isPhoneHandTakeBackBody(body: unknown): boolean {
  return isRecord(body) && Object.keys(body).length === 0;
}

/** Main's reply, by allowlist; null for anything else. Pure. */
export function parsePhoneHandTakeBackReply(raw: unknown): PhoneHandTakeBackReply | null {
  if (!isRecord(raw)) return null;
  if (raw.invalid === true && Object.keys(raw).length === 1) return { invalid: true };
  if (typeof raw.ended === 'number' && Number.isSafeInteger(raw.ended) && raw.ended >= 0 && Object.keys(raw).length === 1) return { ended: raw.ended };
  return null;
}
