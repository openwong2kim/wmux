// ─── A bot's profile: what it remembers ─────────────────────────────────────
//
// The bot's own notes, the owner's profile and their people
// (shared/botMemory.ts), through the preload bridge
// `electronAPI.factory.memory` (main-window IPC). Each store lists its
// entries one line each with how much of its limit is used. Add opens an
// empty editor under the list, Edit one in the entry's place; every entry has
// Remove, which acts at once, and a store with entries has Clear, which asks
// in place (the profile and the people are every bot's, and the confirm says
// so). The bot writes them with memory_update. Each has History,
// which opens its history and its Undo (BotMemoryHistory.tsx).
//
// What was typed is lost only by Cancel: a refusal says why under it, and an
// entry a bot changed meanwhile leaves the words there, to add as a new one.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FOCUS_RING } from '../focusRing';
import type { FactoryBotRow } from '../Room/factoryPorts';
import { getFactoryBotPort } from '../Room/factoryPorts';
import Button from '../ui/Button';
import { InlineConfirm } from './InlineConfirm';
import { SavedElsewhereList, SavedFromLine } from './SavedFromLine';
import { MemoryUpkeep } from './BotMemoryTidy';
import { SettingRow } from './BotSettingsRow';
import { BotMemoryHistory, getBotMemoryHistoryPort, type BotMemoryHistoryPort } from './BotMemoryHistory';
import { usageWith, type MemoryClearRequest, type MemoryReadResult, type MemoryRemoveRequest, type MemorySaveRequest, type MemorySaveResult, type MemorySimpleResult, type MemoryTarget, type MemoryView } from '../../../shared/botMemory';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotMemoryPort {
  readonly available: boolean;
  read(botId: string): Promise<MemoryReadResult>;
  remove(req: MemoryRemoveRequest): Promise<MemorySimpleResult>;
  clear(req: MemoryClearRequest): Promise<MemorySimpleResult>;
  /** Absent: this build has no Add or Edit. */
  save?(req: MemorySaveRequest): Promise<MemorySaveResult>;
}

const UNAVAILABLE = { ok: false as const, error: 'Memory is not available in this build.' };

function bridgePort(): BotMemoryPort {
  const api = (globalThis as { electronAPI?: { factory?: { memory?: Partial<BotMemoryPort> } } }).electronAPI;
  const b = api?.factory?.memory;
  return {
    available: !!b?.read && !!b.remove && !!b.clear,
    read: (botId) => b?.read?.(botId) ?? Promise.resolve(UNAVAILABLE),
    remove: (req) => b?.remove?.(req) ?? Promise.resolve(UNAVAILABLE),
    clear: (req) => b?.clear?.(req) ?? Promise.resolve(UNAVAILABLE),
    ...(b?.save ? { save: b.save } : {}),
  };
}

let port: BotMemoryPort | null = null;

export function getBotMemoryPort(): BotMemoryPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. */
export function setBotMemoryPort(next: BotMemoryPort | null): void {
  port = next;
}

type Stores = { memory: MemoryView; user: MemoryView; people: MemoryView };

/** One bot's three stores, re-read on every bot event (main pushes
 *  `memory-changed` there). */
export function useBotMemory(botId: string, p: BotMemoryPort = getBotMemoryPort()): Stores | null {
  const [state, setState] = useState<Stores | null>(null);
  const reload = useCallback(() => {
    if (!p.available) return;
    p.read(botId).then((r) => {
      if (r?.ok) setState({ memory: r.memory, user: r.user, people: r.people });
    }, () => undefined);
  }, [p, botId]);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  return state;
}

type Refused = Extract<MemorySaveResult, { ok: false }>;

/** One entry being written. `gone`: the entry it edits no longer reads as it
 *  did, so its words can only go in as a new one. */
function EntryEditor({ store, old, draft, refused, gone, t, busy, onDraft, onSave, onCancel }: {
  store: MemoryView;
  old?: string;
  draft: string;
  refused: Refused | null;
  gone: boolean;
  t: T;
  busy: boolean;
  onDraft: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
}): React.ReactElement {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // Save took the focus: a refusal gives it back to the words.
  useEffect(() => { if (refused) field.current?.focus(); }, [refused]);
  const used = usageWith(store.entries, draft.trim(), old);
  const over = draft.trim() ? used - store.limit : 0;
  const why = refused && refused.why !== 'changed' ? refused.why ?? 'failed' : null;
  const blank = !draft.trim();
  return (
    <div data-bot-memory-editor={store.target} className="flex w-full min-w-0 flex-col gap-1.5 py-1.5">
      {gone && <p role="status" data-bot-memory-gone className="text-[11px] text-[var(--text-sub)]">{t('bots.memory.refused.changed')}</p>}
      <textarea
        ref={field}
        data-testid={`bot-memory-draft-${store.target}`}
        aria-label={t(old === undefined ? 'bots.memory.newEntry' : 'bots.memory.editEntry')}
        aria-describedby={id}
        aria-invalid={why !== null || over > 0}
        placeholder={t(`bots.memory.placeholder.${store.target}`)}
        rows={Math.min(8, Math.max(2, draft.split('\n').length, Math.ceil(draft.length / 60)))}
        value={draft}
        readOnly={busy}
        className="ui-input resize-y"
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && (blank || draft === old)) onCancel();
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.repeat && !blank) { e.preventDefault(); onSave(); }
        }}
      />
      <div className="flex items-center gap-2">
        <p id={id} className="min-w-0 flex-1 text-[11px] text-[var(--text-muted)]">
          {why
            ? <span role="alert" data-bot-memory-refused={why} className="text-[var(--accent-red)]">{t(`bots.memory.refused.${why}`, why === 'full' ? { over: refused?.over ?? over } : undefined)}</span>
            : over > 0
              ? <span data-bot-memory-over className="text-[var(--text-sub)]">{t('bots.memory.refused.full', { over })}</span>
              : t('bots.memory.usage', { used: blank ? store.used : used, limit: store.limit })}
        </p>
        <Button size="sm" variant="ghost" data-testid={`bot-memory-cancel-${store.target}`} disabled={busy} onClick={onCancel}>{t('room.hq.cancel')}</Button>
        <Button size="sm" variant="primary" data-testid={`bot-memory-save-${store.target}`} disabled={busy || blank} onClick={onSave}>{t(gone ? 'bots.memory.addAsNew' : 'settings.factory.save')}</Button>
      </div>
    </div>
  );
}

const EMPTY_KEY: Record<MemoryTarget, string> = { memory: 'bots.memory.empty', user: 'bots.memory.userEmpty', people: 'bots.memory.peopleEmpty' };
const LINK = `shrink-0 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`;

function MemoryStore({ botId, store, title, clearText, t, busy, canAdd = true, onSave, onDraft, onRemove, onClear, onHistory }: {
  botId: string;
  store: MemoryView;
  title: string;
  clearText: string;
  t: T;
  busy: boolean;
  /** False: nothing reads a new entry, so there is no Add. */
  canAdd?: boolean;
  /** Null: another request runs, so nothing was sent. */
  onSave?: (text: string, old?: string) => Promise<MemorySaveResult | null>;
  /** Whether words wait here unsaved. */
  onDraft: (target: MemoryTarget, waits: boolean) => void;
  onRemove: (index: number, text: string) => void;
  onClear: () => Promise<boolean>;
  /** Opens the list's history. */
  onHistory?: () => void;
}): React.ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [editor, setEditor] = useState<{ old?: string; at: number; draft: string; refused: Refused | null } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const target = store.target;
  const waits = editor !== null && editor.draft.trim() !== '' && editor.draft !== editor.old;
  useEffect(() => { onDraft(target, waits); }, [target, waits, onDraft]);
  useEffect(() => () => onDraft(target, false), [target, onDraft]);
  // The focus the editor held goes back to what opened it.
  const opener = useRef<string | null>(null);
  useEffect(() => {
    if (editor || opener.current === null) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-testid="${opener.current}"]`) ?? root.current?.querySelector<HTMLElement>(`[data-testid="bot-memory-add-${target}"]`);
    opener.current = null;
    el?.focus();
  }, [editor, target]);
  const open = (testId: string, old?: string, at = 0) => {
    opener.current = testId;
    setEditor({ old, at, draft: old ?? '', refused: null });
  };
  // Not while its own save runs: the list may be read again first.
  const gone = editor?.old !== undefined && !busy && (editor.refused?.why === 'changed' || !store.entries.includes(editor.old));
  const save = () => {
    if (!editor || !onSave) return;
    void onSave(editor.draft, gone ? undefined : editor.old).then((r) => {
      if (r?.ok) setEditor(null);
      else if (r) setEditor((cur) => cur && { ...cur, refused: r });
    });
  };
  const editing = editor && (
    <EntryEditor
      store={store}
      old={gone ? undefined : editor.old}
      draft={editor.draft}
      refused={editor.refused}
      gone={gone}
      t={t}
      busy={busy}
      onDraft={(draft) => setEditor((cur) => cur && { ...cur, draft, refused: cur.refused?.why === 'changed' ? cur.refused : null })}
      onSave={save}
      onCancel={() => setEditor(null)}
    />
  );
  const inPlace = editor?.old === undefined ? -1 : store.entries.indexOf(editor.old);
  const items = store.entries.map((entry, i) => (i === inPlace ? <li key="editor">{editing}</li> : (
    <li key={`${i}:${entry}`} data-bot-memory-entry={i} className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <span className="whitespace-pre-wrap break-words text-[var(--text-main)]">{entry}</span>
        {store.target === 'memory' && <SavedFromLine botId={botId} texts={[entry]} t={t} disabled={busy} />}
      </div>
      {onSave && !editor && (
        <button type="button" data-testid={`bot-memory-edit-${store.target}-${i}`} disabled={busy} onClick={() => open(`bot-memory-edit-${store.target}-${i}`, entry, i)} className={LINK}>
          {t('bots.memory.edit')}
        </button>
      )}
      <button type="button" data-testid={`bot-memory-remove-${store.target}-${i}`} disabled={busy} onClick={() => onRemove(i, entry)} className={LINK}>
        {t('bots.memory.remove')}
      </button>
    </li>
  )));
  // A new entry is written under the list; one whose entry went stays where it was.
  if (editor && inPlace < 0) items.splice(editor.old === undefined ? items.length : editor.at, 0, <li key="editor">{editing}</li>);
  return (
    <div ref={root} data-bot-memory-store={store.target}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[var(--text-muted)]">
          {`${title} · ${t('bots.memory.usage', { used: store.used, limit: store.limit })}`}
        </span>
        {onSave && canAdd && !confirming && !editor && (
          <button type="button" data-testid={`bot-memory-add-${store.target}`} disabled={busy} onClick={() => open(`bot-memory-add-${store.target}`)} className={LINK}>
            {t('bots.memory.add')}
          </button>
        )}
        {onHistory && !confirming && (
          <button type="button" data-testid={`bot-memory-history-${store.target}`} onClick={onHistory} className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}>
            {t('bots.memoryHistory.open')}
          </button>
        )}
        {store.entries.length > 0 && !confirming && (
          <button type="button" data-testid={`bot-memory-clear-${store.target}`} disabled={busy} onClick={() => setConfirming(true)} className={`text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}>
            {t('bots.memory.clear')}
          </button>
        )}
      </div>
      {confirming && (
        <InlineConfirm
          text={clearText}
          confirmLabel={t('bots.memory.clear')}
          cancelLabel={t('room.hq.cancel')}
          busy={busy}
          onConfirm={() => { void onClear().then((done) => { if (done) setConfirming(false); }); }}
          onCancel={() => setConfirming(false)}
          testId={`bot-memory-clear-${store.target}`}
        />
      )}
      {store.entries.length === 0 && !editor && <p className="text-[var(--text-muted)]">{t(canAdd ? EMPTY_KEY[store.target] : 'botsPage.settings.none')}</p>}
      <ul className="space-y-0.5">
        {items}
      </ul>
    </div>
  );
}

export function BotMemory({ row, t, port: p = getBotMemoryPort(), historyPort = getBotMemoryHistoryPort(), onDraftChange }: { row: FactoryBotRow; t: T; port?: BotMemoryPort; historyPort?: BotMemoryHistoryPort; onDraftChange?: (waits: boolean) => void }): React.ReactElement | null {
  const botId = row.bot.id;
  const stores = useBotMemory(botId, p);
  const [error, setError] = useState<string | null>(null);
  const [historyOf, setHistoryOf] = useState<MemoryTarget | null>(null);
  const [busy, setBusy] = useState(false);
  // One request at a time (the ref holds it between a click and the next render).
  const inFlight = useRef(false);
  const drafts = useRef(new Set<MemoryTarget>());
  const onDraft = useCallback((target: MemoryTarget, waits: boolean) => {
    if (waits) drafts.current.add(target);
    else drafts.current.delete(target);
    onDraftChange?.(drafts.current.size > 0);
  }, [onDraftChange]);
  if (!p.available || !stores) return null;
  const once = <R,>(run: () => Promise<R>, failed: R): Promise<R | null> => {
    if (inFlight.current) return Promise.resolve(null);
    inFlight.current = true;
    setError(null);
    setBusy(true);
    return run().catch(() => failed).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const act = (run: () => Promise<MemorySimpleResult>, failed: string): Promise<boolean> => once(run, { ok: false, error: failed }).then((r) => {
    if (r && !r.ok) setError(r.error);
    return r?.ok === true;
  });
  const saveEntry = p.save;
  const save = (target: MemoryTarget) => (saveEntry
    ? (text: string, old?: string) => once<MemorySaveResult>(() => saveEntry({ botId, target, text, ...(old !== undefined ? { old } : {}) }), { ok: false, error: '', why: 'failed' })
    : undefined);
  const remove = (target: MemoryTarget) => (index: number, text: string) => {
    void act(() => p.remove({ botId, target, index, text }), t('bots.memory.removeFailed'));
  };
  const clear = (target: MemoryTarget) => () => act(() => p.clear({ botId, target }), t('bots.memory.clearFailed'));
  const history = (target: MemoryTarget) => (historyPort.available ? () => setHistoryOf(target) : undefined);
  const names: Record<MemoryTarget, string> = { memory: t('bots.memory.notes'), user: t('bots.memory.user'), people: t('bots.memory.people') };
  // Only a Claude bot's session loads them (main/deck/ClaudeSdkAdapter.ts).
  const loads = row.bot.engine.kind === 'claude-sdk';
  const notes = stores.memory.entries.length + stores.user.entries.length + stores.people.entries.length;
  return (
    <>
    <SettingRow id="memory" name={t('bots.memory.label')} value={notes > 0 ? t('botsPage.settings.count', { count: notes }) : t('botsPage.settings.none')}>
      <div className="space-y-3 text-[12px]" data-bots-profile-memory>
        <MemoryStore botId={botId} store={stores.memory} title={names.memory} clearText={t('bots.memory.clearConfirm', { name: row.bot.name })} t={t} busy={busy} canAdd={loads} onSave={save('memory')} onDraft={onDraft} onRemove={remove('memory')} onClear={clear('memory')} onHistory={history('memory')} />
        <MemoryStore botId={botId} store={stores.user} title={names.user} clearText={t('bots.memory.userClearConfirm')} t={t} busy={busy} onSave={save('user')} onDraft={onDraft} onRemove={remove('user')} onClear={clear('user')} onHistory={history('user')} />
        <MemoryStore botId={botId} store={stores.people} title={names.people} clearText={t('bots.memory.peopleClearConfirm')} t={t} busy={busy} onSave={save('people')} onDraft={onDraft} onRemove={remove('people')} onClear={clear('people')} onHistory={history('people')} />
        <SavedElsewhereList botId={botId} t={t} disabled={busy} />
        <p className="text-[11px] text-[var(--text-muted)]">{loads ? t('bots.memory.hint') : t('bots.memory.hintNotLoaded', { name: row.bot.name })}</p>
        {error && <p role="alert" className="text-[var(--accent-red)]">{error}</p>}
      </div>
    </SettingRow>
    <MemoryUpkeep botId={botId} t={t} />
    {historyOf && <BotMemoryHistory botId={botId} target={historyOf} list={names[historyOf]} t={t} port={historyPort} onClose={() => setHistoryOf(null)} />}
    </>
  );
}
