// The text under "Search the web" in a bot's settings: for a bot that has it
// off, one line that offers it; what leaves this computer and the limits; the
// rest behind Show more.
import { useState } from 'react';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotWebHint({ offer, t }: { offer: boolean; t: T }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      {offer && <span data-bot-web-offer className="block">{t('bots.web.offer')}</span>}
      {t('bots.web.hint')}
      {open && <span data-bot-web-more className="block">{t('bots.web.after')}</span>}
      {' '}
      <button type="button" aria-expanded={open} data-bot-web-toggle onClick={() => setOpen((v) => !v)} className={`text-[var(--text-sub)] hover:underline ${FOCUS_RING}`}>
        {open ? t('room.showLess') : t('room.showMore')}
      </button>
    </>
  );
}
