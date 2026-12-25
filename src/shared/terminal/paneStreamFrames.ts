/**
 * Compressed frames of the pane stream (`GET /api/stream`), on the reading side
 * in a browser. docs/phone-client-contract.md has the wire; the writer is
 * daemon/web/paneStreamSender.ts.
 *
 * A client that can inflate asks for them with `z=1`. The daemon then sends its
 * larger frames as `zdata` / `zsnapshot`, whose data is base64 of a raw deflate
 * stream, each complete on its own. Everything else stays as it was, and a
 * daemon that does not know `z` never sends one.
 */

/** Appended to the stream's URL by a client that reads compressed frames. */
export const PANE_STREAM_COMPRESS_QUERY = '&z=1';

/** After this many frames of one pane that did not inflate, its stream is opened without `z`. */
export const PANE_STREAM_UNREADABLE_LIMIT = 2;

/** Whether this browser inflates raw deflate (Safari 16.4, Chrome 103, Firefox 113). */
export function canInflateFrames(): boolean {
  try {
    return typeof DecompressionStream === 'function' && new DecompressionStream('deflate-raw') !== null;
  } catch {
    return false; // the format is not known here
  }
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  // Both reject with the reader below, which reports it.
  writer.write(bytes as Uint8Array<ArrayBuffer>).catch(() => undefined);
  writer.close().catch(() => undefined);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export interface FrameOrder {
  /** Handle a frame that needs no inflating: now, or after the compressed ones before it. */
  run: (handle: () => void) => void;
  /** Inflate a frame, then handle it in its turn. */
  inflate: (compressed: Uint8Array, handle: (bytes: Uint8Array) => void) => void;
}

/**
 * Keeps one stream's frames in order. A browser inflates asynchronously, so a
 * plain frame that follows a compressed one waits for it. With nothing being
 * inflated a frame is handled at once, in the event that brought it: typing
 * waits for nothing.
 */
export function createFrameOrder(onError: (err: unknown) => void): FrameOrder {
  let tail: Promise<void> | null = null;
  const after = (step: () => void | Promise<void>): void => {
    const next: Promise<void> = (tail ?? Promise.resolve()).then(step).catch(onError).then(() => {
      if (tail === next) tail = null;
    });
    tail = next;
  };
  return {
    run(handle) {
      if (tail) after(handle);
      else handle();
    },
    inflate(compressed, handle) {
      const inflated = inflateRaw(compressed);
      // Reported in its turn, not as an unhandled rejection before it.
      inflated.catch(() => undefined);
      after(async () => { handle(await inflated); });
    },
  };
}
