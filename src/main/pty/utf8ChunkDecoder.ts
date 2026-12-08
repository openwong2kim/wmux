/**
 * A streaming UTF-8 decoder for pty output that splits text into frames exactly
 * as Node's StringDecoder does, decoding with TextDecoder (about 3.5x faster on
 * TUI output, 4x on CJK).
 *
 * TextDecoder in stream mode alone would decode the same joined text, but on
 * invalid input it can emit U+FFFD one chunk earlier than StringDecoder: it
 * knows `ED A0` can never complete, where StringDecoder holds any lead byte and
 * its continuation bytes until the character's length is reached. A frame is a
 * provenance unit downstream (replay vs live, the replay reset gate, the
 * renderer's resync buffer), so the split stays StringDecoder's.
 *
 * This is the UTF-8 branch of Node's src/string_decoder.cc (DecodeData), with
 * TextDecoder standing in for V8's UTF-8 MakeString. Both replace invalid
 * sequences per the WHATWG maximal-subpart rule, so each piece decodes to the
 * same text. Only `write` is ported: no caller ends the stream.
 */
export class Utf8ChunkDecoder {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
  /** Bytes of an incomplete character held from earlier chunks (at most 4). */
  private readonly held = new Uint8Array(4);
  private heldCount = 0;
  /** Bytes the held character still needs. */
  private missing = 0;

  write(chunk: Uint8Array): string {
    let data = chunk;
    let prepend = '';

    // Finish a character held from the previous chunk.
    if (this.missing > 0) {
      for (let i = 0; i < data.length && i < this.missing; i++) {
        if ((data[i] & 0xc0) !== 0x80) {
          // Not a continuation byte: the held character ends here, and this
          // byte starts a new one.
          this.missing = 0;
          this.held.set(data.subarray(0, i), this.heldCount);
          this.heldCount += i;
          data = data.subarray(i);
          break;
        }
      }
      const found = Math.min(data.length, this.missing);
      this.held.set(data.subarray(0, found), this.heldCount);
      data = data.subarray(found);
      this.missing -= found;
      this.heldCount += found;
      if (this.missing === 0) {
        prepend = this.decoder.decode(this.held.subarray(0, this.heldCount));
        this.heldCount = 0;
      }
    }

    // Everything went to finishing the held character.
    if (data.length === 0) return prepend;

    // Hold a character the end of this chunk leaves incomplete.
    let end = data.length;
    if (data[end - 1] & 0x80) {
      let buffered = 0;
      for (let i = end - 1; ; i--) {
        buffered++;
        if ((data[i] & 0xc0) === 0x80) {
          // A continuation byte. Four of them, or no lead byte in this chunk,
          // is invalid anyway: leave it to the decoder.
          if (buffered >= 4 || i === 0) {
            buffered = 0;
            break;
          }
        } else {
          let need: number;
          if ((data[i] & 0xe0) === 0xc0) need = 2;
          else if ((data[i] & 0xf0) === 0xe0) need = 3;
          else if ((data[i] & 0xf8) === 0xf0) need = 4;
          else {
            buffered = 0;
            break;
          }
          if (buffered >= need) {
            // Complete (or invalid anyway): nothing to hold.
            buffered = 0;
          } else {
            this.missing = need - buffered;
          }
          break;
        }
      }
      if (buffered > 0) {
        end -= buffered;
        this.held.set(data.subarray(end), 0);
        this.heldCount = buffered;
      }
    }

    const body = end > 0 ? this.decoder.decode(data.subarray(0, end)) : '';
    return prepend ? prepend + body : body;
  }
}
