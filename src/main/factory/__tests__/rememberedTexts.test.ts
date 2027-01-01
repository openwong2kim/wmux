import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordRemovedNotes } from '../botMemoryRemoved';
import { savedTextsOf } from '../rememberedTexts';
import { RoutineStore, routinesMorePath, routinesPath, setRoutineStore } from '../routines';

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

it('counts the words of a routine this build does not know, and nothing while that file is not read', () => {
  const store = new RoutineStore({ file: routinesPath(dir), bots: () => null, wakes: () => null, factLog: () => null, rooms: () => null, factoryEnabled: () => true, log: () => undefined });
  const put = (version: number) => fs.writeFileSync(routinesMorePath(dir), JSON.stringify({ version, routines: [{ id: 'r-newer0001', botId: BOT, title: 'Moon', prompt: 'Acme pays at full moon', schedule: { kind: 'moon' } }] }));
  fs.mkdirSync(path.join(dir, 'factory', 'bot-memory'), { recursive: true });
  setRoutineStore(store);
  try {
    put(1);
    store.load();
    expect(savedTextsOf(dir, BOT)).toEqual(['Moon', 'Acme pays at full moon']);
    put(2);
    store.load();
    expect(() => savedTextsOf(dir, BOT)).toThrow();
  } finally {
    setRoutineStore(null);
  }
});
