// ─── Run again on a routine's "Couldn't start" card ────────────────────────
//
// Under a routine's "Couldn't start" card (the room dock and a Bots
// conversation alike): one secondary Run again, the owner's Run now for that
// routine through main's owner-only routine.ownerRun, naming the card. Main
// runs it only for that routine's card and marks the card resolved once the
// run is queued, so it then reads "Ran again" and takes no second use. A
// refusal shows main's reason under the button. While the bots are paused
// the button is not drawn.
import { useState } from 'react';
import { isNotStartedCard } from '../../../shared/botRoutine';
import type { RoomCard } from '../../../shared/room';
import Button from '../ui/Button';

type T = (key: string, vars?: Record<string, string | number>) => string;

type RunResult = { ok: true } | { ok: false; code: string; message: string };

export interface RunAgainPort {
  routineOwner?: (action: 'run', botId: string, routineId: string, card: { workspaceId: string; cardId: string }) => Promise<RunResult>;
}

function factoryPort(): RunAgainPort | null {
  const f = (globalThis as { electronAPI?: { factory?: unknown } }).electronAPI?.factory;
  return f && typeof f === 'object' ? (f as RunAgainPort) : null;
}

export function RoutineRunAgain({ card, t, readOnly = false, port }: {
  card: RoomCard;
  t: T;
  /** The bots are paused: a used card still says so, nothing is run. */
  readOnly?: boolean;
  /** Tests: the factory bridge. */
  port?: RunAgainPort | null;
}): React.ReactElement | null {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!isNotStartedCard(card)) return null;
  if (card.state === 'resolved') {
    return <p data-routine-ran-again className="mt-1 text-[11px] text-[var(--text-muted)]">{t('room.routine.ranAgain')}</p>;
  }
  const botId = card.refs?.botId;
  const routineId = card.refs?.routineId;
  const bridge = port === undefined ? factoryPort() : port;
  if (readOnly || !botId || !routineId || !bridge?.routineOwner) return null;
  const run = async () => {
    if (busy || !bridge.routineOwner) return;
    setBusy(true);
    setError(null);
    try {
      const r = await bridge.routineOwner('run', botId, routineId, { workspaceId: card.workspaceId, cardId: card.id });
      // Done: main resolves the card and its push redraws this as "Ran again".
      if (!r.ok) setError(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-routine-run-again={card.id} className="mt-1.5 flex flex-col gap-1">
      <div className="flex items-center">
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run()} data-testid="routine-run-again">
          {t('room.routine.runAgain')}
        </Button>
      </div>
      {error && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}
