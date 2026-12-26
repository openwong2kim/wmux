// win32-input-mode key records (`CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`), shared
// by every process that writes keys into a ConPTY pane.
//
// ConPTY asks its terminal for win32-input-mode (`CSI ? 9001 h`) at the start
// of every session on Windows. Measured on Claude Code 2.1.293 (#1915): a lone
// `\x1b` written to such a pane left the AskUserQuestion picker and the Bash
// permission dialog on screen, while the record pair below closed both at
// once. The likely reason (inferred, not observed) is that a bare ESC is
// ambiguous to conhost's input parser, which may hold it as the first byte of
// an escape sequence. Note the desktop's measurement that a bare ESC does
// interrupt a RUNNING turn (renderer/terminal/escapeKeys.ts, #1373): both
// results stand, and this file does not explain the difference.
//
// Each constant is a key-down record followed by the matching key-up record
// (Kd = 0, Uc = 0), the shape a terminal in win32-input-mode sends.

/** Escape: VK_ESCAPE 27, scan 1, Unicode 27, no modifiers. */
export const ESCAPE_WIN32 = '\x1b[27;1;27;1;0;1_\x1b[27;1;0;0;0;1_';

/** Ctrl+Break: VK_CANCEL 3, scan 70, no character, left Ctrl held. No byte stands for this key. */
export const CTRL_BREAK_WIN32 = '\x1b[3;70;0;1;8;1_\x1b[3;70;0;0;8;1_';

// eslint-disable-next-line no-control-regex -- the record starts with ESC
const KEY_RECORD = /\x1b\[\d+;\d+;\d+;[01];\d+;\d+_/;

/** A longer write that ends in ESC may be cut in the middle of a sequence. */
const TYPED_BYTES = 64;

/**
 * Escape after a key record. Once ConPTY has read one record, it takes a lone
 * ESC for the start of the next and holds it until another key comes, for the
 * rest of the pane's life (measured: Escape, then `a`, reached the program as
 * one `ESC a`). So from the first record written to a pane on, an Escape at
 * the end of a write (keys typed fast can share one) goes out as records too.
 * Until then nothing changes.
 *
 * One per ConPTY; pass every write through it, in order.
 */
export function escapeAfterKeyRecord(): (data: string | Buffer) => string | Buffer {
  let seen = false;
  return (data) => {
    if (!data.includes('\x1b')) return data;
    const text = typeof data === 'string' ? data : data.toString('latin1');
    seen ||= KEY_RECORD.test(text);
    // eslint-disable-next-line no-control-regex -- the key is ESC
    const escapes = seen && text.length <= TYPED_BYTES ? /\x1b+$/.exec(text)?.[0].length ?? 0 : 0;
    if (!escapes) return data;
    const records = ESCAPE_WIN32.repeat(escapes);
    return typeof data === 'string' ? data.slice(0, -escapes) + records
      : Buffer.concat([data.subarray(0, -escapes), Buffer.from(records)]);
  };
}
