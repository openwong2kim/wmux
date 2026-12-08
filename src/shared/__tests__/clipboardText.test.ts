// @wmux-lane unit — "win32" is only the platform argument the helper is
// given, so the Windows branch runs on every OS without touching it.
// Copied text takes the platform's line endings: CRLF on Windows (#3616).
import { describe, expect, it } from 'vitest';
import { toPlatformClipboardText } from '../clipboardText';

describe('toPlatformClipboardText', () => {
  it('turns every LF into CRLF on win32', () => {
    expect(toPlatformClipboardText('Get-Date\nGet-Location\nexit', 'win32')).toBe('Get-Date\r\nGet-Location\r\nexit');
  });

  it('leaves CRLF as it is on win32, never doubling the CR', () => {
    expect(toPlatformClipboardText('a\r\nb\r\n', 'win32')).toBe('a\r\nb\r\n');
  });

  it('normalizes a mix of LF and CRLF on win32, and leaves a lone CR alone', () => {
    expect(toPlatformClipboardText('a\nb\r\nc\rd\n', 'win32')).toBe('a\r\nb\r\nc\rd\r\n');
  });

  it('keeps a trailing newline as one CRLF and blank lines as CRLF each', () => {
    expect(toPlatformClipboardText('a\n\nb\n', 'win32')).toBe('a\r\n\r\nb\r\n');
  });

  it('passes single-line and empty text through', () => {
    expect(toPlatformClipboardText('', 'win32')).toBe('');
    expect(toPlatformClipboardText('one line', 'win32')).toBe('one line');
  });

  it('leaves text unchanged on other platforms or an unknown one', () => {
    for (const platform of ['darwin', 'linux', undefined]) {
      expect(toPlatformClipboardText('a\nb\r\nc', platform)).toBe('a\nb\r\nc');
    }
  });
});
