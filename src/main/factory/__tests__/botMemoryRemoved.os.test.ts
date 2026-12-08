// A bot's removed notes are written owner-only.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordRemovedNotes, removedNotesFile } from '../botMemoryRemoved';

const BOT = 'bot-0a1b2c3d';
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-removed-os-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32')('writes the record owner-only', () => {
  recordRemovedNotes(dir, BOT, [{ text: 'Builds take ten minutes.', by: 'bot' }], Date.now());
  expect(fs.statSync(removedNotesFile(dir, BOT) as string).mode & 0o777).toBe(0o600);
});
