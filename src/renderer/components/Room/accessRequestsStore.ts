// ─── Access requests, as the renderer holds them ───────────────────────────
//
// One shared list of the asks bots dropped because of who asked
// (main/factory/accessRequests.ts), for every `access_request` card and the
// bot settings page: read through `electronAPI.factory.access` (access.list
// as the operator) and read again after an answer and whenever an access
// card changes (useAccessRequests' `mark`). The decisions are main's; this
// module only asks for them.
import { useEffect, useSyncExternalStore } from 'react';
import type { AccessRequestView } from '../../../shared/botAskers';

export interface AccessApi {
  list(): Promise<{ ok: true; requests: AccessRequestView[]; overflow: Record<string, number> } | { ok: false; message: string }>;
  decide(id: string, decision: 'allow' | 'deny' | 'dismiss'): Promise<{ ok: boolean; code?: string; message?: string }>;
}

let apiOverride: AccessApi | null | undefined;

export function accessApi(): AccessApi | null {
  if (apiOverride !== undefined) return apiOverride;
  const bridge = (globalThis as { electronAPI?: { factory?: { access?: Partial<AccessApi> } } }).electronAPI?.factory?.access;
  return bridge?.list && bridge.decide ? (bridge as AccessApi) : null;
}

/** Tests: the bridge (null: none). */
export function setAccessApiForTests(api: AccessApi | null | undefined): void {
  apiOverride = api;
  snapshot = EMPTY;
}

interface Snapshot { list: readonly AccessRequestView[]; overflow: Readonly<Record<string, number>>; loaded: boolean }

const EMPTY: Snapshot = { list: [], overflow: {}, loaded: false };
let snapshot: Snapshot = EMPTY;
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let again = false;

/** Read the requests from main (one read at a time, one more if asked meanwhile). */
export function refreshAccessRequests(): Promise<void> {
  if (inFlight) {
    again = true;
    return inFlight;
  }
  const api = accessApi();
  if (!api) return Promise.resolve();
  inFlight = (async () => {
    try {
      const r = await api.list();
      if (r.ok) {
        snapshot = { list: r.requests, overflow: r.overflow, loaded: true };
        for (const l of [...listeners]) l();
      }
    } catch {
      /* the cards keep what they last read */
    } finally {
      inFlight = null;
      if (again) {
        again = false;
        void refreshAccessRequests();
      }
    }
  })();
  return inFlight;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The requests main holds; read again whenever `mark` changes (a card's
 *  state or seq), so a card shows what main decided. */
export function useAccessRequests(mark?: string): Snapshot {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  useEffect(() => { void refreshAccessRequests(); }, [mark]);
  return snap;
}

/** The requests a card shows: those that name it, oldest first. Pure. */
export function cardRequests(list: readonly AccessRequestView[], cardId: string): AccessRequestView[] {
  return list.filter((r) => r.cardId === cardId).sort((a, b) => a.firstAt - b.firstAt);
}
