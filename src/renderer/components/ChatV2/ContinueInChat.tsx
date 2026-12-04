import { useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ChatV2TerminalProcess } from '../../../shared/chatv2/ipc';
import { useT } from '../../hooks/useT';
import { focusPaneByPtyId } from '../../hooks/useNotificationListener';
import { useStore } from '../../stores';
import { ptyPaneTag } from '../../utils/paneNaming';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import { getChatV2Bridge } from './bridge';
import { setKnownBinding } from './controller';

type Phase = 'idle' | 'checking' | 'confirm' | 'moving';
interface PaneMove {
  phase: Phase;
  processes: ChatV2TerminalProcess[];
  /** Why the last check or move failed; '' for none. */
  error: string;
  /** The pane that holds the conversation when the last failure says so; '' for none. */
  holderPaneId: string;
  /** Started from the terminal projection (a TUI to stop), not from a handed-off chat. */
  fromProjection: boolean;
}

const IDLE: PaneMove = { phase: 'idle', processes: [], error: '', holderPaneId: '', fromProjection: false };
// Kept per pane above the views: stopping the TUI swaps the projection for
// another view, and the move (its dialog, a failure after the stop) must
// outlive that swap.
const moves = new Map<string, PaneMove>();
const listeners = new Set<() => void>();

function setMove(paneId: string, patch: Partial<PaneMove>): void {
  moves.set(paneId, { ...(moves.get(paneId) ?? IDLE), ...patch });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The pane's move into chat: its phase, and why it last failed. */
export function usePaneMove(paneId: string | undefined): PaneMove {
  return useSyncExternalStore(subscribe, () => (paneId ? moves.get(paneId) ?? IDLE : IDLE));
}

/**
 * Why the pane's last move failed. When another pane holds the conversation
 * and it is open in this window, names it (`#w1-2` in its workspace) and
 * offers to go to it; otherwise the daemon's own words.
 */
export function MoveError({ paneId, linkClassName }: { paneId: string; linkClassName?: string }) {
  const t = useT();
  const { error, holderPaneId } = usePaneMove(paneId);
  const holder = useStore(useShallow((s) => (holderPaneId ? ptyPaneTag(s.workspaces, holderPaneId) : null)));
  if (!error) return null;
  if (!holder) return <>{error}</>;
  return (
    <>
      {t('chat.heldByPane', { pane: holder.tag, workspace: holder.workspace })}{' '}
      <button type="button" className={linkClassName} onClick={(event) => {
        // The pane this notice sits in makes itself active on a click that reaches it.
        event.stopPropagation();
        focusPaneByPtyId(() => useStore.getState(), holderPaneId);
      }} data-continue-in-chat-holder>
        {t('chat.goToHolder')}
      </button>
    </>
  );
}

/**
 * "Continue in chat": the pane's terminal Claude (or a handed-off chat whose
 * TUI already exited) continues as a chat-v2 conversation with the same
 * session id. The daemon checks first and names what the stop would end; the
 * owner confirms; the daemon stops the TUI, proves it gone and starts the
 * chat. Nothing happens without the confirmation. The pane switches to the
 * chat view once the binding comes back. A failure shows through
 * `usePaneMove(paneId).error` in whichever view the pane then shows.
 */
export function ContinueInChat({ paneId, tombstone = false, className }: {
  paneId: string;
  /** The pane holds a handed-off chat whose TUI already exited: nothing is stopped. */
  tombstone?: boolean;
  className?: string;
}) {
  const t = useT();
  const { phase, processes } = usePaneMove(paneId);
  const setPhase = (next: Phase) => setMove(paneId, { phase: next });
  const bridge = getChatV2Bridge();
  const platform = window.electronAPI?.platform;
  if (!bridge || (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32')) return null;

  const check = async () => {
    setMove(paneId, { phase: 'checking', error: '', holderPaneId: '', fromProjection: !tombstone });
    const result = await bridge.call('fromTerminal', { paneId, preview: true }).catch(() => null);
    if (!result?.ok) {
      setMove(paneId, { phase: 'idle', error: result ? result.error.message : t('chat.continueInChatFailed'), holderPaneId: result?.error.holderPaneId ?? '' });
      return;
    }
    setMove(paneId, { phase: 'confirm', processes: result.processes ?? [] });
  };
  const move = async () => {
    setPhase('moving');
    const result = await bridge.call('fromTerminal', { paneId }).catch(() => null);
    if (result?.ok && result.binding) {
      setKnownBinding(paneId, result.binding);
      setPhase('idle');
      return;
    }
    const failed = result && !result.ok ? result.error : null;
    setMove(paneId, { phase: 'idle', error: failed ? failed.message : t('chat.continueInChatFailed'), holderPaneId: failed?.holderPaneId ?? '' });
    // The pane's record may have changed (a tombstone put back): ask again.
    void bridge.call('bindingForPane', { paneId }).then((answer) => { if (answer.ok) setKnownBinding(paneId, answer.binding); }, () => undefined);
  };

  return (
    <>
      <button
        type="button"
        className={className}
        title={t('chat.continueInChatHint')}
        disabled={phase !== 'idle'}
        onClick={() => void check()}
        data-chatv2-from-terminal
      >
        {phase === 'checking' ? t('chat.continueInChatChecking') : phase === 'moving' ? t('chat.continueInChatMoving') : t('chat.continueInChat')}
      </button>
      {(phase === 'confirm' || phase === 'moving') && (
        <Dialog onClose={() => { if (phase === 'confirm') setPhase('idle'); }} width={420} closeOnBackdrop={phase === 'confirm'} data-testid="continue-in-chat-confirm">
          <DialogHeader
            title={t('chat.continueInChatTitle')}
            description={t(tombstone ? 'chat.continueInChatTombstoneDescription' : 'chat.continueInChatDescription')}
          />
          {!tombstone && (
            <DialogBody>
              {processes.length > 0 ? (
                <>
                  <p className="text-[13px] text-[var(--text-main)]">{t('chat.continueInChatStops')}</p>
                  <ul className="mt-1 list-disc pl-5 text-[13px] text-[var(--text-main)]" data-continue-in-chat-processes>
                    {processes.map((p, i) => <li key={`${p.name}:${i}`}>{p.mcp ? t('chat.continueInChatMcp', { name: p.name }) : p.name}</li>)}
                  </ul>
                </>
              ) : (
                <p className="text-[13px] text-[var(--text-main)]">{t('chat.continueInChatNothingElse')}</p>
              )}
              <p className="mt-2 text-[11px] text-[var(--text-sub)]">{t('chat.continueInChatSurvivors')}</p>
            </DialogBody>
          )}
          <DialogFooter>
            <Button variant="secondary" size="sm" disabled={phase === 'moving'} onClick={() => setPhase('idle')} data-continue-in-chat-cancel>
              {t('common.cancel')}
            </Button>
            {/* In flight it is no longer the primary (DESIGN.md: one primary per surface). */}
            <Button variant={phase === 'moving' ? 'secondary' : 'primary'} size="sm" disabled={phase === 'moving'} onClick={() => void move()} data-continue-in-chat-confirm>
              {phase === 'moving' ? t('chat.continueInChatMoving') : t('chat.continueInChat')}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
