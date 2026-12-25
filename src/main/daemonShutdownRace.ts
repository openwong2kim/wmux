// Side-effect-free helper for racing daemon.shutdown against a budget.
//
// Phase A — A3 (before-quit) and A5 (session-end / WM_ENDSESSION) both need
// to send daemon.shutdown via the control RPC, wait up to a bounded time for
// the daemon to dump RingBuffers atomically, then fall back to the existing
// detach-only path if the daemon does not finish in time.
//
// The default timeout is calibrated by the T5 dynamic test (Task #15);
// callers pass a measured value. Until that measurement lands, callers pass
// the documented placeholder of 4 s for before-quit and 1 s for session-end.

export interface DaemonShutdownRaceResult {
  ok: boolean;
  /** Reason for the failure, if any. Useful for log breadcrumbs. */
  error?: string;
  /** B′ additive from the daemon's shutdown ack: false means the suspended
   *  state save failed (recovery degrades to periodic snapshots); undefined
   *  when a pre-B′ daemon doesn't report the field or the race failed. */
  stateSaved?: boolean;
  /** `daemon.handOver` on macOS and Linux: the same process goes on as the next daemon. */
  samePid?: true;
  /** The daemon said no and goes on as it was. Without it a failure is only a missing answer. */
  refused?: true;
  /** With `refused`: only for now, so it is worth asking again. */
  again?: true;
}

// Minimal client shape used here. Decouples this helper from DaemonClient so
// tests can pass a tiny stub instead of bootstrapping a real net pipe.
export interface DaemonShutdownClient {
  rpc: (
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ) => Promise<unknown>;
}

export async function raceDaemonShutdown(
  client: DaemonShutdownClient,
  timeoutMs: number,
  /** `daemon.handOver` is the same exit with the panes left for the next daemon; it may refuse. */
  method: 'daemon.shutdown' | 'daemon.handOver' = 'daemon.shutdown',
  params: Record<string, unknown> = {},
): Promise<DaemonShutdownRaceResult> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const ack = await Promise.race([
      client.rpc(method, params, { timeoutMs }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${method} race timeout (${timeoutMs}ms)`)),
          timeoutMs,
        );
      }),
    ]);
    const refusal = ack as { status?: unknown; reason?: unknown; again?: unknown } | null | undefined;
    if (refusal?.status === 'refused') return { ok: false, refused: true, ...(refusal.again === true ? { again: true as const } : {}), error: `refused: ${String(refusal.reason)}` };
    // Surface the B′ `stateSaved` additive when the daemon reports it —
    // only an explicit boolean passes through (pre-B′ daemons omit it).
    const reported = (ack as { stateSaved?: unknown } | null | undefined)?.stateSaved;
    return { ok: true, ...(typeof reported === 'boolean' ? { stateSaved: reported } : {}), ...((ack as { samePid?: unknown } | null | undefined)?.samePid === true ? { samePid: true as const } : {}) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // A daemon from before the call.
    return { ok: false, error, ...(error.includes('Unknown method') ? { refused: true as const } : {}) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
