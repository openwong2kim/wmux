// ─── A bot's "Browser" row on its settings page ────────────────────────────
//
// Whether the bot may start browser tasks (preset `browser`): a switch, part
// of the page's draft, with what it does and does not notice said under it;
// and Clear browser data, which acts at once after an inline confirm.
import { useState } from 'react';
import type { BotProfile } from '../../../shared/bot';
import { useStore } from '../../stores';
import Button from '../ui/Button';
import Switch from '../ui/Switch';
import { InlineConfirm } from './InlineConfirm';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotBrowserRow({ bot, value, onChange, t }: {
  bot: Pick<BotProfile, 'id' | 'name'>;
  value: boolean;
  onChange: (on: boolean) => void;
  t: T;
}): React.ReactElement {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const missing = window.electronAPI?.platform !== 'darwin';
  const run = async () => {
    setBusy(true);
    const r = await window.electronAPI.browser.clearBotData(bot.id).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    setBusy(false);
    setConfirming(false);
    useStore.getState().pushToast(r.ok
      ? { message: t('botsPage.browser.cleared', { name: bot.name }), level: 'info' }
      : { message: t('botsPage.browser.clearFailed', { name: bot.name, reason: r.error }), level: 'error' });
  };
  return (
    <div className="flex flex-col gap-2" data-bot-browser>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[13px] text-[var(--text-main)]">{t('botsPage.browser.switch')}</span>
        <Switch
          checked={value && !missing}
          disabled={missing}
          onCheckedChange={onChange}
          aria-label={t('botsPage.browser.switch')}
          data-testid="bot-settings-browser"
        />
      </div>
      <p className="m-0 text-[12px] leading-snug text-[var(--text-sub)]">{t(missing ? 'botsPage.browser.macOnly' : 'botsPage.browser.help')}</p>
      {!missing && <p className="m-0 text-[11px] leading-snug text-[var(--text-muted)]">{t('botsPage.browser.payment')}</p>}
      {confirming ? (
        <InlineConfirm
          text={t('botsPage.browser.clearConfirm', { name: bot.name })}
          confirmLabel={t('botsPage.browser.clear')}
          cancelLabel={t('room.hq.cancel')}
          busy={busy}
          onConfirm={() => void run()}
          onCancel={() => setConfirming(false)}
          testId="bot-browser-clear"
        />
      ) : (
        <Button size="sm" variant="secondary" className="self-start" data-testid="bot-browser-clear" onClick={() => setConfirming(true)}>{t('botsPage.browser.clear')}</Button>
      )}
    </div>
  );
}
