/**
 * An ended session's last output goes ahead of its exit line: what the daemon
 * still sends of it is read first (DaemonClient.drainSessionPipe), then the
 * death is finished. A death that is overtaken, because the session was
 * restarted under the same id or its handler goes away, is finished at once,
 * so it never runs against what replaced it.
 */
export class SessionDeathDrain<T extends { sessionId: string }> {
  private readonly pending = new Map<string, T>();

  constructor(
    /** Resolves once the session's pipe has nothing more, or its time is up. */
    private readonly drain: (sessionId: string) => Promise<void>,
    private readonly finish: (death: T) => void,
  ) {}

  died(death: T): void {
    this.settle(death.sessionId);
    this.pending.set(death.sessionId, death);
    const done = (): void => { if (this.pending.get(death.sessionId) === death) this.settle(death.sessionId); };
    void this.drain(death.sessionId).then(done, done);
  }

  /** Finish the session's death now, if one is waiting. */
  settle(sessionId: string): void {
    const death = this.pending.get(sessionId);
    if (!death) return;
    this.pending.delete(sessionId);
    this.finish(death);
  }

  settleAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id);
  }
}
