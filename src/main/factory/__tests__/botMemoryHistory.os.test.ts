// A bot's notes history is written owner-only.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendHistory, historyFile } from '../botMemoryHistory';

const BOT = 'bot-0a1b2c3d';
let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-history-os-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32')('writes the history owner-only', () => {
  appendHistory(dir, BOT, { by: { kind: 'bot' }, added: ['Builds take ten minutes.'] }, Date.now());
  expect(fs.statSync(historyFile(dir, BOT) as string).mode & 0o777).toBe(0o600);
});
