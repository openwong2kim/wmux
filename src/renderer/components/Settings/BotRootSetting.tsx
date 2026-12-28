// ─── Settings › Bots: where the bots' work folders are made ────────────────
//
// The path, Choose… (the system's folder dialog, asked by main) and, once the
// owner picked a place, Use default. A bot that has a folder keeps it.
import { useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';
import { botRootChanged } from '../Bots/BotWorkFolder';
import type { BotWorkRootView } from '../../../shared/botWorkFolder';

type T = (key: string, vars?: Record<string, string | number>) => string;
interface RootBridge {
  root(): Promise<BotWorkRootView>;
  chooseRoot(): Promise<BotWorkRootView>;
  resetRoot(): Promise<BotWorkRootView>;
}

const bridge = (): Partial<RootBridge> | undefined => (globalThis as { electronAPI?: { factory?: { workFolder?: Partial<RootBridge> } } }).electronAPI?.factory?.workFolder;

export function BotRootSetting({ t, disabled }: { t: T; disabled: boolean }): React.ReactElement | null {
  const [view, setView] = useState<Extract<BotWorkRootView, { ok: true }> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resettable, setResettable] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const run = (ask?: () => Promise<BotWorkRootView>, changes = true): void => {
    if (!ask || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    ask().then((r) => {
      if (r?.ok) {
        setView(r);
        setResettable(false);
        if (changes) botRootChanged();
        return;
      }
      setError(r?.error ?? t('bots.root.failed'));
      if (r?.resettable) setResettable(true);
    }, () => setError(t('bots.root.failed'))).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  useEffect(() => run(bridge()?.root, false), []);
  return (
    <div className="min-w-0" data-bot-root-setting>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text-main)]" title={view?.path}>{view?.shown ?? view?.path ?? ''}</span>
        {(view?.chosen || resettable) && <Button size="sm" variant="ghost" disabled={disabled || busy} data-testid="bot-root-reset" onClick={() => run(bridge()?.resetRoot)}>{t('bots.root.reset')}</Button>}
        <Button size="sm" variant="secondary" disabled={disabled || busy} data-testid="bot-root-choose" onClick={() => run(bridge()?.chooseRoot)}>{t('bots.root.choose')}</Button>
      </div>
      {error && <p role="alert" className="mt-1 text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}
