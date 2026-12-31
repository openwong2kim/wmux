// Adapted from stablyai/orca@0d01757c8 (src/renderer/src/components/settings/bots/BotLookAroundSection.tsx, src/renderer/src/components/bots/BotUpNextSection.tsx), MIT
//
// ─── Look around (shared/botLookAround.ts): its settings and suggestions ───
//
//   BotLookAroundRows  Bot settings › What it can do: the switch, and once
//                      it is on, a row with how often, weekdays only, what
//                      to look for, the last look and Look now.
//   BotSuggestions     above the bot's composer: what its looks suggested,
//                      each with Start (drafts it into the message box,
//                      unsent) and Dismiss. Plain text; no colour but state.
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

/** Bot settings' Look around rows. `error`: the last refusal. */
export function BotLookAroundRows({ botId, view, error, t, onChange, onLookNow }: {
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
    <>
      <SettingRow
        id="look"
        name={t('bots.look.switch')}
        line={off ? t(`bots.look.unavailable.${view.unavailable}`) : t('bots.look.line')}
        // A bot that can no longer look can still be switched off.
        control={<Switch checked={s.on} disabled={off && !s.on} aria-label={t('bots.look.switch')} data-testid="bot-look-switch" onCheckedChange={(on) => onChange({ ...s, on })} />}
        under={error && <p role="alert" data-bot-look-error className="text-[var(--accent-red)]">{error}</p>}
      >
        {!off && <p>{t('bots.look.hint')}</p>}
      </SettingRow>
      {s.on && !off && (
        <SettingRow id="look-every" name={t('bots.look.every')} value={t(`bots.look.everyOption.${s.every}`)}>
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
        </SettingRow>
      )}
    </>
  );
}

/** The bot's suggestions, above its composer. Nothing while there are none
 *  and no look is running. */
export function BotSuggestions({ view, t, onStart, onDismiss }: { view: LookView; t: T; onStart: (s: LookSuggestion) => void; onDismiss: (s: LookSuggestion) => void }): ReactElement | null {
  const [open, setOpen] = useState(true);
  if (view.suggestions.length === 0 && !view.running) return null;
  return (
    <div className="wmux-bots-suggestions" data-bots-suggestions role="group" aria-label={t('bots.look.suggestions')}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={`flex w-full items-baseline gap-2 px-1 text-left text-[12px] ${FOCUS_RING}`}>
        <span className="text-[var(--text-main)]">{t('bots.look.suggestions')}</span>
        <span className="text-[var(--text-muted)]">
          {view.running ? t('bots.look.looking') : view.lastRun ? t('bots.look.lookedAt', { time: formatNoticeTime(view.lastRun.at) }) : ''}
        </span>
        <span className="ml-auto text-[11px] text-[var(--text-muted)]">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
          {view.suggestions.map((s) => (
            <li key={s.id} data-bots-suggestion-row={s.id} className="wmux-bots-suggestion-row group">
              <div className="min-w-0 flex-1">
                <p className="m-0 truncate text-[13px] text-[var(--text-main)]">{s.title}</p>
                <p className="m-0 line-clamp-2 text-[12px] text-[var(--text-sub)]">{s.why}</p>
                {s.link && <p className="m-0 truncate font-mono text-[11px] text-[var(--text-muted)]">{s.link.replace(/^https:\/\//, '')}</p>}
                {s.warnings && s.warnings.length > 0 && <p className="m-0 text-[11px] text-[var(--text-sub)]">{t('bots.look.warn', { list: s.warnings.map((w) => t(`bots.look.warnKind.${w}`)).join(', ') })}</p>}
              </div>
              <div className="flex shrink-0 items-start gap-1">
                <Button size="sm" variant="secondary" data-testid="bot-suggestion-start" onClick={() => onStart(s)}>{t('bots.look.start')}</Button>
                <Button size="sm" variant="ghost" data-testid="bot-suggestion-dismiss" onClick={() => onDismiss(s)}>{t('bots.look.dismiss')}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
