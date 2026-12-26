import { describe, expect, it } from 'vitest';
import { CTRL_BREAK_WIN32, ESCAPE_WIN32, escapeAfterKeyRecord } from '../win32InputKeys';

describe('escapeAfterKeyRecord', () => {
  it('leaves everything as it is until a record was written', () => {
    const write = escapeAfterKeyRecord();
    for (const data of ['\x1b', 'a', '\x1b[A', '\x1b[200~1;2;3_\x1b[201~', '\x1b']) expect(write(data)).toBe(data);
  });

  it('then writes a lone Escape as records, and nothing else', () => {
    const write = escapeAfterKeyRecord();
    expect(write(ESCAPE_WIN32)).toBe(ESCAPE_WIN32);
    expect(write('\x1b')).toBe(ESCAPE_WIN32);
    expect(write(Buffer.from('\x1b'))).toBe(ESCAPE_WIN32);
    expect(write('\x1b\x1b')).toBe(ESCAPE_WIN32 + ESCAPE_WIN32);
    for (const data of ['a', '\x1ba', '\x1b[A', '\x1b[200~\x1b\x1b[201~', ESCAPE_WIN32]) expect(write(data)).toBe(data);
    const bytes = Buffer.from('한글\r');
    expect(write(bytes)).toBe(bytes);
  });

  it('counts per pane, and a record read from the pipe as bytes too', () => {
    const one = escapeAfterKeyRecord();
    const other = escapeAfterKeyRecord();
    one(Buffer.from(CTRL_BREAK_WIN32));
    expect(one('\x1b')).toBe(ESCAPE_WIN32);
    expect(other('\x1b')).toBe('\x1b');
  });
});
