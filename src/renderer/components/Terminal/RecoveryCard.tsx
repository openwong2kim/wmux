import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import { IconClock, IconWarning } from '../icons';
import type { ReconnectSettleInfo } from '../../hooks/reconnectPtyWithRetry';

/** How a pane's last attempt to attach to its session, or to start it again, ended. `message` is what was reported. */
export type RecoveryProblem = Pick<ReconnectSettleInfo, 'cwdMissing' | 'drive' | 'folder' | 'rateLimited' | 'unconfirmed'> & { message: string };

/**
 * A notice row (DESIGN.md, Dialogs & forms) over a pane that has no shell now.
 * Neutral where the pane tries again by itself. In a narrow pane the actions
 * are under the text (`.wmux-recovery-card` in styles/ui.css).
 */
function Card({ byItself = false, text, children }: { byItself?: boolean; text: ReactNode; children: ReactNode }) {
  return (
    <div className="ui-surface wmux-recovery-card absolute inset-x-2 top-2 z-20 max-h-[calc(100%-1rem)] overflow-y-auto rounded-[12px] bg-[var(--bg-base)]">
      <div className="ui-notice ui-row" data-tone={byItself ? 'neutral' : 'warning'} role={byItself ? 'status' : 'alert'}>
        <span className="ui-row-icon ui-notice-tone" aria-hidden="true">
          {byItself ? <IconClock size={14} /> : <IconWarning size={14} />}
        </span>
        <div className="ui-row-text">{text}</div>
        <div className="ui-row-action">{children}</div>
      </div>
    </div>
  );
}

/**
 * Of a pane whose stored session did not start: what is in the way, that
 * nothing of the pane is lost, and Retry. Where its folder cannot be entered it
 * can start in the home folder instead: the quiet button of the two, as it
 * gives up the conversation.
 */
export default function RecoveryCard({ problem, retrying, onRetry, onStartFresh }: {
  problem: RecoveryProblem;
  retrying: boolean;
  onRetry: () => void;
  onStartFresh: () => void;
}) {
  const t = useT();
  const { drive, folder, cwdMissing, rateLimited, unconfirmed } = problem;
  const known = folder && drive ? t(drive === 'silent' ? 'terminal.recovery.driveSilent' : 'terminal.recovery.driveMissing', { folder })
    : folder && cwdMissing ? t('terminal.recovery.folderGone', { folder })
      : rateLimited ? t('terminal.recovery.busy')
        : unconfirmed ? t('terminal.recovery.notYet') : null;
  return (
    <Card byItself={!!drive || rateLimited || unconfirmed} text={<>
      <p className="ui-row-title break-words">{known ?? t('terminal.createFailed')}</p>
      {known === null && <p className="ui-row-detail break-words">{problem.message}</p>}
      <p className="ui-row-detail">
        {t(drive === 'silent' ? 'terminal.recovery.keptSilent' : drive === 'missing' ? 'terminal.recovery.keptMissing' : 'terminal.recovery.kept')}
      </p>
    </>}>
      <Button size="sm" variant="secondary" disabled={retrying} onClick={onRetry}>
        {t(retrying ? 'terminal.recovery.retrying' : 'terminal.recovery.retry')}
      </Button>
      {cwdMissing && (
        <Button size="sm" variant="ghost" disabled={retrying} onClick={onStartFresh} title={t('terminal.recovery.startFreshHint')}>
          {t('terminal.recovery.startFresh')}
        </Button>
      )}
    </Card>
  );
}

/** Of a pane whose new terminal was refused: why, as it was reported, and another try. It makes none by itself. */
export function RefusedCard({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useT();
  return (
    <Card text={<>
      <p className="ui-row-title break-words">{t('terminal.createFailed')}</p>
      <p className="ui-row-detail break-words">{message}</p>
    </>}>
      <Button size="sm" variant="secondary" onClick={onRetry}>{t('terminal.retryCreate')}</Button>
    </Card>
  );
}
