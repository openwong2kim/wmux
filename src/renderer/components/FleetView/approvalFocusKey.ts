// The key one pending approval goes by when another surface (the Inbox) asks
// Fleet's approvals tab to open on it. Renderer-only: never sent to main.

const HELP_PREFIX = 'approval:help:';
const PLAN_PREFIX = 'approval:plan:';

/** A browser help request, by its `requestId`. */
export function helpApprovalKey(requestId: string): string {
  return `${HELP_PREFIX}${requestId}`;
}

/** A Claude plan dialog, by its daemon approval id. */
export function planApprovalKey(planId: string): string {
  return `${PLAN_PREFIX}${planId}`;
}

export type ApprovalFocusTarget = { kind: 'help' | 'plan'; id: string };

/** The item a key names, or null for a key of neither shape. */
export function parseApprovalFocusKey(key: string): ApprovalFocusTarget | null {
  if (key.startsWith(HELP_PREFIX) && key.length > HELP_PREFIX.length) return { kind: 'help', id: key.slice(HELP_PREFIX.length) };
  if (key.startsWith(PLAN_PREFIX) && key.length > PLAN_PREFIX.length) return { kind: 'plan', id: key.slice(PLAN_PREFIX.length) };
  return null;
}
