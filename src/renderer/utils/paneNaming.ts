import type { AgentSlug } from '../../shared/events';
import type { PaneLabelRejection } from '../../shared/paneLabelRules';
import type { TranslationKey } from '../i18n/locales/en';
import { getWorkspaceLeafPanes, type WorkspacePaneOwner } from '../../shared/paneUtils';

// === P2 pane self-naming (pure helpers) ===
//
// A pane's *auto name* is a stable, unique coordinate `w<wsOrdinal>-<paneOrdinal>`
// plus an optional `(<agent>)` suffix. The coordinate pair never repeats among a
// session's live panes (ordinals are monotonic per workspace and never recycled),
// so it disambiguates two same-agent panes in the same workspace — the exact case
// the composer @-mention picker could not resolve before P2.
//
// A pane's *display name* is the user's explicit rename (`label`, persisted in
// MetadataStore) when present, else the auto name. A label is also an address:
// `#backend` (like `#w1-2`) resolves to the pane through `pane.resolveName`, so
// MetadataStore enforces the label policy (src/shared/paneLabelRules.ts) — one
// token, no `#`/`@`, no leading digit, not shaped like an auto name, unique
// among live panes. Labels persisted before that policy may still break it and
// even collide; resolution reports such a collision as ambiguous rather than
// guessing, and the auto coordinate (`paneTag`) always stays unique.
//
// Both functions are pure + store-free so they are trivially unit-testable and
// safe to call from selectors/render. Callers resolve the ordinals (layout
// state) and slug (surfaceAgent mirror) and pass them in.

/**
 * `w<ws>-<pane>`, optionally with the `(agent)` suffix — the auto coordinate
 * every pane already has. A deliberate terminal name that starts with it would
 * read as (or shadow) a real pane's tag, so the rename refuses it.
 */
export function isAutoNameShape(name: string): boolean {
  return /^w\d+-\d+/i.test(name);
}

/**
 * Build a pane's auto display name from its workspace + pane coordinates.
 *
 * Examples: `(1, 2, 'claude')` → `"w1-2(claude)"`; `(3, 1)` → `"w3-1"`.
 */
export function computePaneAutoName(
  wsOrdinal: number,
  paneOrdinal: number,
  agentSlug?: AgentSlug | null,
): string {
  const base = `w${wsOrdinal}-${paneOrdinal}`;
  return agentSlug ? `${base}(${agentSlug})` : base;
}

/**
 * The name shown to the user for a pane: the user's rename (`label`) when set,
 * otherwise the dynamic auto name. A blank/whitespace-only label falls through
 * to the auto name so an accidental empty rename never renders an invisible tab.
 */
export function paneDisplayName(label: string | undefined, autoName: string): string {
  const trimmed = label?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : autoName;
}

/**
 * A pane's name exactly as its header shows it: the user's label (the
 * `paneLabel` mirror, else the leaf's own) or the auto coordinate with the
 * agent suffix. Everything that names a pane to another PC (exposure, link
 * cards, the remote alias) uses this one, so the names never drift apart.
 */
export function leafDisplayName(
  paneLabel: Record<string, string> | undefined,
  ws: { wsOrdinal?: number },
  leaf: { id: string; ordinal?: number; metadata?: { label?: string } },
  agentSlug?: AgentSlug | null,
): string {
  return paneDisplayName(paneLabel?.[leaf.id] ?? leaf.metadata?.label, computePaneAutoName(ws.wsOrdinal ?? 0, leaf.ordinal ?? 0, agentSlug));
}

/** The agent slug of a leaf's active surface (the header's name suffix). */
export function activeAgentSlug(
  surfaceAgent: Record<string, { slug?: AgentSlug }> | undefined,
  leaf: { activeSurfaceId?: string; surfaces: Array<{ id: string; ptyId?: string }> },
): AgentSlug | undefined {
  const surface = leaf.surfaces.find((x) => x.id === leaf.activeSurfaceId) ?? leaf.surfaces[0];
  return surface?.ptyId ? surfaceAgent?.[surface.ptyId]?.slug : undefined;
}

/**
 * Where a PTY lives, as the user reads it: "<workspace> · <pane name>", or
 * null when no open pane holds it. For lists that would otherwise show a raw
 * pty id to tell sessions apart.
 */
export function ptyLocationName(
  workspaces: ReadonlyArray<WorkspacePaneOwner & { name: string; wsOrdinal?: number }>,
  paneLabel: Record<string, string> | undefined,
  ptyId: string,
): string | null {
  for (const ws of workspaces) {
    const leaf = getWorkspaceLeafPanes(ws).find((l) => l.surfaces.some((s) => s.ptyId === ptyId));
    if (leaf) return `${ws.name} · ${leafDisplayName(paneLabel, ws, leaf)}`;
  }
  return null;
}

/**
 * The tag and workspace name of the open pane that holds `ptyId` (e.g.
 * `#w1-2` in "Backend"), or null when no open pane holds it.
 */
export function ptyPaneTag(
  workspaces: ReadonlyArray<WorkspacePaneOwner & { name: string; wsOrdinal?: number }>,
  ptyId: string,
): { tag: string; workspace: string } | null {
  if (!ptyId) return null;
  for (const ws of workspaces) {
    const leaf = getWorkspaceLeafPanes(ws).find((l) => l.surfaces.some((s) => s.ptyId === ptyId));
    if (leaf) return { tag: paneTag(ws, leaf), workspace: ws.name };
  }
  return null;
}

/** The always-unique tag of a pane: its auto coordinate without the agent
 *  suffix, e.g. `#w1-2`. */
export function paneTag(ws: { wsOrdinal?: number }, leaf: { ordinal?: number }): string {
  return `#${computePaneAutoName(ws.wsOrdinal ?? 0, leaf.ordinal ?? 0)}`;
}

/** `paneName` (what the header shows) + `paneTag` (the unique address), the
 *  pair every agent-facing pane listing carries so an agent can echo either. */
export function paneNameFields(
  paneLabel: Record<string, string> | undefined,
  surfaceAgent: Record<string, { slug?: AgentSlug }> | undefined,
  ws: { wsOrdinal?: number },
  leaf: { id: string; ordinal?: number; metadata?: { label?: string }; activeSurfaceId?: string; surfaces: Array<{ id: string; ptyId?: string }> },
): { paneName: string; paneTag: string } {
  // The label reaches agent context as data. A label stored before the label
  // policy may hold control characters (a newline can forge an instruction
  // line), so flatten them the way sanitizePaneTitle does for pane titles.
  const name = leafDisplayName(paneLabel, ws, leaf, activeAgentSlug(surfaceAgent, leaf));
  return {
    // eslint-disable-next-line no-control-regex
    paneName: name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(),
    paneTag: paneTag(ws, leaf),
  };
}

const LABEL_REJECTION_KEYS: Record<PaneLabelRejection, TranslationKey> = {
  whitespace: 'pane.renameError.whitespace',
  'reserved-char': 'pane.renameError.reservedChar',
  'leading-digit': 'pane.renameError.leadingDigit',
  'auto-name': 'pane.renameError.autoName',
  duplicate: 'pane.renameError.duplicate',
};

/** The localized reason for a refused rename; an unknown code reads as a plain failure. */
export function paneLabelRejectionKey(code: string | undefined): TranslationKey {
  return code && Object.prototype.hasOwnProperty.call(LABEL_REJECTION_KEYS, code)
    ? LABEL_REJECTION_KEYS[code as PaneLabelRejection]
    : 'pane.renameError.failed';
}
