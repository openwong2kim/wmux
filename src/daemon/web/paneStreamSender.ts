/**
 * Live pane output on its way to one phone, browser or remote-PC viewer
 * (`GET /api/stream`): batched, and compressed for a viewer that asked for it.
 *
 * Batching. A frame per PTY read cost a packet and an SSE envelope each, up to
 * a few hundred a second under a streaming agent. The first output after a
 * quiet STREAM_BATCH_MS still goes out at once, so a keystroke's echo waits for
 * nothing; what follows within that time goes out together. While the viewer's
 * link is behind, output gathers here instead of in the socket, and goes out in
 * full batches as the link takes them.
 *
 * Compression. Terminal output is base64 in an SSE frame, a third larger than
 * it was, and compresses three- to sevenfold. A viewer that sent `z=1` gets
 * batches of STREAM_COMPRESS_MIN_BYTES or more as `zdata`: base64 of a raw
 * deflate stream. Any other viewer gets `data` exactly as before.
 *
 * Every batch is compressed ALONE, with no dictionary carried over. The length
 * of a compressed message says how much its content repeats, and a pane prints
 * both secrets and text someone else chose (a web page, an issue, a file). One
 * running dictionary would keep a printed token in reach of every later guess,
 * and somebody who can see the encrypted traffic's sizes and feed text to the
 * pane could work it out piece by piece (the CRIME and BREACH attacks). Alone,
 * a batch says something only about text printed within the same few
 * milliseconds. Short frames, which is what typing, prompts and small redraws
 * are, are not compressed at all. It costs nothing measurable: a 1.1 MB
 * coloured diff comes to 0.37 of its size this way and to 0.38 as one gzipped
 * SSE stream. What is left is a batch that holds both the secret and the
 * guess, over and over; a viewer that wants none of that leaves `z` out.
 */
import zlib from 'node:zlib';
import type { ServerResponse } from 'node:http';

/** How long output that follows other output gathers before it goes out. Under
 *  one frame at 60 Hz, and below what a phone's own link adds. */
export const STREAM_BATCH_MS = 12;
/** The most raw output in one frame. */
export const STREAM_BATCH_MAX_BYTES = 64 * 1024;
/** Smaller batches go out uncompressed (see above). */
export const STREAM_COMPRESS_MIN_BYTES = 1024;
/** With this much still queued for the viewer's link, output gathers here until it drains. */
const STREAM_BUSY_BYTES = 64 * 1024;
/** Level 1: 145 to 600 MB/s of terminal output on the daemon's one thread, and
 *  within a few percent of level 6's size. */
const DEFLATE_LEVEL = 1;

/** One frame's event and data: `<event>` with the bytes, or `z<event>` with them deflated. */
export function encodeStreamFrame(event: 'data' | 'snapshot', bytes: Buffer, compress: boolean): { event: string; data: string } {
  if (compress && bytes.length >= STREAM_COMPRESS_MIN_BYTES) {
    const deflated = zlib.deflateRawSync(bytes, { level: DEFLATE_LEVEL });
    if (deflated.length < bytes.length) return { event: `z${event}`, data: deflated.toString('base64') };
  }
  return { event, data: bytes.toString('base64') };
}

export class PaneStreamSender {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waitingForDrain = false;
  private lastSentAt = -Infinity;
  private readonly onDrain = (): void => {
    this.waitingForDrain = false;
    this.send(false);
  };

  constructor(
    private readonly res: Pick<ServerResponse, 'writableLength' | 'once' | 'removeListener'>,
    /** Writes one SSE frame. A throw means the viewer is gone; the response's `close` cleans up. */
    private readonly write: (event: string, data: string) => void,
    private readonly compress: boolean,
    /** A frame could not be made: this stream has a hole and must end. Sending
     *  runs from a timer and from `drain`, where a throw would end the daemon. */
    private readonly failed: (err: unknown) => void,
  ) {}

  /** Bytes the viewer's link has not taken yet: queued on the response, or
   *  gathered here (as base64 where they will go out so). */
  get queuedBytes(): number {
    return this.res.writableLength + (this.compress ? this.pendingBytes : Math.ceil(this.pendingBytes * 4 / 3));
  }

  push(data: Buffer): void {
    if (data.length === 0) return;
    this.pending.push(data);
    this.pendingBytes += data.length;
    if (this.waitingForDrain) return;
    const since = performance.now() - this.lastSentAt;
    if (since >= STREAM_BATCH_MS || this.pendingBytes >= STREAM_BATCH_MAX_BYTES) this.send(false);
    else this.timer ??= setTimeout(() => { this.timer = null; this.send(false); }, STREAM_BATCH_MS - since);
  }

  /** Send everything gathered now: a frame that must come after it follows. */
  flush(): void {
    this.send(true);
  }

  /** Forget what is gathered (the viewer is repainted from the ring, or gone). */
  drop(): void {
    this.pending = [];
    this.pendingBytes = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.waitingForDrain) this.res.removeListener('drain', this.onDrain);
    this.waitingForDrain = false;
  }

  private send(all: boolean): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pendingBytes === 0) return;
    const bytes = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);
    let at = 0;
    while (at < bytes.length && (all || this.res.writableLength <= STREAM_BUSY_BYTES)) {
      const batch = bytes.subarray(at, at + STREAM_BATCH_MAX_BYTES);
      at += batch.length;
      let frame: ReturnType<typeof encodeStreamFrame>;
      try {
        frame = encodeStreamFrame('data', batch, this.compress);
      } catch (err) {
        this.drop();
        this.failed(err);
        return;
      }
      try {
        this.write(frame.event, frame.data);
      } catch {
        this.drop(); // the viewer is gone
        return;
      }
    }
    this.lastSentAt = performance.now();
    this.pendingBytes = bytes.length - at;
    this.pending = this.pendingBytes > 0 ? [bytes.subarray(at)] : [];
    if (this.pendingBytes > 0 && !this.waitingForDrain) {
      this.waitingForDrain = true;
      this.res.once('drain', this.onDrain);
    }
  }
}
