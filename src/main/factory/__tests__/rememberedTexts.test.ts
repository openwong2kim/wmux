import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordRemovedNotes } from '../botMemoryRemoved';
import { savedTextsOf } from '../rememberedTexts';

const BOT = 'bot-0000000a';
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-remembered-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it('counts as kept what a read of the removed notes, or an undo, can bring back', () => {
  fs.mkdirSync(path.join(dir, 'factory', 'bot-memory'), { recursive: true });
  expect(savedTextsOf(dir, BOT)).toEqual([]);
  recordRemovedNotes(dir, BOT, [{ text: 'Acme owes 82,000', by: 'bot' }], Date.now());
  expect(savedTextsOf(dir, BOT)).toEqual(['Acme owes 82,000']);
});
