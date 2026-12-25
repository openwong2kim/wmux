import { t } from '../../i18n';
import { useStore } from '../../stores';
import { findActiveLeaf } from '../../utils/focusedSurface';
import Button from '../ui/Button';
import { IconCheck, IconClock, IconRefresh, IconWarning } from '../icons';
import { dismissPaneLinkNotice, type PaneLinkNotice } from '../../daemon/daemonLinkNotice';

/**
 * The pane's daemon link notice, as a notice row (DESIGN.md, Dialogs & forms):
 * icon · title + one-line description · vertical hairline · Dismiss. Neutral
 * while waiting for a drive or reconnecting, and once reconnected; the warning tone (text and
 * hairline only, never a fill) when input may not have reached the shell; the
 * danger tone once wmux gave up. A narrow pane wraps Dismiss onto its own row
 * rather than squeezing the text into a column that breaks words
 * (`.wmux-link-notice` in styles/ui.css). A drive holds every pane up alike, so
 * the pane in front says all of it and each other one a single line.
 */
export default function DaemonLinkNotice({ notice, surfaceId }: { notice: PaneLinkNotice; surfaceId: string }) {
  const tone = notice.state === 'gave-up' ? 'danger' : notice.inputLost ? 'warning' : 'neutral';
  const pending = notice.state === 'waiting' || notice.state === 'reconnecting';
  const inFront = useStore((s) => {
    const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId);
    return !!ws && !!findActiveLeaf(ws)?.surfaces.some((x) => x.id === surfaceId);
  });
  const brief = notice.state === 'waiting' && !notice.inputLost && !inFront;
  const title = notice.state === 'waiting' ? t('daemon.linkWaiting', { drive: notice.drive ?? '' }) : notice.state === 'reconnecting'
    ? (notice.attempt > 0 ? t('daemon.linkReconnectingAttempt', { attempt: notice.attempt }) : t('daemon.linkReconnecting'))
    : notice.state === 'reconnected' ? t('daemon.linkReconnected') : t('daemon.linkGaveUp');
  const lost = notice.inputLost
    ? (notice.state === 'reconnected' ? t('daemon.linkInputLost') : t('daemon.linkInputLostWhileDown'))
    : null;
  return (
    <div data-brief={brief || undefined} className="ui-surface wmux-link-notice absolute inset-x-2 top-2 z-20 max-h-[calc(100%-1rem)] overflow-y-auto rounded-[12px] bg-[var(--bg-base)]">
      <div className="ui-notice ui-row" data-tone={tone}
        role={brief ? undefined : pending ? 'status' : 'alert'} aria-live={pending && !brief ? 'polite' : undefined}>
        <span className="ui-row-icon ui-notice-tone" aria-hidden="true">
          {notice.state === 'gave-up' || notice.inputLost ? <IconWarning size={14} />
            : notice.state === 'waiting' ? <IconClock size={14} />
              : notice.state === 'reconnecting' ? <IconRefresh size={14} /> : <IconCheck size={14} />}
        </span>
        <div className="ui-row-text">
          <p className={`ui-row-title${notice.state === 'gave-up' ? ' ui-notice-tone' : ''}${brief ? ' truncate' : ''}`} title={brief ? title : undefined}>{title}</p>
          {notice.state === 'gave-up' && <p className="ui-row-detail">{t('daemon.linkGaveUpHint')}</p>}
          {notice.state === 'waiting' && !lost && !brief && <p className="ui-row-detail">{t('daemon.linkWaitingHint')}</p>}
          {lost && <p className="ui-row-detail ui-notice-tone">{lost}</p>}
        </div>
        {!pending && (
          <div className="ui-row-action">
            <Button size="sm" variant="secondary" onClick={() => dismissPaneLinkNotice(surfaceId)}>
              {t('daemon.linkDismiss')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
