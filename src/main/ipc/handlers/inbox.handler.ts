// ─── The owner's inbox in the main window (shared/inbox.ts) ────────────────
//
// INBOX_LIST gathers what waits on the owner (factory/inboxSources.ts) with
// the owner's marks applied; INBOX_MARK writes those marks
// (factory/inboxMarks.ts). Main window only: these are the owner's, so no
// other frame, no pipe method, MCP tool, bot tool or phone route has them.

import type { BrowserWindow } from 'electron';
import type { InboxItem, InboxListResult, InboxMark, InboxMarkResult, InboxRow } from '../../../shared/inbox';
import { inboxKeyKind, inboxMarkState, parseInboxPatches } from '../../../shared/inbox';
import { getBotStore } from '../../factory/botStore';
import { getBotWorkItemStore } from '../../factory/botWorkItems';
import { getFactorySettings } from '../../factory/factorySettings';
import { getInboxMarks, type InboxMarkStore } from '../../factory/inboxMarks';
import { inboxItems, type InboxSourcePorts } from '../../factory/inboxSources';
import { getRoomWriter } from '../../factory/roomWriter';
import { getLookAround, lookAroundLoaded } from '../../pipe/handlers/look.rpc';
import { isMainWindowSender } from '../mainWindowSender';

const NOT_OPERATOR = { ok: false as const, code: 'refused' as const, message: 'Only the wmux window can do this.' };
const UNREADABLE = { ok: false as const, code: 'unavailable' as const, message: 'The inbox marks file could not be read, so marks cannot be changed.' };
const NOT_READY = { ok: false as const, code: 'unavailable' as const, message: 'Bots are still starting; try again in a moment.' };

export interface InboxHandlerDeps {
  marks: () => InboxMarkStore | null;
  sources: InboxSourcePorts;
}

/** The running stores, as the inbox reads them: the owner's view, every
 *  workspace's bots (guest workspaces too: the owner sees them all). */
function defaultInboxSources(): InboxSourcePorts {
  return {
    factoryOn: () => getFactorySettings().enabled,
    bots: () => getBotStore()?.list() ?? null,
    cards: (workspaceId, match) => getRoomWriter()?.ownerCards(workspaceId, match) ?? null,
    suggestions: (botId) => (lookAroundLoaded() ? getLookAround()?.suggestions(botId) ?? null : null),
    workItems: (botId) => getBotWorkItemStore()?.read(botId)?.items ?? null,
    now: Date.now,
  };
}

type Ev = { sender?: unknown; senderFrame?: unknown };

export function createInboxHandlers(getWindow: () => BrowserWindow | null, over: Partial<InboxHandlerDeps> = {}) {
  const deps: InboxHandlerDeps = { marks: getInboxMarks, sources: defaultInboxSources(), ...over };
  return {
    list: async (e: Ev): Promise<InboxListResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const store = deps.marks();
      if (!store) return NOT_READY;
      const now = deps.sources.now();
      const { items, complete } = inboxItems(deps.sources);
      const keys = new Set(items.map((i) => i.key));
      // A mark goes with its item only where that item's store was read in
      // full: never for `a2a` (the renderer's), nor while Bots is off or a
      // store is still starting.
      store.prune((key) => {
        const kind = inboxKeyKind(key);
        return kind !== null && complete.has(kind) ? keys.has(key) : undefined;
      }, now);
      const marks = store.all();
      const rows: InboxRow[] = [];
      for (const item of items) {
        const state = inboxMarkState(item, marks[item.key], now);
        if (state.archived) continue;
        const until = state.snoozed ? marks[item.key]?.snoozeUntil : undefined;
        rows.push({ ...item, read: state.read, snoozed: state.snoozed, ...(until !== undefined ? { snoozeUntil: until } : {}) });
      }
      const a2a: Record<string, InboxMark> = {};
      for (const [key, mark] of Object.entries(marks)) if (inboxKeyKind(key) === 'a2a') a2a[key] = mark;
      return { ok: true, items: rows, marks: a2a };
    },
    mark: async (e: Ev, req: unknown): Promise<InboxMarkResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const store = deps.marks();
      if (!store) return NOT_READY;
      if (store.readOnly) return UNREADABLE;
      const parsed = parseInboxPatches(req);
      if (!parsed.ok) return { ok: false, code: 'invalid_argument', message: parsed.message };
      const byKey = new Map<string, InboxItem>(inboxItems(deps.sources).items.map((i) => [i.key, i]));
      return { ok: true, results: store.patch(parsed.patches, (key) => byKey.get(key) ?? null, deps.sources.now()) };
    },
  };
}
