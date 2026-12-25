// ─── Run it in a new conversation ──────────────────────────────────────────
//
// Under the card that says a bot was held back in this conversation (the
// room dock and a Bots conversation alike): one secondary button that sends
// the owner's message again to a new one (main/factory/freshRun.ts). Main
// marks the card used, so it then says so and takes no second press. A
// refusal shows main's reason under the button. Not drawn while the bots are
// off.
import { useState } from 'react';
import { isRerunCard, type RoomCard } from '../../../shared/room';
import Button from '../ui/Button';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface RerunPort {
  rerun?: (card: { workspaceId: string; cardId: string }) => Promise<{ ok: true } | { ok: false; code: string; message: string }>;
}

function factoryPort(): RerunPort | null {
  const f = (globalThis as { electronAPI?: { factory?: unknown } }).electronAPI?.factory;
  return f && typeof f === 'object' ? (f as RerunPort) : null;
}

export function RunInNewConversation({ card, t, readOnly = false, port }: {
  card: RoomCard;
  t: T;
  /** The bots are off: a used card still says so, nothing is sent. */
  readOnly?: boolean;
  /** Tests: the factory bridge. */
  port?: RerunPort | null;
}): React.ReactElement | null {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isRerunCard(card)) return null;
  if (card.state === 'resolved') {
    return <p data-card-rerun-done className="mt-1 text-[11px] text-[var(--text-muted)]">{t('room.rerun.done')}</p>;
  }
  const bridge = port === undefined ? factoryPort() : port;
  if (readOnly || !bridge?.rerun) return null;
  const run = async () => {
    if (busy || !bridge.rerun) return;
    setBusy(true);
    setError(null);
    try {
      const r = await bridge.rerun({ workspaceId: card.workspaceId, cardId: card.id });
      if (!r.ok) setError(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      <div className="flex items-center">
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run()} data-testid="card-rerun">
          {t('room.rerun')}
        </Button>
      </div>
      {error && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}
