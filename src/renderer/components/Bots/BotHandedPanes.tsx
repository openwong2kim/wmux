// A bot's "Handed panes" row (Bot settings › Work): every pane the owner
// handed it, with its level and end time, each with Take back, and Take back
// all. Empty: one muted line saying where a pane is handed from.
import { useState } from 'react';
import { useStore } from '../../stores';
import Button from '../ui/Button';
import { HAND_DRIVE_COLOR, handClock } from '../Pane/HandChip';
import { getBotHandPort, handGrantsOfBot, reloadHandGrants, useHandState } from './botHands';

type T = (key: string, vars?: Record<string, string | number>) => string;

export default function BotHandedPanes({ botId, t }: { botId: string; t: T }): React.ReactElement {
  const grants = handGrantsOfBot(useHandState(), botId);
  const workspaces = useStore((s) => s.workspaces);
  const [busy, setBusy] = useState(false);
  const port = getBotHandPort();
  const takeBack = async (req: { ptyId: string } | { botId: string }) => {
    setBusy(true);
    try {
      await port.takeBack(req);
    } finally {
      setBusy(false);
      reloadHandGrants();
    }
  };
  if (grants.length === 0) return <p data-bot-handed-none className="wmux-bot-settings-value text-[var(--text-muted)]">{t('hand.settings.none')}</p>;
  return (
    <div data-bot-handed-panes>
      <ul className="space-y-0.5 text-[12px]">
        {grants.flatMap((g) => g.panes.map((p) => (
          <li key={`${g.grantId}:${p.ptyId}`} data-bot-handed-pane={p.ptyId} className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-[var(--text-sub)]">
              {`${p.tag ? `#${p.tag}` : t('hand.aPane')} · ${workspaces.find((w) => w.id === g.workspaceId)?.name ?? g.workspaceId}`}
            </span>
            <span className="flex-none" style={{ color: p.level === 'drive' ? HAND_DRIVE_COLOR : 'var(--text-muted)' }}>
              {t(p.level === 'drive' ? 'hand.chip.typing' : 'hand.chip.watching')}
            </span>
            <span className="flex-none text-[var(--text-muted)]">{t('hand.settings.until', { time: handClock(g.until) })}</span>
            <Button type="button" size="sm" variant="ghost" className="ml-auto" disabled={busy} onClick={() => { void takeBack({ ptyId: p.ptyId }); }} data-bot-handed-take-back={p.ptyId}>
              {t('hand.card.takeBack')}
            </Button>
          </li>
        )))}
      </ul>
      <Button type="button" size="sm" variant="secondary" className="mt-1" disabled={busy} onClick={() => { void takeBack({ botId }); }} data-bot-handed-take-back-all>
        {t('hand.settings.takeBackAll')}
      </Button>
    </div>
  );
}
