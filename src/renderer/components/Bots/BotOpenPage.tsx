// ─── A bot's worker asks the owner for a step on a web page ────────────────
//
// Its open browser help request (a payment, a sign-in), as one row: what it
// asks, and Open the page, which goes straight to the worker's browser tab on
// Workspaces, where Done and Take over are. In the bot's chat above the
// message box, and on Needs you.
import { useStore } from '../../stores';
import { focusNotificationTarget } from '../../hooks/useNotificationListener';
import Button from '../ui/Button';
import type { BotWorker } from './botsModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotOpenPageRow({ worker, t, className }: { worker: Pick<BotWorker, 'workspaceId' | 'name' | 'summary' | 'pageSurfaceId'>; t: T; className: string }): React.ReactElement | null {
  const { workspaceId, pageSurfaceId } = worker;
  if (!pageSurfaceId) return null;
  return (
    <div className={className} data-bots-open-page={pageSurfaceId} role="status">
      <span aria-hidden="true" className="inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[var(--attention)]" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] text-[var(--text-main)]">{worker.name}</span>
        <span className="block text-[12px] leading-snug text-[var(--attention-text)]">{worker.summary}</span>
      </span>
      <Button
        size="sm"
        variant="primary"
        className="shrink-0"
        data-testid="bots-open-page"
        onClick={() => { focusNotificationTarget(() => useStore.getState(), { workspaceId, surfaceId: pageSurfaceId }, { reveal: true }); }}
      >
        {t('botsPage.needsYou.openPage')}
      </Button>
    </div>
  );
}
