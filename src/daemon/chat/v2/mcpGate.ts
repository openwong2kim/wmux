// Holds the first message to a resumed agent until its MCP servers are up.
// Claude and Codex both take a message while their servers still connect, and
// answer it without those servers' tools; a chat that was resumed because it
// had been idle sends its message right behind the start, so it would lose the
// tools it had, and a request with other tools also misses the prompt cache.
// An agent started for a new conversation holds nothing back; it is only timed,
// since one with slow servers should not be stopped for being idle.
import { CHATV2_MCP_WAIT_MS } from '../../../shared/chatv2/limits';

export class McpGate {
  private wait: Promise<void> = Promise.resolve();
  private release: (() => void) | null = null;
  private holds = false;
  private drop: (() => void) | null = null;
  private late = false;

  constructor(private readonly waitMs = CHATV2_MCP_WAIT_MS) {}

  /** No server is still starting, and none was when the wait ran out: the next message after a stop would lose its tools. */
  get upInTime(): boolean {
    return !this.release && !this.late;
  }

  /** The servers are still starting, and the wait has not run out. */
  get isClosed(): boolean {
    return this.release !== null;
  }

  /** The servers are starting: until `open()`, or until the wait runs out, messages are held (unless `hold` is false). */
  close(hold = true): void {
    if (this.release) return;
    this.holds = hold;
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

  /** Null when a message may go out now; else resolves when it may, and rejects when `stop()` came first. */
  pass(): Promise<void> | null {
    return this.release && this.holds ? this.held() : null;
  }

  private async held(): Promise<void> {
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
