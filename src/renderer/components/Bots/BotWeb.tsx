// "Search the web" on a bot's settings page: a switch for a bot on Claude, and
// words for a bot on Hermes, which goes online by itself. Its line says what
// leaves this computer and the limit; the rest is behind Details.
import { useState } from 'react';
import type { FactoryBotPort } from '../Room/factoryPorts';
import Button from '../ui/Button';
import Switch from '../ui/Switch';
import { SettingRow } from './BotSettingsRow';
import { InlineConfirm } from './InlineConfirm';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotWeb({ checked, onChange, t }: { checked: boolean; onChange: (on: boolean) => void; t: T }): React.ReactElement {
  return (
    <SettingRow
      id="web"
      name={t('bots.web.switch')}
      line={t('bots.web.line')}
      control={<Switch checked={checked} aria-label={t('bots.web.switch')} data-testid="bot-web-switch" onCheckedChange={onChange} />}
    >
      <p>{t('bots.web.hint')}</p>
      <p>{t('bots.web.after')}</p>
    </SettingRow>
  );
}

/** A Hermes bot's row: wmux cannot turn its web use off. A bot from before
 *  that use was marked gets one button for it; there is no way back. */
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
    <SettingRow
      id="web"
      name={t('bots.web.switch')}
      line={t('bots.web.hermes.line')}
      value={t('bots.web.hermes.on')}
      under={!apart && (
        <div data-bot-web-hermes="unmarked" className="flex flex-col items-start gap-2">
          <p>{t('bots.web.hermes.offer')}</p>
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
          {error && <p role="alert" className="text-[var(--accent-red)]">{error}</p>}
        </div>
      )}
    >
      <p>{t('bots.web.hermes.hint')}</p>
      {apart && <p data-bot-web-hermes="marked">{t('bots.web.hermes.apart')}</p>}
      {apart && <p>{t('bots.web.hermes.after')}</p>}
    </SettingRow>
  );
}
