// A session pipe holds its PTY under a reason of its own, so a pipe that was
// replaced cannot release, take or strand the hold of the pipe after it.

import { describe, it, expect } from 'vitest';
import { bindViewerHold } from '../viewerHold';

/** The PTY's side: a set of reasons, as RustPty keeps them. */
function fakePty(ended = false) {
  const reasons = new Set<string>();
  return {
    reasons,
    hold: (r: string) => { if (!ended) reasons.add(r); },
    release: (r: string) => { reasons.delete(r); },
    get outputHeld() { return reasons.size > 0; },
  };
}
type Pipe = { onHoldChange?: (held: boolean) => boolean };

describe('bindViewerHold', () => {
  it('holds and releases under the pipe\'s own reason', () => {
    const pty = fakePty();
    const pipe: Pipe = {};
    const reason = bindViewerHold(pipe, () => pty, () => true);
    expect(reason).toMatch(/^viewer:/);
    expect(pipe.onHoldChange?.(true)).toBe(true);
    expect([...pty.reasons]).toEqual([reason]);
    expect(pipe.onHoldChange?.(false)).toBe(false);
    expect(pty.reasons.size).toBe(0);
  });

  it('a replaced pipe\'s late release (its drain or deadline) leaves the new pipe\'s hold', () => {
    const pty = fakePty();
    let current: object | null = null;
    const old: Pipe = {};
    const next: Pipe = {};
    current = old;
    bindViewerHold(old, () => pty, () => current === old);
    old.onHoldChange?.(true);
    current = next;
    const nextReason = bindViewerHold(next, () => pty, () => current === next);
    next.onHoldChange?.(true);
    old.onHoldChange?.(false);
    expect([...pty.reasons]).toEqual([nextReason]);
  });

  it('a replaced pipe takes no new hold, and still releases its old one', () => {
    const pty = fakePty();
    let isCurrent = true;
    const pipe: Pipe = {};
    bindViewerHold(pipe, () => pty, () => isCurrent);
    pipe.onHoldChange?.(true);
    isCurrent = false;
    pipe.onHoldChange?.(false);
    expect(pipe.onHoldChange?.(true)).toBe(false);
    expect(pty.reasons.size).toBe(0);
  });

  it('follows the PTY a respawn put in place, and does nothing without one', () => {
    const first = fakePty();
    const second = fakePty();
    let pty: ReturnType<typeof fakePty> | undefined = first;
    const pipe: Pipe = {};
    bindViewerHold(pipe, () => pty, () => true);
    pipe.onHoldChange?.(true);
    pty = second;
    pipe.onHoldChange?.(false);
    pipe.onHoldChange?.(true);
    expect(second.reasons.size).toBe(1);
    pty = undefined;
    expect(pipe.onHoldChange?.(true)).toBe(false);
    expect(() => pipe.onHoldChange?.(false)).not.toThrow();
  });

  it('reports a hold an ended PTY did not take, so the pipe does not count it', () => {
    const pipe: Pipe = {};
    bindViewerHold(pipe, () => fakePty(true), () => true);
    expect(pipe.onHoldChange?.(true)).toBe(false);
  });

  it('leaves no reason behind on a PTY that records the hold but is not held by it', () => {
    const pty = fakePty();
    const leaving = { ...pty, outputHeld: false };
    const pipe: Pipe = {};
    bindViewerHold(pipe, () => leaving, () => true);
    expect(pipe.onHoldChange?.(true)).toBe(false);
    expect(pty.reasons.size).toBe(0);
  });
});
