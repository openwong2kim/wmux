import { describe, expect, it } from 'vitest';
import { CodexProviderWaitScanner, type ProviderWait } from '../providerWait';

// Rows rebuilt from openai/codex rust-v0.174.0 (commit 2d42293), trimmed as
// the detector feeds them: the header from codex-rs/core/src/responses_retry.rs,
// the "└" details row from codex-rs/tui/src/status_indicator_widget.rs, and
// the capacity text from codex-rs/protocol/src/error.rs. No Codex snapshot
// shows this row, so these are built from the source, not captured.
const CAPACITY = 'Selected model is at capacity. Please try a different model.';
const reconnect = (n: number, elapsed = '4m 58s') => `• Reconnecting... ${n}/5 (${elapsed} • esc to interrupt)`;

function feedAll(scanner: CodexProviderWaitScanner, rows: string[]): Array<ProviderWait | null> {
  const changes: Array<ProviderWait | null> = [];
  for (const row of rows) {
    const hit = scanner.feed(row);
    if (hit) changes.push(hit.wait);
  }
  return changes;
}

describe('CodexProviderWaitScanner', () => {
  it('reads the retry row and its capacity reason', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, [reconnect(2), `└ ${CAPACITY}`]);
    expect(s.state).toEqual({ provider: 'codex', retry: 2, maxRetries: 5, reason: 'capacity', message: CAPACITY });
  });

  it('stays waiting while the row repaints its timer, and counts the next try', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, [reconnect(2), `└ ${CAPACITY}`]);
    expect(feedAll(s, [reconnect(2, '4m 59s'), `└ ${CAPACITY}`, reconnect(2, '5m 00s'), `└ ${CAPACITY}`])).toEqual([]);
    const next = feedAll(s, [reconnect(3, '0s'), `└ ${CAPACITY}`]);
    expect(next).toEqual([{ provider: 'codex', retry: 3, maxRetries: 5, reason: 'capacity', message: CAPACITY }]);
  });

  it('clears once Codex shows another status row', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, [reconnect(2), `└ ${CAPACITY}`]);
    expect(feedAll(s, ['• Working (5m 03s • esc to interrupt)'])).toEqual([null]);
    expect(s.state).toBeNull();
  });

  it('clears when the turn ends in an error cell', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, [reconnect(5), `└ ${CAPACITY}`]);
    expect(feedAll(s, [`■ ${CAPACITY}`])).toEqual([null]);
  });

  it('reads a network wait, and another reason as other', () => {
    const net = new CodexProviderWaitScanner();
    feedAll(net, ['• Reconnecting... waiting for network (12s • esc to interrupt)']);
    expect(net.state).toEqual({ provider: 'codex', reason: 'network' });
    const other = new CodexProviderWaitScanner();
    feedAll(other, [reconnect(2), '└ Something unexpected happened']);
    expect(other.state?.reason).toBe('other');
  });

  it('reads the HTTP 429 "Server is busy" header as capacity, and clears on Working', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, ['• Server is busy, reconnecting 2/5 (31s • esc to interrupt)', '└ stream disconnected before completion: 429']);
    expect(s.state).toMatchObject({ retry: 2, maxRetries: 5, reason: 'capacity' });
    expect(feedAll(s, ['• Server is busy, reconnecting 2/5 (32s • esc to interrupt)', '└ stream disconnected before completion: 429'])).toEqual([]);
    expect(feedAll(s, ['• Working (40s • esc to interrupt)'])).toEqual([null]);
  });

  it('keeps a network wait\'s details through timer repaints, and does not carry a retry\'s into it', () => {
    const s = new CodexProviderWaitScanner();
    const net = '• Reconnecting... waiting for network (12s • esc to interrupt)';
    feedAll(s, [net, '└ error sending request']);
    expect(feedAll(s, [net.replace('12s', '13s'), '└ error sending request'])).toEqual([]);
    const fresh = new CodexProviderWaitScanner();
    feedAll(fresh, [reconnect(2), `└ ${CAPACITY}`, net]);
    expect(fresh.state).toEqual({ provider: 'codex', reason: 'network' });
  });

  it('ignores the capacity sentence and transcript rows outside the retry row', () => {
    const s = new CodexProviderWaitScanner();
    expect(feedAll(s, [
      `+ const message = "${CAPACITY}";`,
      `└ ${CAPACITY}`,
      '• Ran npm test (12s)',
      'Reconnecting... 2/5',
    ])).toEqual([]);
    expect(s.state).toBeNull();
  });

  it('forgets the wait on reset', () => {
    const s = new CodexProviderWaitScanner();
    feedAll(s, [reconnect(2), `└ ${CAPACITY}`]);
    s.reset();
    expect(s.state).toBeNull();
    expect(feedAll(s, ['• Working (1s • esc to interrupt)'])).toEqual([]);
  });
});
