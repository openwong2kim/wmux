// WorkspaceMirror — a main-process cache of the renderer's workspace tree +
// per-pane agent status, populated by renderer push (IPC.WORKSPACE_MIRROR_PUSH).
//
// WHY: today `workspace.list` is a main→renderer round-trip (workspace.rpc.ts →
// useRpcBridge.ts). Hook signals fire far more often than the workspace tree
// changes, and a large-buffer flush storm can starve that round-trip until the
// bridge's 2s cap trips (see hooks.rpc.ts WORKSPACE_LIST_CACHE_TTL_MS). The
// mirror lets main serve the last renderer-pushed snapshot locally instead —
// no renderer dependency on the hot path.
//
// CONTRACT: routing/snapshot-only. The mirror is NEVER read by the renderer/UI
// and is never authoritative for focus. Full-snapshot replacement (last write
// wins) — the renderer always pushes the complete tree, so there is nothing to
// reconcile. `now` is injectable so the staleness math is unit-testable.

import type {
  WorkspaceListEntry,
  FleetSnapshot,
  ViewedPointer,
  WorkspaceMirrorPushPayload,
} from '../../shared/workspaceMirror';

// Re-export the shared shapes so downstream main consumers (hook resolvers,
// routing) can import them straight from the mirror.
export type {
  WorkspaceListEntry,
  FleetSnapshot,
  FleetSnapshotPane,
  WorkspaceMirrorPushPayload,
} from '../../shared/workspaceMirror';

export class WorkspaceMirror {
  private entries: WorkspaceListEntry[] | null = null;
  private fleets = new Map<string, FleetSnapshot>();
  // null ⇒ the last push carried no roleBindings field (old renderer) — callers
  // must treat the bindings as UNKNOWN and round-trip, never as "unbound".
  private roleBindings: Record<string, unknown> | null = null;
  // null ⇒ the last push carried no panePtys field (old renderer): unknown,
  // round-trip — never "this PTY belongs to no pane".
  private panePtys: Record<string, string> | null = null;
  // null ⇒ no paneIds field (old renderer): the pane set is unknown.
  private paneIds: string[] | null = null;
  // null ⇒ no paneTags field (old renderer).
  private paneTags: Record<string, string> | null = null;
  private viewed: ViewedPointer | null = null;
  private panelWorkspaceId: string | null = null;
  private setAt = 0;
  private populated = false;
  private sessionRestored = false;
  private sessionLoadSettled = false;
  private readonly snapshotListeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Replace the entire mirrored snapshot. Last write wins — a later push with an
   * empty tree legitimately clears the mirror (every workspace was closed).
   */
  setSnapshot(payload: WorkspaceMirrorPushPayload): void {
    this.entries = payload.entries;
    this.fleets = new Map(payload.fleets.map((f) => [f.workspaceId, f]));
    this.roleBindings = payload.roleBindings ?? null;
    this.panePtys = payload.panePtys ?? null;
    this.paneIds = payload.paneIds ? [...payload.paneIds] : null;
    this.paneTags = payload.paneTags ?? null;
    this.sessionRestored = payload.sessionRestored === true;
    this.sessionLoadSettled = payload.sessionLoadSettled === true;
    this.viewed = payload.viewed ? { ...payload.viewed } : null;
    this.panelWorkspaceId = payload.panelWorkspaceId ?? null;
    // Stamp with our own clock, not the renderer's `payload.ts`: `peek().ageMs`
    // must be measured against the same clock the caller reads `now()` on, so a
    // clock skew between renderer and main can never make a snapshot look
    // negatively aged or arbitrarily stale.
    this.setAt = this.now();
    this.populated = true;
    for (const listener of this.snapshotListeners) {
      try {
        listener();
      } catch (err) {
        console.warn(`[WorkspaceMirror] snapshot listener threw: ${String(err)}`);
      }
    }
  }

  // Read accessors return a SHALLOW COPY of the stored array so a mutating caller
  // (splice/sort/push) can't corrupt the singleton's list for every other reader.
  // Copying the array level is sufficient: the entry/pane objects themselves are
  // renderer-validated value objects and are treated as read-only downstream — a
  // per-read deep-freeze would tax this hot routing path (a hook fires far more
  // often than the tree changes) for no additional list-corruption protection.

  /** Run `listener` after every snapshot push. Returns the unsubscribe. */
  onSnapshot(listener: () => void): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  /** The mirrored workspace entries, or null if nothing has ever been pushed. */
  getEntries(): WorkspaceListEntry[] | null {
    return this.entries === null ? null : [...this.entries];
  }

  /**
   * The entries plus their age in ms (measured against the injected clock),
   * WITHOUT mutating anything. null until the first push — mirrors the hook
   * cache's `peek()` so a routing caller can apply its own staleness bound.
   */
  peek(): { entries: WorkspaceListEntry[]; ageMs: number } | null {
    if (this.entries === null) return null;
    return { entries: [...this.entries], ageMs: this.now() - this.setAt };
  }

  /**
   * ONE pty's mirrored role binding plus the snapshot's age, WITHOUT mutating
   * anything. null when nothing was ever pushed OR the last push predates the
   * roleBindings field (old renderer) — both mean "unknown, round-trip".
   * A non-null result with `binding: undefined` means the map is PRESENT and
   * this pty is authoritatively unbound. Single-key on purpose: the caller
   * (input.send hot path) reads one entry per call, so copying the whole map
   * per lookup would tax exactly the path this mirror exists to speed up.
   * The value is raw (untrusted); callers re-normalize at the read boundary.
   */
  peekRoleBinding(ptyId: string): { binding: unknown; ageMs: number } | null {
    if (this.roleBindings === null) return null;
    return { binding: this.roleBindings[ptyId], ageMs: this.now() - this.setAt };
  }

  /**
   * The pane that owns ONE pty, plus the snapshot's age. null when nothing was
   * pushed or the renderer predates the field (unknown — round-trip). A
   * non-null result with `paneId: undefined` means the pty is in no pane OF
   * THAT SNAPSHOT, which a pty spawned after the push also is — callers
   * round-trip on a miss rather than treating it as authoritative.
   */
  peekPaneForPty(ptyId: string): { paneId: string | undefined; ageMs: number } | null {
    if (this.panePtys === null) return null;
    const paneId = Object.prototype.hasOwnProperty.call(this.panePtys, ptyId) ? this.panePtys[ptyId] : undefined;
    return { paneId, ageMs: this.now() - this.setAt };
  }

  /** The pane's auto tag (`#w1-2`), or null when unknown (old renderer, unknown pane). */
  getPaneTag(paneId: string): string | null {
    if (this.paneTags === null) return null;
    return Object.prototype.hasOwnProperty.call(this.paneTags, paneId) ? this.paneTags[paneId] : null;
  }

  /** Every pane id the last push named (stashed and PTY-less panes
   *  included), or null when the renderer did not send the list. */
  getKnownPaneIds(): Set<string> | null {
    return this.paneIds === null ? null : new Set(this.paneIds);
  }

  /**
   * paneId → the workspace it lives in, for every pane that holds a PTY
   * (panePtys joined with each entry's owned ptyIds). A pane with no PTY is
   * simply absent — its workspace is unknown, not "none". null when the
   * renderer sent no panePtys.
   */
  getPaneWorkspaces(): Map<string, string> | null {
    if (this.panePtys === null || this.entries === null) return null;
    const out = new Map<string, string>();
    for (const entry of this.entries) {
      for (const ptyId of entry.ptyIds ?? []) {
        const paneId = Object.prototype.hasOwnProperty.call(this.panePtys, ptyId) ? this.panePtys[ptyId] : undefined;
        if (paneId) out.set(paneId, entry.id);
      }
    }
    return out;
  }

  /**
   * Whether the last push came from a renderer that restored a saved session,
   * so its workspace ids are the ones on disk. False before any push, after a
   * failed or empty session load, and for an old renderer without the field.
   */
  isSessionRestored(): boolean {
    return this.sessionRestored;
  }

  /**
   * Whether the last push came after the renderer's startup session load
   * finished, whatever it found: the tree is the real one, also on a profile
   * with nothing saved. False before any push and for an old renderer.
   */
  isSessionLoadSettled(): boolean {
    return this.sessionLoadSettled;
  }

  /** The workspace + pane the human is viewing, or null when unknown (nothing
   *  pushed yet, or an old renderer that omits the field). */
  getViewed(): ViewedPointer | null {
    return this.viewed === null ? null : { ...this.viewed };
  }

  /** The workspace the Bots worker panel shows, or null (none, or unknown). */
  getPanelWorkspaceId(): string | null {
    return this.panelWorkspaceId;
  }

  /** The per-workspace agent-status snapshot, or null when unknown. */
  getFleetSnapshot(workspaceId: string): FleetSnapshot | null {
    const fleet = this.fleets.get(workspaceId);
    if (!fleet) return null;
    // Copy the object + its panes array so a caller reordering/mutating the list
    // can't corrupt the stored snapshot.
    return { ...fleet, panes: [...fleet.panes] };
  }

  /**
   * Whether the mirror has received at least one push. Distinct from
   * `getEntries() !== null` in intent (a caller asking "is the renderer wired up
   * yet?") — though today they coincide, a future clear-to-null would keep this
   * true so callers can tell "never populated" (cold boot) from "populated then
   * emptied" (all workspaces closed).
   */
  hasEverBeenPopulated(): boolean {
    return this.populated;
  }
}

// Module-level singleton. Main has exactly one renderer/workspace tree, so a
// single shared mirror is the right scope — same pattern as the other
// main-process singletons (EventBus, etc.).
let singleton: WorkspaceMirror | null = null;

export function getWorkspaceMirror(): WorkspaceMirror {
  if (!singleton) singleton = new WorkspaceMirror();
  return singleton;
}

/** Test-only: drop the singleton so a fresh mirror is built on next access. */
export function __resetWorkspaceMirrorForTest(): void {
  singleton = null;
}
