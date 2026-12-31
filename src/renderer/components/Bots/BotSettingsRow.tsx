// ─── A bot's settings page: its rows ───────────────────────────────────────
//
// Every row of the page (BotSettingsPage.tsx) is one SettingRow: a name, at
// most one short line under it, and at its right end a value with a chevron
// or a control. A row with something to open opens it in place: the whole
// row is the button, or, where the right end holds a control, "Details"
// under the line. What it opens stays mounted while it is closed, so a draft
// or a question in it is kept and its value is read before it is opened.
//
// The fields are locked while the bots are off and while a save runs; opening
// a row changes nothing, so that always works.

import { Children, createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { FOCUS_RING } from '../focusRing';
import { Icon } from '../icons';
import { useT } from '../../hooks/useT';

export interface SettingsPageState {
  /** The fields take no input. */
  locked: boolean;
  /** The row to open, show and focus; a new nonce asks again. */
  ask: { row: string; nonce: number } | null;
}

export const SettingsPageContext = createContext<SettingsPageState>({ locked: false, ask: null });

export function SettingRow({ id, name, line, value, control, under, unlocked = false, children }: {
  id: string;
  name?: ReactNode;
  /** One short line: what the owner must know without opening the row. */
  line?: ReactNode;
  /** What it is set to, in text. */
  value?: ReactNode;
  /** A Switch or a button in place of the chevron. */
  control?: ReactNode;
  /** Shown under the row, open or not: a question or a refusal. */
  under?: ReactNode;
  /** Works while the page's fields are locked. */
  unlocked?: boolean;
  /** What the row opens. */
  children?: ReactNode;
}): React.ReactElement {
  const t = useT();
  const page = useContext(SettingsPageContext);
  const locked = page.locked && !unlocked;
  const [open, setOpen] = useState(false);
  const key = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const taken = useRef<number | null>(null);
  // Conditions that all came out false are nothing to open.
  const opens = Children.toArray(children).length > 0;
  const asked = page.ask?.row === id ? page.ask.nonce : null;
  useEffect(() => {
    if (asked === null || taken.current === asked) return;
    if (opens && !open) { setOpen(true); return; }
    taken.current = asked;
    root.current?.scrollIntoView?.({ block: 'start' });
    toggle.current?.focus({ preventScroll: true });
  }, [asked, open, opens]);

  const nameId = `${key}-name`;
  const valueId = `${key}-value`;
  const lineId = `${key}-line`;
  const bodyId = `${key}-body`;
  const flip = () => setOpen((v) => !v);
  const text = (
    <span className="wmux-bot-settings-text">
      {name && <span id={nameId} className="wmux-bot-settings-name">{name}</span>}
      {line && <span id={lineId} data-row-line className="wmux-bot-settings-line">{line}</span>}
      {opens && control && (
        <button ref={toggle} type="button" data-row-toggle={id} aria-expanded={open} aria-controls={bodyId} aria-describedby={name ? nameId : undefined} onClick={flip} className={`wmux-bot-settings-details ${FOCUS_RING}`}>
          {t('botsPage.chat.details')}
        </button>
      )}
    </span>
  );
  const shown = value !== undefined && value !== null && <span id={valueId} data-row-value className="wmux-bot-settings-value">{value}</span>;
  return (
    <div ref={root} className="wmux-bot-settings-row" data-bot-settings-row={id}>
      {opens && !control ? (
        <button
          ref={toggle}
          type="button"
          data-row-toggle={id}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-labelledby={shown ? `${nameId} ${valueId}` : nameId}
          aria-describedby={line ? lineId : undefined}
          onClick={flip}
          className={`wmux-bot-settings-head ${FOCUS_RING}`}
        >
          {text}
          {shown}
          <span aria-hidden="true" className="wmux-bot-settings-chevron" data-open={open || undefined}><Icon size={14}><polyline points="5.2,3 9.2,7 5.2,11" /></Icon></span>
        </button>
      ) : (
        <div className="wmux-bot-settings-head">
          {(name || line) && text}
          {shown}
          {control && <fieldset disabled={locked} className="wmux-bot-settings-control">{control}</fieldset>}
        </div>
      )}
      {under && <fieldset disabled={locked} className="wmux-bot-settings-body">{under}</fieldset>}
      {opens && (
        <div id={bodyId} hidden={!open} data-row-body={id}>
          <fieldset disabled={locked} className="wmux-bot-settings-body">{children}</fieldset>
        </div>
      )}
    </div>
  );
}

/** One labelled field in an open row. */
export function SettingField({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: ReactNode; children: ReactNode }): React.ReactElement {
  return (
    <div className="wmux-bot-settings-field">
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      {children}
      {hint && <p className="wmux-bot-settings-line">{hint}</p>}
    </div>
  );
}
