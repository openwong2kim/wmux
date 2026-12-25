// The text under "Search the web" in a bot's settings: for a bot that has it
// off, one line that offers it; what leaves this computer and the limits; the
// rest behind Show more. And the row's own content for a bot on Hermes.
import { useState } from 'react';
import type { FactoryBotPort } from '../Room/factoryPorts';
import Button from '../ui/Button';
import { InlineConfirm } from './InlineConfirm';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotWebHint({ offer, hermes, t }: { offer: boolean; hermes?: boolean; t: T }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      {offer && <span data-bot-web-offer className="block">{t('bots.web.offer')}</span>}
      {t(hermes ? 'bots.web.hermes.hint' : 'bots.web.hint')}
      {open && <span data-bot-web-more className="block">{t(hermes ? 'bots.web.hermes.after' : 'bots.web.after')}</span>}
      {' '}
      <button type="button" aria-expanded={open} data-bot-web-toggle onClick={() => setOpen((v) => !v)} className={`text-[var(--text-sub)] hover:underline ${FOCUS_RING}`}>
        {open ? t('room.showLess') : t('room.showMore')}
      </button>
    </>
  );
}

/** A Hermes bot's Web row: it goes online by itself, which wmux cannot turn
 *  off, so words stand where the switch would. A bot from before its web use
 *  was marked gets one button for it; there is no way back. */
export function HermesWeb({ botId, apart, update, t }: { botId: string; apart: boolean; update: FactoryBotPort['update'] | undefined; t: T }): React.ReactElement {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mark = async () => {
    if (!update) return;
    setBusy(true);
    setError(null);
    try {
      const r = await update(botId, { web: true });
      if (r.ok) setAsking(false);
      else setError(r.message || t('bots.web.hermes.failed'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('bots.web.hermes.failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-bot-web-hermes={apart ? 'marked' : 'unmarked'} className="flex flex-col items-start gap-1.5 text-[12px] text-[var(--text-main)]">
      <span>{t('bots.web.hermes.on')}</span>
      {apart ? <span className="text-[var(--text-sub)]">{t('bots.web.hermes.apart')}</span> : (
        <>
          <span className="text-[var(--text-sub)]">{t('bots.web.hermes.offer')}</span>
          {update && !asking && <Button size="sm" data-testid="bot-web-mark" onClick={() => setAsking(true)}>{t('bots.web.hermes.mark')}</Button>}
          {asking && (
            <InlineConfirm
              text={t('bots.web.hermes.effect')}
              confirmLabel={t('bots.web.hermes.mark')}
              cancelLabel={t('settings.factory.cancel')}
              busy={busy}
              tone="primary"
              testId="bot-web-mark"
              onConfirm={() => void mark()}
              onCancel={() => setAsking(false)}
            />
          )}
        </>
      )}
      {error && <span role="alert" className="text-[var(--accent-red)]">{error}</span>}
    </div>
  );
}
