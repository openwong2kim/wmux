/**
 * A session pipe's hold on its PTY's reads (SessionPipe.onHoldChange), under
 * a reason of the pipe's own: `viewer:<token>`.
 *
 * A pipe that was replaced (a reattach) can still see its socket drain or its
 * deadline fire. With its own reason, that late release drops only its own
 * hold, never the hold of the pipe that replaced it, and its hold, taken or
 * dropped, never strands the PTY: `isCurrent` keeps a replaced pipe from
 * taking a new one, and a release is always allowed.
 *
 * What this protects is the daemon: its socket queue to main and the reads
 * that fill it. main forwards what it reads to the renderer without waiting,
 * so a slow renderer is not held back by this.
 */
import crypto from 'node:crypto';
import type { TerminalPty } from '../shared/terminalPty';

export function bindViewerHold(
  pipe: { onHoldChange?: (held: boolean) => void },
  pty: () => Pick<TerminalPty, 'hold' | 'release'> | undefined,
  isCurrent: () => boolean,
): string {
  const reason = `viewer:${crypto.randomUUID()}`;
  pipe.onHoldChange = (held) => {
    const target = pty();
    if (!target) return;
    if (held && isCurrent()) target.hold?.(reason);
    else target.release?.(reason);
  };
  return reason;
}
