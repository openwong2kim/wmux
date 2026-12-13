// A Codex pane waiting on its provider: Codex's own retry row, read off the
// screen. Codex retries a turn the server rejected ("Selected model is at
// capacity") or a dropped stream by itself, for as long as the server asks
// (minutes between tries), while its status row keeps a running timer, so
// the pane looks busy. This tells "waiting on the provider" apart from
// "working".
//
// Wording, from openai/codex at tag rust-v0.174.0 (commit 2d42293):
//   - the status header: "Reconnecting... {retry}/{max}"
//     (codex-rs/core/src/responses_retry.rs, codex-rs/core/src/compact.rs),
//     or "Reconnecting... waiting for network" (responses_retry.rs);
//   - the reason, on the details row under it ("  └ " prefix,
//     codex-rs/tui/src/status_indicator_widget.rs), is the error's text, e.g.
//     "Selected model is at capacity. Please try a different model."
//     (codex-rs/protocol/src/error.rs, ServerOverloaded, retried as the
//     server directs);
//   - the row reads "<header> (<elapsed> • esc to interrupt)".
// The row gives no time of the next try.

import { spinnerPattern } from './screenRules/spinner';

export interface ProviderWait {
  provider: 'codex';
  /** The try Codex is on, and how many it allows; absent while it waits for the network. */
  retry?: number;
  maxRetries?: number;
  /** Why, from the details row: capacity (the provider is overloaded), network, or other. */
  reason: 'capacity' | 'network' | 'other';
  /** The details row's text, clipped. */
  message?: string;
}

/** One pane's wait as main and the renderer hold it (`daemon.providerWait.list`, `session.providerWait`). */
export type PaneProviderWait = ProviderWait & { since: number; updatedAt: number };

const MESSAGE_MAX = 160;
// The header, after an optional activity glyph, and the timer that follows it.
// After an HTTP 429 the TUI shows "Server is busy, reconnecting {n}/{max}"
// instead (codex-rs/tui/src/chatwidget/protocol.rs).
const RECONNECT_ROW = /^(?:\S\s+)?(?:Reconnecting\.\.\.|(Server is busy), reconnecting)\s+(?:(\d+)\/(\d+)|waiting for network)\s+\(\d/;
// Any other live status row (a header, its timer and the interrupt hint):
// Codex is working again. The hint keeps transcript rows out.
const STATUS_ROW = spinnerPattern('codex.wait.running');
const DETAILS_ROW = /^└\s*(.+)$/;
// The turn's error cell: the retries are over and the turn ended.
const ERROR_CELL = /^■\s/;
const CAPACITY = /\bat capacity\b|\bhigh (?:load|demand)\b|\bcapacity (?:is )?unavailable\b|\boverloaded\b/i;
const NETWORK = /\bnetwork\b|\bstream disconnected\b|\bconnection\b|\btimed out\b/i;

function reasonOf(text: string): ProviderWait['reason'] {
  if (CAPACITY.test(text)) return 'capacity';
  if (NETWORK.test(text)) return 'network';
  return 'other';
}

function sameWait(a: ProviderWait | null, b: ProviderWait | null): boolean {
  return a === b || (!!a && !!b && a.retry === b.retry && a.maxRetries === b.maxRetries
    && a.reason === b.reason && a.message === b.message);
}

/**
 * Fed a Codex pane's screen rows, trimmed and without escapes. Returns the
 * new state when it changes: a wait, or null once Codex shows another status
 * row or ends the turn. A repaint of the same row (its timer ticks every
 * second) changes nothing.
 */
export class CodexProviderWaitScanner {
  private current: ProviderWait | null = null;
  /** A reconnect row was just seen: the next row may be its details. */
  private awaitingDetails = false;
  /** The last reconnect header was the HTTP 429 "Server is busy" form. */
  private busyHeader = false;

  get state(): ProviderWait | null { return this.current; }

  feed(line: string): { wait: ProviderWait | null } | null {
    const row = RECONNECT_ROW.exec(line);
    if (row) {
      this.awaitingDetails = true;
      this.busyHeader = !!row[1];
      const keep = this.current?.message ? { message: this.current.message } : {};
      const next: ProviderWait = row[2]
        ? { provider: 'codex', retry: Number(row[2]), maxRetries: Number(row[3]),
          reason: row[1] ? 'capacity' : this.current?.reason ?? 'other', ...keep }
        // A repaint of the same network wait keeps its details; a numbered retry's do not carry over.
        : { provider: 'codex', reason: 'network', ...(this.current && this.current.retry === undefined ? keep : {}) };
      return this.set(next);
    }
    if (this.awaitingDetails) {
      this.awaitingDetails = false;
      const details = DETAILS_ROW.exec(line);
      if (details && this.current) {
        const message = details[1].slice(0, MESSAGE_MAX);
        // A "Server is busy" header already says capacity, whatever the details add.
        const reason = this.current.retry === undefined ? 'network' : this.busyHeader ? 'capacity' : reasonOf(message);
        return this.set({ ...this.current, message, reason });
      }
    }
    if (this.current && (ERROR_CELL.test(line) || STATUS_ROW.test(line))) return this.set(null);
    return null;
  }

  /** Forget the wait without reporting it (the pane's agent is gone). */
  reset(): void {
    this.current = null;
    this.awaitingDetails = false;
    this.busyHeader = false;
  }

  private set(next: ProviderWait | null): { wait: ProviderWait | null } | null {
    if (sameWait(this.current, next)) return null;
    this.current = next;
    return { wait: next };
  }
}
