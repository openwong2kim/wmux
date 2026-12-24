// What main keeps about bots' browser profiles over a restart.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BotBrowserState } from '../BotBrowserState';

let dir: string;
const BOT = 'bot-0000beef';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-bot-browser-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

it('keeps the holds of bots\' tabs, one whose page has not loaded yet included, and no other tab\'s', () => {
  new BotBrowserState(dir).saveHolds(new Map([['bot-tab', 'user'], ['owners', 'paused']]), (id) => id === 'bot-tab');
  const next = new BotBrowserState(dir);
  expect([...next.holds()]).toEqual([['bot-tab', 'user']]);
  next.saveHolds(new Map([['bot-tab', 'user'], ['other-bot-tab', 'paused']]), (id) => id === 'other-bot-tab');
  expect([...new BotBrowserState(dir).holds().keys()]).toEqual(['bot-tab', 'other-bot-tab']);
  next.saveHolds(new Map(), () => true);
  expect(new BotBrowserState(dir).holds().size).toBe(0);
});

it('remembers a sign-in until the profile is cleared', () => {
  new BotBrowserState(dir).setSignedIn(BOT, true);
  expect(new BotBrowserState(dir).signedIn(BOT)).toBe(true);
  new BotBrowserState(dir).setSignedIn(BOT, false);
  expect(new BotBrowserState(dir).signedIn(BOT)).toBe(false);
});

it('counts every bot as signed in once the record was lost, until its profile is cleared; over restarts too', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const file = path.join(dir, 'bot-browser-state.json');
  for (const bad of ['{', '{}', 'null']) {
    fs.writeFileSync(file, bad);
    expect(new BotBrowserState(dir).signedIn(BOT), bad).toBe(true);
  }
  new BotBrowserState(dir).setSignedIn(BOT, false);
  const next = new BotBrowserState(dir);
  expect([next.signedIn(BOT), next.signedIn('bot-0000cafe')]).toEqual([false, true]);
  next.setSignedIn(BOT, true);
  expect(new BotBrowserState(dir).signedIn(BOT)).toBe(true);
});

it('starts empty from a file it cannot read, and takes only what it knows', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fs.writeFileSync(path.join(dir, 'bot-browser-state.json'), '{');
  expect(new BotBrowserState(dir).holds().size).toBe(0);
  expect(warn).toHaveBeenCalled();
  fs.writeFileSync(path.join(dir, 'bot-browser-state.json'), JSON.stringify({ holds: { a: 'agent', b: 'paused' }, signedIn: ['nope', BOT, 3] }));
  const s = new BotBrowserState(dir);
  expect([...s.holds().keys()]).toEqual(['b']);
  expect(s.signedIn(BOT) && !s.signedIn('nope')).toBe(true);
});
