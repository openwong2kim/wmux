import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ThreadId } from '../../../shared/room';
import { offerFreshRun, runFromCard } from '../freshRun';
import { humanRunId } from '../humanMessage';
import { RoomWriter } from '../roomWriter';
import { WakeQueue, wakeQueuePath } from '../wakeQueue';

const BOT = { id: 'bot-0a1b2c3d', name: 'Ada', workspaceId: 'ws1' };
let dir = '';
let queues: WakeQueue[] = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fresh-run-')); });
afterEach(async () => {
  // Its writes end before the folder goes.
  await Promise.all(queues.map((q) => q.flush()));
  queues = [];
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(enabled = () => true) {
  const writer = new RoomWriter({ dir: path.join(dir, 'rooms'), log: () => undefined });
  const queue = new WakeQueue(wakeQueuePath(dir), { isBotEnabled: enabled });
  queues.push(queue);
  const threadId = `dm:${BOT.id}` as ThreadId;
  const owner = writer.append({ workspaceId: 'ws1', threadId, kind: 'human', actor: { kind: 'human' }, title: 'Run the tests' })!;
  const item = queue.enqueue({ botId: BOT.id, workspaceId: 'ws1', threadId, priority: 0, reason: { kind: 'human', text: 'Run the tests', source: 'desktop', clientMessageId: 'm-1', runId: humanRunId(owner.id) } })!;
  offerFreshRun(writer, BOT, item, 'conv-1');
  offerFreshRun(writer, BOT, item, 'conv-1');
  const cards = writer.read('ws1', { threadId }).cards.filter((c) => c.kind !== 'human');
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
    expect(again[0]).toMatchObject({ threadId: item.threadId, reason: { ...item.reason, fresh: 'conv-1' } });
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

  it('words main sent as the owner\'s, with no message of theirs behind them, are not offered', () => {
    const { writer, queue, item } = rig();
    const before = writer.read('ws1', { threadId: item.threadId }).cards.length;
    for (const runId of [undefined, 'run-c-gone']) {
      const made = queue.enqueue({ botId: BOT.id, workspaceId: 'ws1', threadId: item.threadId, priority: 0, reason: { kind: 'human', text: 'Approved: a bot wrote this', source: 'desktop', ...(runId ? { runId } : {}) } })!;
      offerFreshRun(writer, BOT, made, 'conv-1');
    }
    expect(writer.read('ws1', { threadId: item.threadId }).cards).toHaveLength(before);
  });

  it('a press that could not be saved keeps its button, and pressed again is still one message', async () => {
    const { writer, queue, cards } = rig();
    const flaky = { enqueue: (i: Parameters<WakeQueue['enqueue']>[0]) => queue.enqueue(i), get: (id: string) => queue.get(id), flush: () => Promise.reject(new Error('disk full')) };
    expect(await runFromCard(writer, flaky, 'ws1', cards[0].id)).toMatchObject({ ok: false, code: 'not_started' });
    expect(writer.get('ws1', cards[0].id)?.state).toBeUndefined();
    expect(await runFromCard(writer, queue, 'ws1', cards[0].id)).toEqual({ ok: true });
    expect(queue.list({ botId: BOT.id }).filter((w) => w.reason.kind === 'human' && w.reason.fresh)).toHaveLength(1);
  });
});
