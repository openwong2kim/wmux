// Ctrl+Space sends NUL, which the cleaning of text written to a pane removes.

import { describe, expect, it } from 'vitest';
import { sanitizePtyText, sanitizeTypedPtyText } from '../types';

describe('sanitizeTypedPtyText', () => {
  it('passes Ctrl+Space, and Ctrl+Alt+Space', () => {
    expect(sanitizeTypedPtyText('\x00')).toBe('\x00');
    expect(sanitizeTypedPtyText('\x1b\x00')).toBe('\x1b\x00');
  });

  it('cleans everything else as before', () => {
    for (const text of ['a\x00b', '\x00\x00', '\x00rm -rf x\r', '\x1b[200~\x00\x1b[201~', 'a\u009bb', 'plain\r', '\x03']) {
      expect(sanitizeTypedPtyText(text)).toBe(sanitizePtyText(text));
    }
    expect(sanitizePtyText('\x00')).toBe('');
  });
});
