// ─── What the bots propose to remember, and the owner's answer ─────────────
//
// The dialog behind the chat line "Worth remembering from your messages"
// (main/factory/botMemoryDigestCard.ts, through
// `electronAPI.factory.memory.digest`). The lines of every bot, grouped by the
// list they are for: each says what it does, its words, the entry it replaces,
// and the message it comes from, so a pasted text is easy to notice. Every line
// starts ticked and can be unticked or edited. Apply saves the ticked ones and
// skips the others, Skip skips all, and closing the dialog leaves them waiting.
//
// A line that could not be saved stays with its reason and the words typed; one
// whose entry changed since is left out. When nothing is left to decide the
// dialog closes, and a toast says what was saved: the line in the chat that
// holds the dialog may be gone by then.
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';
import Switch from '../ui/Switch';
import TextArea from '../ui/TextArea';
import { FOCUS_RING } from '../focusRing';
import { useStore } from '../../stores';
import { getFactoryBotPort, getFactorySettingsPort, type FactorySettingsPort } from '../Room/factoryPorts';
import { fullTime } from './botsTimeline';
import { memoryDigestOn } from '../../../shared/factorySettings';
import { MEMORY_TARGETS } from '../../../shared/botMemory';
import type { DigestAnswerRequest, DigestAnswerResult, DigestLineView, DigestReadResult } from '../../../shared/botMemoryDigest';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotMemoryDigestPort {
  readonly available: boolean;
  read(): Promise<DigestReadResult>;
  answer(req: DigestAnswerRequest): Promise<DigestAnswerResult>;
}

const UNAVAILABLE = { ok: false as const, error: 'The suggestions are not available in this build.' };

function bridgePort(): BotMemoryDigestPort {
  const api = (globalThis as { electronAPI?: { factory?: { memory?: { digest?: Partial<BotMemoryDigestPort> } } } }).electronAPI;
  const b = api?.factory?.memory?.digest;
  return {
    available: !!b?.read && !!b.answer,
    read: () => b?.read?.() ?? Promise.resolve(UNAVAILABLE),
    answer: (req) => b?.answer?.(req) ?? Promise.resolve(UNAVAILABLE),
  };
}

let port: BotMemoryDigestPort | null = null;

export function getBotMemoryDigestPort(): BotMemoryDigestPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. */
export function setBotMemoryDigestPort(next: BotMemoryDigestPort | null): void {
  port = next;
}

const STILL_OPEN_MS = 10 * 60_000;

type Left = Extract<DigestAnswerResult, { ok: true }>['left'][number];

/** The lines by the list they are for: the shared lists first, then each bot's notes. */
function byList(lines: readonly DigestLineView[], t: T): Array<{ key: string; label: string; lines: DigestLineView[] }> {
  const groups = new Map<string, { key: string; label: string; lines: DigestLineView[] }>();
  const order = [...MEMORY_TARGETS].sort((a, b) => Number(a === 'memory') - Number(b === 'memory'));
  for (const target of order) {
    for (const l of lines.filter((x) => x.target === target)) {
      const key = target === 'memory' ? l.botId : target;
      const g = groups.get(key) ?? { key, label: target === 'memory' ? t('bots.memoryDigest.notesOf', { bot: l.botName }) : t(`bots.memory.${target}`), lines: [] };
      g.lines.push(l);
      groups.set(key, g);
    }
  }
  return [...groups.values()];
}

function Line({ line, ticked, draft, left, t, busy, onTick, onDraft }: {
  line: DigestLineView;
  ticked: boolean;
  /** The words being edited; undefined: as proposed. */
  draft: string | undefined;
  left: Left | undefined;
  t: T;
  busy: boolean;
  onTick: (on: boolean) => void;
  onDraft: (text: string) => void;
}): ReactElement {
  const words = draft ?? line.text ?? line.entry ?? '';
  const from = line.from;
  return (
    <div data-digest-line={line.id} data-op={line.op} className="flex items-start gap-2.5 px-3 py-2">
      <Checkbox checked={ticked && !line.gone} disabled={busy || line.gone} aria-label={words || t(`bots.memoryDigest.${line.op}`)} onCheckedChange={onTick} className="mt-0.5 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-left">
        <span className="text-[11px] text-[var(--text-muted)]">{t(`bots.memoryDigest.${line.op}`)}</span>
        {draft !== undefined ? (
          <TextArea autoFocus aria-label={t('bots.memory.editEntry')} aria-invalid={left !== undefined} rows={Math.min(6, Math.max(2, Math.ceil(draft.length / 50)))} value={draft} readOnly={busy} onChange={(e) => onDraft(e.target.value)} data-digest-draft={line.id} />
        ) : (
          words && <span className="break-words text-[13px] leading-snug text-[var(--text-main)]">{words}</span>
        )}
        {line.op === 'replace' && line.entry && <span className="break-words text-[12px] leading-snug text-[var(--text-sub)]">{t('bots.memoryDigest.was', { entry: line.entry })}</span>}
        <span className="break-words text-[11px] text-[var(--text-muted)]">
          {t(from.kind === 'item' ? 'bots.memoryDigest.fromItem' : 'bots.memoryDigest.fromMessage', { time: fullTime(from.at) })}
          {from.words && ` · “${from.words}”`}
        </span>
        {(line.gone || left) && (
          <span role={left ? 'alert' : undefined} data-digest-left={left?.why ?? 'changed'} className="text-[11px] text-[var(--text-sub)]">
            {left && left.why !== 'changed' ? t(`bots.memory.refused.${left.why}`, left.why === 'full' ? { over: left.over ?? 1 } : undefined) : t('bots.memoryDigest.gone')}
          </span>
        )}
      </div>
      {line.op !== 'drop' && !line.gone && draft === undefined && (
        <button type="button" data-digest-edit={line.id} disabled={busy} onClick={() => onDraft(words)} className={`shrink-0 text-[11px] text-[var(--text-sub)] underline-offset-2 hover:underline ${FOCUS_RING}`}>{t('bots.memory.edit')}</button>
      )}
    </div>
  );
}

export function BotMemoryDigest({ t, onClose, port: p = getBotMemoryDigestPort(), settingsPort: sp = getFactorySettingsPort() }: { t: T; onClose: () => void; port?: BotMemoryDigestPort; settingsPort?: FactorySettingsPort }): ReactElement {
  const [read, setRead] = useState<Extract<DigestReadResult, { ok: true }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [left, setLeft] = useState<readonly Left[]>([]);
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState<boolean | null>(null);

  const load = useCallback(() => p.read().then((r) => {
    if (r.ok) setRead(r);
    else setError(t('bots.memoryDigest.failed'));
  }, () => setError(t('bots.memoryDigest.failed'))), [p, t]);
  useEffect(() => {
    void load();
    const off = getFactoryBotPort().subscribe(() => void load());
    // Main lets no card run out that is still being read.
    const reading = setInterval(() => void load(), STILL_OPEN_MS);
    return () => { clearInterval(reading); off(); };
  }, [load]);
  useEffect(() => {
    let live = true;
    if (sp.available) sp.get().then((s) => { if (live && s) setOn(memoryDigestOn(s)); }, () => undefined);
    return () => { live = false; };
  }, [sp]);

  const lines = read?.lines ?? [];
  const ticked = lines.filter((l) => !l.gone && !off.has(l.id));
  const blank = ticked.some((l) => drafts[l.id] !== undefined && !drafts[l.id].trim());
  const answer = (picked: readonly DigestLineView[]) => {
    if (!read || read.at === null) return;
    setBusy(true);
    setError(null);
    p.answer({ at: read.at, lines: picked.map((l) => ({ id: l.id, ...(drafts[l.id] !== undefined ? { text: drafts[l.id] } : {}) })) }).then(async (r) => {
      if (!r.ok) {
        setError(t('bots.memoryDigest.failed'));
        await load();
        return;
      }
      const gone = r.left.filter((l) => l.why === 'changed').length;
      const said = [
        ...(r.saved > 0 ? [t('bots.memoryDigest.saved', { count: r.saved })] : []),
        ...(gone > 0 ? [t('bots.memoryDigest.leftOut', { count: gone })] : []),
      ].join(' ');
      if (said && picked.length > 0) useStore.getState().pushToast({ message: said, level: 'info' });
      if (r.left.length > gone) {
        setLeft(r.left);
        await load();
      } else onClose();
    }, () => setError(t('bots.memoryDigest.failed'))).finally(() => setBusy(false));
  };
  const setSwitch = (next: boolean) => {
    setOn(next);
    sp.set({ memoryDigest: next }).then((s) => { if (s) setOn(memoryDigestOn(s)); else setOn(!next); }, () => {
      // A change that did not reach the disk may hold until wmux ends: shown as it is.
      setError(t('bots.memoryDigest.switchFailed'));
      sp.get().then((s) => { if (s) setOn(memoryDigestOn(s)); }, () => setOn(!next));
    });
  };
  return (
    <Dialog width={560} onClose={onClose} data-testid="bot-memory-digest">
      <DialogHeader title={t('bots.memoryDigest.title')} description={t('bots.memoryDigest.subtitle')} closeLabel={t('settings.close')} />
      <DialogBody>
        <div className="flex flex-col gap-3">
          {byList(lines, t).map((g) => (
            <div key={g.key} role="group" aria-label={g.label} className="flex flex-col gap-1.5">
              <span className="text-left text-[11px] text-[var(--text-muted)]">{g.label}</span>
              <div className="flex flex-col divide-y divide-[var(--line)] rounded-[12px] border border-[var(--line)]">
                {g.lines.map((l) => (
                  <Line
                    key={l.id}
                    line={l}
                    ticked={!off.has(l.id)}
                    draft={drafts[l.id]}
                    left={left.find((x) => x.id === l.id)}
                    t={t}
                    busy={busy}
                    onTick={(v) => setOff((s) => { const n = new Set(s); if (v) n.delete(l.id); else n.add(l.id); return n; })}
                    onDraft={(text) => { setDrafts((d) => ({ ...d, [l.id]: text })); setLeft((x) => x.filter((y) => y.id !== l.id)); }}
                  />
                ))}
              </div>
            </div>
          ))}
          {read && lines.length === 0 && <p data-testid="bot-memory-digest-empty" className="m-0 text-left text-[13px] text-[var(--text-muted)]">{t('bots.memoryDigest.none')}</p>}
          {error && <p role="alert" className="m-0 text-left text-[12px] text-[var(--text-sub)]">{error}</p>}
          {on !== null && (
            <div className="flex items-center gap-3 text-left">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] text-[var(--text-main)]">{t('bots.memoryDigest.switch')}</div>
                <div className="text-[11px] text-[var(--text-muted)]">{t('bots.memoryDigest.cost')}</div>
              </div>
              <Switch checked={on} onCheckedChange={setSwitch} aria-label={t('bots.memoryDigest.switch')} data-testid="bot-memory-digest-switch" />
            </div>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        {lines.length === 0
          ? <Button size="md" variant="primary" data-testid="bot-memory-digest-done" onClick={onClose}>{t('bots.memoryHistory.done')}</Button>
          : (
            <>
              <Button size="md" variant="secondary" data-testid="bot-memory-digest-skip" disabled={busy} onClick={() => answer([])}>{t('bots.memoryDigest.skip')}</Button>
              <Button size="md" variant="primary" data-testid="bot-memory-digest-apply" disabled={busy || ticked.length === 0 || blank} onClick={() => answer(ticked)}>{t('bots.memoryDigest.apply')}</Button>
            </>
          )}
      </DialogFooter>
    </Dialog>
  );
}
