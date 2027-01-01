// Adapted from stablyai/orca@0d01757c8 (src/renderer/src/components/settings/bots/BotLookAroundSection.tsx, src/renderer/src/components/bots/BotUpNextSection.tsx), MIT
//
// ─── Look around (shared/botLookAround.ts): its settings and suggestions ───
//
//   BotLookAroundRow   Bot settings › What it can do: the switch, and behind
//                      Details, once it is on, how often, weekdays only, what
//                      to look for, the last look and Look now.
//   BotSuggestionChips above the bot's composer: what its looks suggested, a
//                      chip each that drafts it into the message box, unsent.
//   BotSuggestionsPanel  See all, in the panel beside the chat: why, link,
//                      warnings, Start and Dismiss.
//   useLookAround      the view from main (lookAround.handler.ts), read
//                      again every 15 s while shown and after each action.
// Main keeps the state and records a started suggestion (lookPending.ts);
// the renderer only tells it when the drafted words are gone.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Switch from '../ui/Switch';
import Select from '../ui/Select';
import Checkbox from '../ui/Checkbox';
import TextArea from '../ui/TextArea';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { IconWarning, IconX } from '../icons';
import { RoundButton } from './BotsParts';
import { SettingField, SettingRow } from './BotSettingsRow';
import {
  LOOK_EVERY,
  LOOK_LIMITS,
  type LookActionResult,
  type LookEvery,
  type LookSettings,
  type LookSettingsResult,
  type LookStartResult,
  type LookSuggestion,
  type LookView,
  type LookViewResult,
  sharesDraftWords,
} from '../../../shared/botLookAround';
import { formatNoticeTime } from '../Room/roomFormat';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface LookAroundPort {
  readonly available: boolean;
  view(botId: string): Promise<LookViewResult>;
  set(botId: string, settings: LookSettings): Promise<LookSettingsResult>;
  lookNow(botId: string): Promise<LookActionResult>;
  dismiss(botId: string, suggestionId: string): Promise<LookActionResult>;
  start(botId: string, suggestionId: string): Promise<LookStartResult>;
  clearDraft(botId: string, sent: boolean): Promise<LookActionResult>;
}

const UNAVAILABLE = { ok: false as const, code: 'unavailable' as const, message: 'Not available in this build.' };

function bridgePort(): LookAroundPort {
  type F = {
    lookView?: LookAroundPort['view']; lookSet?: LookAroundPort['set']; lookNow?: LookAroundPort['lookNow'];
    lookDismiss?: LookAroundPort['dismiss']; lookStart?: LookAroundPort['start']; lookClearDraft?: LookAroundPort['clearDraft'];
  };
  const f = (globalThis as { electronAPI?: { factory?: F } }).electronAPI?.factory;
  return {
    available: !!f?.lookView && !!f.lookSet && !!f.lookNow && !!f.lookDismiss && !!f.lookStart && !!f.lookClearDraft,
    view: (id) => f?.lookView?.(id) ?? Promise.resolve(UNAVAILABLE),
    set: (id, settings) => f?.lookSet?.(id, settings) ?? Promise.resolve(UNAVAILABLE),
    lookNow: (id) => f?.lookNow?.(id) ?? Promise.resolve(UNAVAILABLE),
    dismiss: (id, sid) => f?.lookDismiss?.(id, sid) ?? Promise.resolve(UNAVAILABLE),
    start: (id, sid) => f?.lookStart?.(id, sid) ?? Promise.resolve(UNAVAILABLE),
    clearDraft: (id, sent) => f?.lookClearDraft?.(id, sent) ?? Promise.resolve(UNAVAILABLE),
  };
}

let shared: LookAroundPort | null = null;
export function getLookAroundPort(): LookAroundPort {
  shared ??= bridgePort();
  return shared;
}

/** How often a shown view is read again. */
const POLL_MS = 15_000;

/** A bot's look-around view and its actions. Null until read (or when
 *  unavailable). `error`: the last refusal's message. */
export function useLookAround(botId: string | null, port: LookAroundPort = getLookAroundPort()) {
  const [view, setView] = useState<LookView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const read = useCallback(async () => {
    if (!botId || !port.available) return;
    const r = await port.view(botId).catch(() => null);
    if (live.current && r?.ok) setView(r.view);
  }, [botId, port]);
  useEffect(() => {
    live.current = true;
    setView(null);
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => { live.current = false; clearInterval(timer); };
  }, [read]);
  const after = useCallback(async (r: { ok: boolean; message?: string } | null) => {
    setError(r && !r.ok ? r.message ?? null : null);
    await read();
  }, [read]);
  return {
    view,
    error,
    set: async (next: LookSettings) => {
      if (!botId) return;
      setView((v) => (v ? { ...v, settings: next } : v));
      await after(await port.set(botId, next).catch(() => null));
    },
    lookNow: async () => { if (botId) await after(await port.lookNow(botId).catch(() => null)); },
    dismiss: async (s: LookSuggestion) => { if (botId) await after(await port.dismiss(botId, s.id).catch(() => null)); },
    /** The ask to draft, or null. */
    start: async (s: LookSuggestion): Promise<string | null> => {
      if (!botId) return null;
      const r = await port.start(botId, s.id).catch(() => null);
      // The chat closed before the ask could reach its box: main's draft goes.
      if (!live.current) {
        if (r?.ok) void port.clearDraft(botId, false).catch(() => undefined);
        return null;
      }
      await after(r);
      return r?.ok ? r.ask : null;
    },
    /** The drafted words left the box; `sent`: in a message that went. */
    clearDraft: (sent: boolean) => { if (botId) void port.clearDraft(botId, sent).then(() => read()).catch(() => undefined); },
  };
}

/** Whether the box still holds a drafted suggestion's words (main marks
 *  messages by the same rule, lookPending.ts). Pure. */
export const draftStillSuggested = sharesDraftWords;

/** Bot settings' Look around row. `error`: the last refusal. */
export function BotLookAroundRow({ botId, view, error, t, onChange, onLookNow }: {
  botId: string;
  view: LookView;
  error: string | null;
  t: T;
  onChange: (next: LookSettings) => void;
  onLookNow: () => void;
}): ReactElement {
  const s = view.settings;
  const off = view.unavailable !== null;
  const every = `bot-look-every-${botId}`;
  const focus = `bot-look-focus-${botId}`;
  return (
    <SettingRow
      id="look"
      name={t('bots.look.switch')}
      line={off ? t(`bots.look.unavailable.${view.unavailable}`) : s.on ? `${t(`bots.look.everyOption.${s.every}`)} · ${t('bots.look.line')}` : t('bots.look.line')}
      // A bot that can no longer look can still be switched off.
      control={<Switch checked={s.on} disabled={off && !s.on} aria-label={t('bots.look.switch')} data-testid="bot-look-switch" onCheckedChange={(on) => onChange({ ...s, on })} />}
      under={error && <p role="alert" data-bot-look-error className="text-[var(--accent-red)]">{error}</p>}
    >
      {!off && <p>{t('bots.look.hint')}</p>}
      {s.on && !off && (
        <>
          <SettingField label={t('bots.look.every')} htmlFor={every} hint={t('bots.look.everyHint')}>
            <Select id={every} data-testid="bot-look-every" value={s.every} onChange={(e) => onChange({ ...s, every: e.target.value as LookEvery })}>
              {LOOK_EVERY.map((k) => <option key={k} value={k}>{t(`bots.look.everyOption.${k}`)}</option>)}
            </Select>
            <label className="flex items-center gap-2">
              <Checkbox checked={s.weekdaysOnly} data-testid="bot-look-weekdays" onCheckedChange={(v) => onChange({ ...s, weekdaysOnly: v })} />
              {t('bots.look.weekdays')}
            </label>
          </SettingField>
          <SettingField label={t('bots.look.focus')} htmlFor={focus} hint={t('bots.look.focusHint')}>
            <TextArea
              id={focus}
              data-testid="bot-look-focus"
              rows={2}
              maxLength={LOOK_LIMITS.FOCUS_MAX}
              defaultValue={s.focus ?? ''}
              placeholder={t('bots.look.focusPlaceholder')}
              onBlur={(e) => { if (e.target.value !== (s.focus ?? '')) onChange({ ...s, focus: e.target.value }); }}
            />
          </SettingField>
          <SettingField label={t('bots.look.last')}>
            <div className="flex items-center gap-3">
              <p data-bot-look-last className="min-w-0 flex-1">
                {view.running
                  ? t('bots.look.looking')
                  : view.lastRun
                    ? t(view.lastRun.outcome === 'ok' ? 'bots.look.lastRun' : 'bots.look.lastFailed', { time: formatNoticeTime(view.lastRun.at), min: Math.max(1, Math.round(view.lastRun.ms / 60_000)), count: view.lastRun.suggestions })
                    : t('bots.look.never')}
                {!view.running && view.nextAt ? <span className="text-[var(--text-muted)]">{` · ${t('bots.look.next', { time: formatNoticeTime(view.nextAt) })}`}</span> : null}
              </p>
              <Button size="sm" variant="secondary" data-testid="bot-look-now" disabled={view.running} onClick={onLookNow}>{t(view.running ? 'bots.look.lookingButton' : 'bots.look.now')}</Button>
            </div>
          </SettingField>
        </>
      )}
    </SettingRow>
  );
}

/** Main keeps them oldest first; a new one is not to be past the row's end. */
const newestFirst = (view: LookView): LookSuggestion[] => [...view.suggestions].reverse();

const warnText = (s: LookSuggestion, t: T): string | null =>
  s.warnings && s.warnings.length > 0 ? t('bots.look.warn', { list: s.warnings.map((w) => t(`bots.look.warnKind.${w}`)).join(', ') }) : null;

/** The bot's suggestions as one row of chips above its composer: a press
 *  drafts one, as its Start does. One with a warning wears a mark that says
 *  it. The reasons, links and Dismiss are behind See all. Nothing while there
 *  are none and no look is running. */
export function BotSuggestionChips({ view, open, t, onStart, onAll }: { view: LookView; open: boolean; t: T; onStart: (s: LookSuggestion) => void; onAll: () => void }): ReactElement | null {
  if (view.suggestions.length === 0 && !view.running) return null;
  return (
    <div className="wmux-bots-chips" data-bots-suggestions role="group" aria-label={t('bots.look.suggestions')}>
      {view.suggestions.length === 0 ? <span className="text-[var(--text-muted)]">{t('bots.look.looking')}</span> : (
        <>
          <span className="wmux-bots-chips-row">
            {newestFirst(view).map((s) => {
              const warn = warnText(s, t);
              return (
                <button key={s.id} type="button" data-testid="bot-suggestion-start" data-bots-suggestion-chip={s.id} title={[s.title, s.why, warn].filter(Boolean).join('\n')} onClick={() => onStart(s)} className={`wmux-bots-suggestion ${FOCUS_RING}`}>
                  <span className="min-w-0 truncate">{s.title}</span>
                  {warn && <span role="img" aria-label={warn} data-bots-suggestion-warn className="inline-flex shrink-0 text-[var(--accent-yellow)]"><IconWarning size={13} /></span>}
                </button>
              );
            })}
          </span>
          <button type="button" data-bots-suggestions-all aria-expanded={open} onClick={onAll} className={`wmux-bots-chips-all ${FOCUS_RING}`}>{t('bots.look.seeAll')}</button>
        </>
      )}
    </div>
  );
}

/** Every suggestion in the panel beside the chat: why, its link, what to be
 *  careful of, Start and Dismiss. Plain text; no colour but state. */
export function BotSuggestionsPanel({ view, t, onStart, onDismiss, onClose, style }: {
  view: LookView;
  t: T;
  onStart: (s: LookSuggestion) => void;
  onDismiss: (s: LookSuggestion) => void;
  onClose: () => void;
  /** The panel's width beside the chat (the splitter's). */
  style?: React.CSSProperties;
}): ReactElement {
  const label = t('bots.look.suggestions');
  return (
    <aside className="wmux-bots-side wmux-bots-look" data-bots-suggestions-panel aria-label={label} style={style}>
      <div className="wmux-bots-worker-head">
        <span className="min-w-0 truncate font-semibold text-[var(--text-main)]">{label}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-muted)]">
          {view.running ? t('bots.look.looking') : view.lastRun ? t('bots.look.lookedAt', { time: formatNoticeTime(view.lastRun.at) }) : ''}
        </span>
        <RoundButton quiet label={t('bots.look.close')} data-bots-suggestions-close onClick={onClose}><IconX size={16} /></RoundButton>
      </div>
      <ul className="wmux-bots-side-scroll m-0 flex list-none flex-col gap-2">
        {view.suggestions.length === 0 && <li className="p-2 text-[var(--text-muted)]">{t('bots.look.none')}</li>}
        {newestFirst(view).map((s) => {
          const warn = warnText(s, t);
          return (
            <li key={s.id} data-bots-suggestion-row={s.id} className="wmux-bots-suggestion-row">
              <p className="m-0 font-semibold text-[var(--text-main)]">{s.title}</p>
              <p className="m-0 mt-1 text-[12px] text-[var(--text-sub)]">{s.why}</p>
              {s.link && <p className="m-0 mt-1 break-all font-mono text-[12px] text-[var(--text-muted)]">{s.link.replace(/^https:\/\//, '')}</p>}
              {warn && <p className="m-0 mt-1 text-[12px] text-[var(--text-sub)]">{warn}</p>}
              <div className="mt-2.5 flex gap-2">
                <Button size="sm" variant="secondary" data-testid="bot-suggestion-start" onClick={() => onStart(s)}>{t('bots.look.start')}</Button>
                <Button size="sm" variant="ghost" data-testid="bot-suggestion-dismiss" onClick={() => onDismiss(s)}>{t('bots.look.dismiss')}</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
