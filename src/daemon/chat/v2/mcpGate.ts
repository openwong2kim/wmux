// Holds the first message to a resumed agent until its MCP servers are up.
// Claude and Codex both take a message while their servers still connect, and
// answer it without those servers' tools; a chat that was resumed because it
// had been idle sends its message right behind the start, so it would lose the
// tools it had, and a request with other tools also misses the prompt cache.
import { CHATV2_MCP_WAIT_MS } from '../../../shared/chatv2/limits';

export class McpGate {
  private wait: Promise<void> = Promise.resolve();
  private release: (() => void) | null = null;
  private drop: (() => void) | null = null;
  private late = false;

  constructor(private readonly waitMs = CHATV2_MCP_WAIT_MS) {}

  /** A server was still not up when the wait ran out: another stop would cost the next message the same again. */
  get ranOut(): boolean {
    return this.late;
  }

  get isClosed(): boolean {
    return this.release !== null;
  }

  /** Hold messages until `open()`, or until the wait runs out. */
  close(): void {
    if (this.release) return;
    this.wait = new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.late = true; this.open(); }, this.waitMs);
      timer.unref?.();
      this.release = () => { clearTimeout(timer); resolve(); };
    });
  }

  open(): void {
    const release = this.release;
    this.release = null;
    release?.();
  }

  /** Resolves when a message may go out; rejects when `stop()` came first. */
  async pass(): Promise<void> {
    if (!this.release) return;
    const stopped = new Promise<never>((_resolve, reject) => {
      this.drop = () => reject(new Error('it was stopped before the agent got it.'));
    });
    try {
      await Promise.race([this.wait, stopped]);
    } finally {
      this.drop = null;
    }
  }

  /** Stop the message that is held. False when none is. */
  stop(): boolean {
    const drop = this.drop;
    this.drop = null;
    drop?.();
    return drop !== null;
  }
}
