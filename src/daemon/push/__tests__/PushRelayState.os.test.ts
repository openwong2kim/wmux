import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUSH_REFUSAL_HOLD_MS, PUSH_RELAY_STATE_FILE, PushRelayState, type RelayTokenId } from '../PushRelayState';

const RELAY = 'https://relay.example';
const TOKEN = 'ab'.repeat(32);
const RECEIPT = `v1.1801526400.${'x'.repeat(43)}`;
const id: RelayTokenId = { relayUrl: RELAY, apnsToken: TOKEN };

describe('PushRelayState on disk', () => {
  let dir: string;
  let now: number;
  // Not after the folder is gone: on Windows it starts a process.
  const scheduleHarden = (): void => undefined;
  const open = (): PushRelayState => new PushRelayState({ dir, now: () => now, scheduleHarden });
  const file = (): string => path.join(dir, PUSH_RELAY_STATE_FILE);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-push-state-'));
    now = 1_753_420_800_000;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('★ a restart keeps refusals, receipts and an ended service', () => {
    const first = open();
    first.noteRefused(id);
    first.noteAccepted({ ...id, apnsEnvironment: 'production' }, RECEIPT);
    first.noteServiceEnded('https://ended.example');

    const second = open();
    expect(second.isRefused(id)).toBe(true);
    expect(second.receipt({ ...id, apnsEnvironment: 'production' })).toBe(RECEIPT);
    expect(second.receipt(id)).toBeUndefined();
    expect(second.serviceEndedSince('https://ended.example/')).toBe(now);
    expect(second.mayAsk('https://ended.example')).toBe(false);
    now += PUSH_REFUSAL_HOLD_MS;
    expect(second.isRefused(id)).toBe(false);
  });

  it('holds no token and no relay address', () => {
    const state = open();
    state.noteRefused(id);
    state.noteServiceEnded(RELAY);
    const text = fs.readFileSync(file(), 'utf8');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('relay.example');
  });

  it('writes nothing for a push that changes nothing', () => {
    const write = vi.fn();
    const state = new PushRelayState({ dir, now: () => now, write, scheduleHarden });
    state.noteAccepted(id, undefined);
    state.noteServiceAnswers(RELAY);
    state.noteAsked(RELAY);
    expect(write).not.toHaveBeenCalled();
    state.noteAccepted(id, RECEIPT);
    state.noteAccepted(id, RECEIPT);
    state.noteAccepted(id, undefined);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a damaged file, or damaged entries in it, count as nothing known', () => {
    for (const text of ['not json', '[]', '{"v":2,"tokens":{}}', JSON.stringify({ v: 1, tokens: { short: { at: 1, refusedAt: now } }, relays: 7 })]) {
      fs.writeFileSync(file(), text);
      const state = open();
      expect(state.isRefused(id)).toBe(false);
      state.noteRefused(id);
      expect(open().isRefused(id)).toBe(true);
    }
  });

  it('a refusal from the future does not hold', () => {
    const state = open();
    state.noteRefused(id);
    now -= 1;
    expect(state.isRefused(id)).toBe(false);
  });

  it('a file that cannot be written is said once, and memory still counts', () => {
    const log = vi.fn();
    const state = new PushRelayState({ dir, now: () => now, log, write: () => { throw new Error('disk full'); } });
    state.noteRefused(id);
    state.noteAccepted(id, RECEIPT);
    expect(state.receipt(id)).toBe(RECEIPT);
    expect(log).toHaveBeenCalledExactlyOnceWith('warn', `[push] ${PUSH_RELAY_STATE_FILE} not written: disk full`);
  });

  it('keeps the newest tokens, and none that was not used for months', () => {
    const state = open();
    state.noteAccepted(id, RECEIPT);
    now += 61 * 24 * 3_600_000;
    for (let n = 0; n < 205; n++) {
      now += 1;
      state.noteRefused({ ...id, apnsToken: n.toString(16).padStart(64, '0') });
    }
    const kept = JSON.parse(fs.readFileSync(file(), 'utf8')) as { tokens: Record<string, unknown> };
    expect(Object.keys(kept.tokens)).toHaveLength(200);
    expect(state.receipt(id)).toBeUndefined();
  });
});
