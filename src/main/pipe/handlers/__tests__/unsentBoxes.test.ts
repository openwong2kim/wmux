// The panes whose input box holds wmux's unsent text, for the held chip.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { UnsentBoxes } from '../unsentBoxes';

function rig(rows: unknown = []) {
  const onChange = vi.fn();
  const cleared = vi.fn();
  const client = Object.assign(new EventEmitter(), { isConnected: true, rpc: vi.fn(async () => rows as unknown) });
  const boxes = new UnsentBoxes(onChange, cleared);
  boxes.attach(client);
  const event = (sessionId: string, inBox: boolean) => client.emit('unsentPaste:changed', { sessionId, inBox });
  return { boxes, client, onChange, cleared, event };
}
const none = () => undefined;

describe('UnsentBoxes', () => {
  it('a notice in the box is an entry of its own, and goes when the box is clear; a repeated event says nothing new', () => {
    const { boxes, onChange, cleared, event } = rig();
    event('p1', true);
    event('p1', true);
    expect(boxes.merge([], none)).toEqual([{ ptyId: 'p1', taskId: '', count: 1, inBox: true }]);
    event('p1', false);
    expect(boxes.merge([], none)).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(cleared.mock.calls).toEqual([['p1']]);
  });

  it('a stored message in the box is marked, not counted twice; others of the pane and other panes are as they were', () => {
    const { boxes, event } = rig();
    event('p1', true);
    const counts = [{ ptyId: 'p1', taskId: 't1', count: 1 }, { ptyId: 'p1', taskId: 't2', count: 2 }, { ptyId: 'p2', taskId: 't3', count: 1 }];
    expect(boxes.merge(counts, (p) => (p === 'p1' ? 't1' : undefined))).toEqual([{ ...counts[0], inBox: true }, counts[1], counts[2]]);
    // The stored message's text was cleared: main has not looked yet, the daemon has.
    event('p1', false);
    expect(boxes.merge(counts, () => 't1')).toEqual(counts);
  });

  it('a new connection reads the list; an event during the read is newer; a failed read or an older daemon changes nothing', async () => {
    const { boxes, client, event } = rig([{ id: 'p1', unsentInBox: true }, { id: 'p2' }, { id: 'p3', unsentInBox: true }]);
    event('p2', true);
    const read = boxes.refresh(client);
    event('p3', false);
    expect(await read).toBe(true);
    expect(boxes.merge([], none).map((c) => c.ptyId)).toEqual(['p1']);
    client.rpc.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout'));
    expect(await boxes.refresh(client)).toBe(false);
    expect(boxes.merge([], none).map((c) => c.ptyId)).toEqual(['p1']);
  });

  it('events missed by a dropped subscription are read again', async () => {
    const { boxes, client, onChange } = rig([{ id: 'p1', unsentInBox: true }]);
    client.emit('events:resubscribed');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(boxes.merge([], none)).toHaveLength(1);
  });

  it('two reads at once: an event during both is newer than both lists', async () => {
    const { boxes, client, event } = rig([{ id: 'p1', unsentInBox: true }]);
    const reads = [boxes.refresh(client), boxes.refresh(client)];
    event('p1', true);
    event('p1', false);
    await Promise.all(reads);
    expect(boxes.merge([], none)).toEqual([]);
  });

  it('a daemon that goes away takes its boxes with it, also for a read still out', async () => {
    const { boxes, client, event, onChange } = rig([{ id: 'p1', unsentInBox: true }]);
    event('p1', true);
    const read = boxes.refresh(client);
    client.isConnected = false;
    client.emit('disconnected');
    expect(await read).toBe(false);
    expect(boxes.merge([], none)).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
