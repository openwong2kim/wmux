// A bot's notes history on a real file system: written owner-only, and kept
// through a read that fails for now. Modes do not exist on win32.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { updateMemory } from '../botMemory';
import { appendHistory, historyFile, readHistory } from '../botMemoryHistory';

const BOT = 'bot-0a1b2c3d';
const posix = process.platform !== 'win32';
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-history-os-'));
});
afterEach(() => {
  for (const p of [path.join(dir, 'factory', 'bot-memory'), historyFile(dir, BOT) as string]) {
    try { fs.chmodSync(p, 0o700); } catch { /* not there */ }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!posix)('writes the history owner-only', () => {
  appendHistory(dir, BOT, { by: { kind: 'bot' }, added: ['Builds take ten minutes.'] }, Date.now());
  expect(fs.statSync(historyFile(dir, BOT) as string).mode & 0o777).toBe(0o600);
});

it.skipIf(!posix || process.getuid?.() === 0)('keeps a history it cannot read just now, rather than replace or delete it', () => {
  updateMemory(dir, 'memory', BOT, { action: 'add', text: 'First note.' });
  const file = historyFile(dir, BOT) as string;
  const before = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o000);
  updateMemory(dir, 'memory', BOT, { action: 'add', text: 'Second note.' });
  expect(readHistory(dir, BOT, Date.now())).toEqual([]);
  fs.chmodSync(file, 0o600);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
