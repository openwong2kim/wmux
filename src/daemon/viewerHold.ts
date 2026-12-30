/**
 * A session pipe's hold on its PTY's reads (SessionPipe.onHoldChange), under
 * a reason of the pipe's own: `viewer:<token>`.
 *
 * A pipe that was replaced (a reattach) can still see its socket drain or its
 * deadline fire. With its own reason, that late release drops only its own
 * hold, never the hold of the pipe that replaced it, and its hold, taken or
 * dropped, never strands the PTY: `isCurrent` keeps a replaced pipe from
 * taking a new one, and a release is always allowed. The pipe counts a hold
 * only when the PTY took it.
 *
 * What it bounds directly is the daemon: its socket queue to main and the
 * reads that fill it. main stops reading a pane whose renderer lags
 * (main/ipc/handlers/rendererOutputFlow.ts), so a slow renderer fills that
 * queue too and is held back by the same hold.
 */
import crypto from 'node:crypto';
import type { TerminalPty } from '../shared/terminalPty';

export function bindViewerHold(
  pipe: { onHoldChange?: (held: boolean) => boolean },
  pty: () => Pick<TerminalPty, 'hold' | 'release' | 'outputHeld'> | undefined,
  isCurrent: () => boolean,
): string {
  const reason = `viewer:${crypto.randomUUID()}`;
  pipe.onHoldChange = (held) => {
    const target = pty();
    if (!target?.hold || !target.release) return false;
    if (held && isCurrent()) {
      target.hold(reason);
      if (target.outputHeld === true) return true;
      // An ended PTY takes no hold. One whose output is being left for a move keeps the
      // reason for when the move is called off, but the pipe, told false, would never
      // drop it: so it goes here, and the pipe asks again with the next output.
    }
    target.release(reason);
    return false;
  };
  return reason;
}
