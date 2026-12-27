// Live pane output to a viewer: the first after quiet at once, the rest in
// batches, nothing lost or reordered, compressed only for a viewer that asked.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import {
  PaneStreamSender, STREAM_BATCH_MAX_BYTES, STREAM_BATCH_MS, STREAM_COMPRESS_MIN_BYTES, encodeStreamFrame,
} from '../paneStreamSender';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const bytesOf = (f: { event: string; data: string }): Buffer => {
  const raw = Buffer.from(f.data, 'base64');
  return f.event.startsWith('z') ? zlib.inflateRawSync(raw) : raw;
};

function setup(compress = false) {
  const res = Object.assign(new EventEmitter(), { writableLength: 0 });
  const frames: Array<{ event: string; data: string }> = [];
  const failures: unknown[] = [];
  let onWrite: () => void = () => undefined;
  const sender = new PaneStreamSender(res as never, (event, data) => { onWrite(); frames.push({ event, data }); }, compress, (err) => { failures.push(err); });
  return { res, frames, sender, failures, text: () => Buffer.concat(frames.map(bytesOf)).toString(), failWith: (fn: () => void) => { onWrite = fn; } };
}

describe('PaneStreamSender', () => {
  it('sends the first output after quiet at once, and what follows closely as one batch', () => {
    const { frames, sender } = setup();
    sender.push(Buffer.from('a'));
    expect(frames).toEqual([{ event: 'data', data: Buffer.from('a').toString('base64') }]);
    sender.push(Buffer.from('b'));
    sender.push(Buffer.from('c'));
    expect(frames).toHaveLength(1);
    vi.advanceTimersByTime(STREAM_BATCH_MS);
    expect(frames.map((f) => bytesOf(f).toString())).toEqual(['a', 'bc']);
    vi.advanceTimersByTime(STREAM_BATCH_MS);
    sender.push(Buffer.from('d'));
    expect(frames.map((f) => bytesOf(f).toString())).toEqual(['a', 'bc', 'd']);
  });

  it('a frame that cannot be made ends this stream, from the timer too, and throws nowhere', () => {
    const { frames, sender, failures } = setup(true);
    sender.push(Buffer.from('a'));
    const deflate = vi.spyOn(zlib, 'deflateRawSync').mockImplementation(() => { throw new Error('no memory'); });
    try {
      sender.push(Buffer.alloc(STREAM_COMPRESS_MIN_BYTES, 'x'));
      vi.advanceTimersByTime(STREAM_BATCH_MS);
    } finally {
      deflate.mockRestore();
    }
    expect(failures).toHaveLength(1);
    expect(frames).toHaveLength(1);
    expect(sender.queuedBytes).toBe(0);
  });

  it('does not wait for the batch time once a batch is full', () => {
    const { frames, sender } = setup();
    sender.push(Buffer.from('a'));
    sender.push(Buffer.alloc(STREAM_BATCH_MAX_BYTES, 'x'));
    expect(frames).toHaveLength(2);
    expect(bytesOf(frames[1])).toHaveLength(STREAM_BATCH_MAX_BYTES);
  });

  it('gathers while the link is behind and goes on, in order, when it drains', () => {
    const { res, sender, frames, text } = setup();
    sender.push(Buffer.from('0;'));
    res.writableLength = 1024 * 1024;
    let expected = '0;';
    for (let i = 1; i < 3000; i++) {
      const line = `${i};${'y'.repeat(60)}`;
      expected += line;
      sender.push(Buffer.from(line));
    }
    vi.advanceTimersByTime(1000);
    expect(frames).toHaveLength(1);
    expect(sender.queuedBytes).toBe(1024 * 1024 + Math.ceil((expected.length - 2) * 4 / 3));
    res.writableLength = 0;
    res.emit('drain');
    expect(text()).toBe(expected);
    expect(frames.slice(1).every((f) => bytesOf(f).length <= STREAM_BATCH_MAX_BYTES)).toBe(true);
    expect(res.listenerCount('drain')).toBe(0);
  });

  it('flush sends everything, even to a link that is behind; drop forgets it and its timer', () => {
    const { res, sender, text, frames } = setup();
    sender.push(Buffer.from('a'));
    res.writableLength = 1024 * 1024;
    sender.push(Buffer.from('b'));
    vi.advanceTimersByTime(STREAM_BATCH_MS);
    expect(res.listenerCount('drain')).toBe(1);
    sender.flush();
    expect(text()).toBe('ab');
    sender.push(Buffer.from('c'));
    sender.drop();
    expect(res.listenerCount('drain')).toBe(0);
    vi.advanceTimersByTime(1000);
    res.emit('drain');
    expect(frames).toHaveLength(2);
  });

  it('a viewer that is gone ends it quietly', () => {
    const { sender, failWith } = setup();
    failWith(() => { throw new Error('closed'); });
    expect(() => sender.push(Buffer.from('a'))).not.toThrow();
    expect(sender.queuedBytes).toBe(0);
  });

  it('compresses only large batches, each complete on its own, and only when asked', () => {
    const { frames, sender, text } = setup(true);
    const line = `${'build ok src/file.ts '.repeat(200)}\r\n`;
    sender.push(Buffer.from('$ '));
    sender.push(Buffer.from(line));
    vi.advanceTimersByTime(STREAM_BATCH_MS);
    sender.push(Buffer.from(line));
    vi.advanceTimersByTime(STREAM_BATCH_MS);
    expect(frames.map((f) => f.event)).toEqual(['data', 'zdata', 'zdata']);
    // The same text compresses to the same bytes: nothing of the first batch
    // helped the second, so a frame's length says nothing about earlier output.
    expect(frames[2].data).toBe(frames[1].data);
    expect(text()).toBe(`$ ${line}${line}`);

    const plain = setup(false);
    plain.sender.push(Buffer.from(line));
    expect(plain.frames[0].event).toBe('data');
  });

  it('leaves short frames, and bytes that do not shrink, uncompressed', () => {
    expect(encodeStreamFrame('data', Buffer.alloc(STREAM_COMPRESS_MIN_BYTES - 1, 'a'), true).event).toBe('data');
    expect(encodeStreamFrame('snapshot', Buffer.alloc(STREAM_COMPRESS_MIN_BYTES, 'a'), true).event).toBe('zsnapshot');
    let seed = 1;
    const noise = Buffer.from(Array.from({ length: 4096 }, () => (seed = (seed * 48271) % 2147483647) & 0xff));
    expect(encodeStreamFrame('data', noise, true)).toEqual({ event: 'data', data: noise.toString('base64') });
  });
});
