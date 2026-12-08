// @wmux-lane unit — "win32" is only the platform argument the helper is
// given, so the Windows branch runs on every OS without touching it.
// #3616: on Windows every terminal-text copy writes CRLF, and wmux's own
// paste of that text still sends one Enter per line.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toPlatformClipboardText } from '../../../shared/clipboardText';
import { pastePtyChunked } from '../clipboardChunk';

const SRC = resolve(__dirname, '../../..');
// LF only: with core.autocrlf (the Windows default) the checkout is CRLF.
const read = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8').replace(/\r\n/g, '\n');

// Each copy site that writes terminal or chat text, and how many writes it holds.
const SITES: Record<string, number> = {
  // copySelectionWithFeedback (Ctrl+C, Ctrl+Shift+C, ⌘C, context menu, mirror
  // Ctrl+C), the OSC 52 bridge and copy-on-select.
  'renderer/hooks/useTerminal.ts': 3,
  // Copy-on-select and the OSC 52 bridge of a remote mirror.
  'renderer/components/Remote/RemoteMirrorTerminal.tsx': 2,
  // Vi copy mode: y, and the copy command.
  'renderer/hooks/useViCopyMode.ts': 2,
  // Chat view: the turn receipt, a message and a code block.
  'renderer/components/Chat/ChatMessage.tsx': 1,
  'renderer/components/ChatV2/Transcript.tsx': 1,
  'renderer/components/shared/BrainMarkdown.tsx': 1,
};

describe('terminal copy on Windows (#3616)', () => {
  it.each(Object.entries(SITES))('%s writes the clipboard only through toPlatformClipboardText', (file, count) => {
    const writes = [...read(file).matchAll(/(?:clipboardAPI|navigator\.clipboard\??)\.writeText\(([^)]{0,40})/g)];
    expect(writes).toHaveLength(count);
    for (const [, arg] of writes) expect(arg).toMatch(/^toPlatformClipboardText\(/);
  });

  it('the /classic web page converts on Windows before it copies', () => {
    const app = read('daemon/web/frontend/app.js');
    const copy = app.slice(app.indexOf('function copyToClipboard('), app.indexOf('function legacyCopy('));
    expect(copy).toMatch(/if \(isWindows\) text = text\.replace\(\/\\r\?\\n\/g, '\\r\\n'\);/);
    expect(copy.indexOf('isWindows')).toBeLessThan(copy.indexOf('writeText('));
  });

  it('a CRLF copy pastes back as one Enter per line, plain and bracketed', async () => {
    const copied = toPlatformClipboardText('Get-Date\nGet-Location\n', 'win32');
    const plain: string[] = [];
    await pastePtyChunked((d) => plain.push(d), copied);
    expect(plain.join('')).toBe('Get-Date\rGet-Location\r');
    const bracketed: string[] = [];
    await pastePtyChunked((d) => bracketed.push(d), copied, { bracketedPasteMode: true });
    expect(bracketed.join('')).toBe('\x1b[200~Get-Date\nGet-Location\n\x1b[201~');
  });
});
