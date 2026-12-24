// The panes whose input box holds wmux's unsent text, for the held chip.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { UnsentBoxes } from '../unsentBoxes';

function rig(rows: unknown = []) {
  const onChange = vi.fn();
  const client = Object.assign(new EventEmitter(), { isConnected: true, rpc: vi.fn(async () => rows as unknown) });
  const boxes = new UnsentBoxes(onChange);
  boxes.attach(client);
  const event = (sessionId: string, held: boolean) => client.emit('unsentPaste:changed', { sessionId, held });
  return { boxes, client, onChange, event };
}
const none = () => undefined;

describe('UnsentBoxes', () => {
  it('a notice in the box is an entry of its own, and goes when the box is clear; a repeated event says nothing new', () => {
    const { boxes, onChange, event } = rig();
    event('p1', true);
    event('p1', true);
    expect(boxes.merge([], none)).toEqual([{ ptyId: 'p1', taskId: '', count: 1, inBox: true }]);
    event('p1', false);
    expect(boxes.merge([], none)).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(2);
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
    const { boxes, client, event } = rig([{ id: 'p1', unsentPasteHeld: true }, { id: 'p2' }, { id: 'p3', unsentPasteHeld: true }]);
    event('p2', true);
    const read = boxes.refresh(client);
    event('p3', false);
    expect(await read).toBe(true);
    expect(boxes.merge([], none).map((c) => c.ptyId)).toEqual(['p1']);
    client.rpc.mockRejectedValueOnce(new Error('timeout'));
    expect(await boxes.refresh(client)).toBe(false);
    expect(boxes.merge([], none).map((c) => c.ptyId)).toEqual(['p1']);
  });

  it('events missed by a dropped subscription are read again', async () => {
    const { boxes, client, onChange } = rig([{ id: 'p1', unsentPasteHeld: true }]);
    client.emit('events:resubscribed');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(boxes.merge([], none)).toHaveLength(1);
  });
});
