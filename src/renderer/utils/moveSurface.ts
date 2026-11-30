// Issue #3547 — the one entry point the UI uses to move a tab (surface) to
// another pane or out into a new one: the tab menu, the command palette and the
// keyboard shortcuts all call requestMoveSurface.
//
// The store action (paneSlice.moveSurface) is synchronous and pure over the
// store, but one of its rules needs each pane's browser protection, which the
// renderer can only read through async IPC. This wrapper fetches those policies
// first, then runs the move, and explains a refusal with a toast.

import { useStore } from '../stores';
import { getLeafPanes } from '../../shared/paneUtils';
import type { PanePolicy } from '../../shared/browserPolicy';
import { DENY_ALL_HOST_POLICY } from '../../shared/browserHostPolicy';
import type { TranslationKey } from '../i18n/locales/en';
import { t as translate } from '../i18n';
import type { MoveContext, MoveRefusal, MoveResult, MoveTarget } from '../stores/slices/moveSurfaceRefusal';

const REFUSAL_KEYS: Record<MoveRefusal, TranslationKey> = {
  'read-only': 'pane.moveRefused.readOnly',
  'surface-type': 'pane.moveRefused.surfaceType',
  agent: 'pane.moveRefused.agent',
  chat: 'pane.moveRefused.chat',
  'remote-shared': 'pane.moveRefused.remoteShared',
  'policy-locked': 'pane.moveRefused.policyLocked',
  stashed: 'pane.moveRefused.stashed',
  'strip-mismatch': 'pane.moveRefused.stripMismatch',
  'cross-workspace': 'pane.moveRefused.crossWorkspace',
  'pane-cap': 'pane.moveRefused.paneCap',
  'no-op': 'pane.moveRefused.noOp',
  'not-ready': 'pane.moveRefused.notReady',
  'not-found': 'pane.moveRefused.notFound',
};

/** Why a move was refused, in the user's language (menu tooltips and toasts). */
export function moveRefusalMessage(
  reason: MoveRefusal,
  t: (key: TranslationKey) => string = translate,
): string {
  return t(REFUSAL_KEYS[reason]);
}

/**
 * A stand-in for a pane whose policy could not be read. It is protected and
 * matches no other policy (its profile id is unique to the pane), so the
 * refusal rules treat the pane as locked: a protected-looking source refuses
 * every move out, and a protected source refuses to land in it. A destination
 * that cannot be read does not block an unprotected source, whose move never
 * depended on the destination's policy.
 */
const UNKNOWN_POLICY_PREFIX = '\u0000unknown-policy:';

function unknownPolicy(workspaceId: string, paneId: string): PanePolicy {
  return {
    workspaceId,
    paneId,
    profileId: `${UNKNOWN_POLICY_PREFIX}${paneId}`,
    protected: true,
    hosts: DENY_ALL_HOST_POLICY,
  };
}

async function readPolicy(workspaceId: string, paneId: string): Promise<PanePolicy | null> {
  const api = window.electronAPI?.browser?.policy;
  // No policy bridge at all (an older main, a test host): no pane can be
  // protected, so there is nothing to keep the tab in.
  if (!api?.get) return null;
  try {
    const res = await api.get(workspaceId, paneId);
    if (!res?.ok) return unknownPolicy(workspaceId, paneId);
    // Main denies a once-protected pane whose policy it cannot read (a
    // corrupt policy file) with no policy at all, and a 'protected' decision
    // must come with a protected entry: either way the pane counts as locked.
    if (res.decision === 'denied') return unknownPolicy(workspaceId, paneId);
    if (res.decision === 'protected' && res.policy?.protected !== true) return unknownPolicy(workspaceId, paneId);
    return res.policy ?? null;
  } catch {
    // Fail safe: a protected pane's tab must not leave it just because the
    // read failed. Treating the policy as unknown refuses the move as
    // policy-locked instead of moving a possibly protected tab.
    return unknownPolicy(workspaceId, paneId);
  }
}

function sourcePaneId(workspaceId: string, surfaceId: string): string | null {
  const ws = useStore.getState().workspaces.find((w) => w.id === workspaceId);
  if (!ws) return null;
  const leaf = getLeafPanes(ws.rootPane).find((l) => l.surfaces.some((s) => s.id === surfaceId));
  return leaf?.id ?? null;
}

/**
 * Read the browser policies a move needs (the source pane's and, for a pane
 * target, the destination's), with no side effects. Fail-safe: a policy that
 * cannot be read counts as locked (see unknownPolicy). The tab menu and the
 * surface.move RPC both go through this.
 */
export async function resolveMoveContext(
  workspaceId: string,
  surfaceId: string,
  target: MoveTarget,
): Promise<MoveContext> {
  const paneIds = new Set<string>();
  const src = sourcePaneId(workspaceId, surfaceId);
  if (src) paneIds.add(src);
  // A new pane (a split target) has no policy of its own yet.
  if (target.kind === 'pane') paneIds.add(target.paneId);

  const policies: NonNullable<MoveContext['policies']> = {};
  await Promise.all([...paneIds].map(async (id) => {
    policies[id] = await readPolicy(workspaceId, id);
  }));
  return { policies };
}

/**
 * Explain a refusal. A policy-locked refusal that rests on a policy that could
 * not be read must not claim protection is on: it says it could not be checked.
 */
export function moveRefusalText(
  reason: MoveRefusal,
  ctx: MoveContext,
  t: (key: TranslationKey) => string = translate,
): string {
  const unknown = reason === 'policy-locked'
    && Object.values(ctx.policies ?? {}).some((p) => p?.profileId.startsWith(UNKNOWN_POLICY_PREFIX));
  return unknown ? t('pane.moveRefused.policyUnknown') : moveRefusalMessage(reason, t);
}

/**
 * Move a tab, with the browser policies of the panes involved, and toast the
 * reason when the store refuses (a no-op is silent: nothing to explain).
 */
export async function requestMoveSurface(
  workspaceId: string,
  surfaceId: string,
  target: MoveTarget,
): Promise<MoveResult> {
  const ctx = await resolveMoveContext(workspaceId, surfaceId, target);
  // The store re-checks everything against the state as it is NOW, so a
  // layout that changed while the policies were read is handled there.
  const result = useStore.getState().moveSurface(workspaceId, surfaceId, target, ctx);
  if (!result.ok && result.reason !== 'no-op') {
    useStore.getState().pushToast({ level: 'warn', message: moveRefusalText(result.reason, ctx) });
  }
  return result;
}

/**
 * The palette's and the keyboard's "Move tab to new pane right/down": the
 * active pane's active tab, split off on that edge. The menu disables the item
 * for a pane holding only this tab; these paths have no such cue, so that
 * no-op is explained with a toast.
 */
export function moveActiveSurfaceToNewPane(edge: 'right' | 'bottom'): void {
  const state = useStore.getState();
  const ws = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
  if (!ws) return;
  const leaf = getLeafPanes(ws.rootPane).find((l) => l.id === ws.activePaneId);
  const surfaceId = leaf?.activeSurfaceId;
  if (!leaf || !surfaceId) return;
  void requestMoveSurface(ws.id, surfaceId, { kind: 'split', paneId: leaf.id, edge }).then((result) => {
    if (!result.ok && result.reason === 'no-op') {
      useStore.getState().pushToast({ level: 'info', message: translate('pane.moveTabOnlyTab') });
    }
  });
}
