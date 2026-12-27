// The browser side of compressed pane frames: inflating is asynchronous, the
// order of the frames is not.

import { describe, expect, it, vi } from 'vitest';
import { canInflateFrames, createFrameOrder } from '../paneStreamFrames';
import { encodeStreamFrame } from '../../../daemon/web/paneStreamSender';

const big = (tag: string): Buffer => Buffer.from(`${tag} ${'compiled ok '.repeat(500)}`);
const deflated = (b: Buffer): Uint8Array => {
  const frame = encodeStreamFrame('data', b, true);
  expect(frame.event).toBe('zdata');
  return new Uint8Array(Buffer.from(frame.data, 'base64'));
};

describe('createFrameOrder', () => {
  it('handles a plain frame at once while nothing is being inflated', () => {
    const order = createFrameOrder(() => undefined);
    const seen: string[] = [];
    order.run(() => seen.push('a'));
    expect(seen).toEqual(['a']);
  });

  it('keeps every frame in its turn around the compressed ones, then is immediate again', async () => {
    expect(canInflateFrames()).toBe(true);
    const order = createFrameOrder((e) => { throw e; });
    const seen: string[] = [];
    const take = (bytes: Uint8Array): void => { seen.push(Buffer.from(bytes).toString().split(' ')[0]); };
    order.inflate(deflated(big('1')), take);
    order.run(() => seen.push('2'));
    order.inflate(deflated(big('3')), take);
    order.inflate(deflated(big('4')), take);
    order.run(() => seen.push('5'));
    expect(seen).toEqual([]);
    await vi.waitFor(() => expect(seen).toEqual(['1', '2', '3', '4', '5']), { timeout: 5_000 });
    await vi.waitFor(() => {
      const before = seen.length;
      order.run(() => seen.push('now'));
      expect(seen.length).toBe(before + 1);
    }, { timeout: 5_000 });
  });

  it('gives back exactly the bytes', async () => {
    const order = createFrameOrder((e) => { throw e; });
    const bytes = Buffer.concat([big('x'), Buffer.from([0, 255, 27, 0xed, 0x95])]);
    let out: Uint8Array | null = null;
    order.inflate(deflated(bytes), (b) => { out = b; });
    await vi.waitFor(() => expect(out).not.toBeNull(), { timeout: 5_000 });
    expect(Buffer.from(out!).equals(bytes)).toBe(true);
  });

  it('reports a frame that does not inflate, and goes on', async () => {
    const errors: unknown[] = [];
    const order = createFrameOrder((e) => errors.push(e));
    const seen: string[] = [];
    order.inflate(new Uint8Array([1, 2, 3, 4, 5]), () => seen.push('never'));
    order.run(() => seen.push('after'));
    await vi.waitFor(() => expect(seen).toEqual(['after']), { timeout: 5_000 });
    expect(errors).toHaveLength(1);
  });
});
