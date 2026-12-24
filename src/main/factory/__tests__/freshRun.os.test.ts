import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ThreadId } from '../../../shared/room';
import { offerFreshRun, runFromCard } from '../freshRun';
import { RoomWriter } from '../roomWriter';
import { WakeQueue, wakeQueuePath } from '../wakeQueue';

const BOT = { id: 'bot-0a1b2c3d', name: 'Ada', workspaceId: 'ws1' };
let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fresh-run-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function rig(enabled = () => true) {
  const writer = new RoomWriter({ dir: path.join(dir, 'rooms'), log: () => undefined });
  const queue = new WakeQueue(wakeQueuePath(dir), { isBotEnabled: enabled });
  const threadId = `dm:${BOT.id}` as ThreadId;
  const item = queue.enqueue({ botId: BOT.id, workspaceId: 'ws1', threadId, priority: 0, reason: { kind: 'human', text: 'Run the tests', source: 'desktop', clientMessageId: 'm-1', runId: 'run-c-1' } })!;
  offerFreshRun(writer, BOT, item);
  offerFreshRun(writer, BOT, item);
  const cards = writer.read('ws1', { threadId }).cards;
  return { writer, queue, item, cards };
}

describe('Run it in a new conversation', () => {
  it('one card per message, which sends that message again once', async () => {
    const { writer, queue, item, cards } = rig();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ actor: { kind: 'system' }, notice: { code: 'conversation.refused', args: { bot: 'Ada' } }, refs: { botId: BOT.id } });
    // Two presses at once are one.
    const both = await Promise.all([runFromCard(writer, queue, 'ws1', cards[0].id), runFromCard(writer, queue, 'ws1', cards[0].id)]);
    expect(both.map((r) => (r.ok ? 'ok' : r.code))).toEqual(['ok', 'already_done']);
    expect(writer.get('ws1', cards[0].id)?.state).toBe('resolved');
    const again = queue.list({ botId: BOT.id }).filter((w) => w.id !== item.id);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ threadId: item.threadId, reason: { ...item.reason, fresh: true } });
  });

  it('a bot switched off, or another card, sends nothing, and the card stays', async () => {
    let on = true;
    const { writer, queue, cards } = rig(() => on);
    on = false;
    expect(await runFromCard(writer, queue, 'ws1', cards[0].id)).toMatchObject({ ok: false, code: 'not_started' });
    expect(writer.get('ws1', cards[0].id)?.state).toBeUndefined();
    const other = writer.append({ workspaceId: 'ws1', kind: 'fact', actor: { kind: 'system' }, title: 'Something else' })!;
    expect(await runFromCard(writer, queue, 'ws1', other.id)).toMatchObject({ ok: false, code: 'not_found' });
    // Its wake's record is gone.
    expect(await runFromCard(writer, { enqueue: () => null, get: () => null }, 'ws1', cards[0].id)).toMatchObject({ ok: false, code: 'not_found' });
  });
});
