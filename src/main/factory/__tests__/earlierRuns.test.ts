import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WakeItem } from '../../../shared/wake';

const h = vi.hoisted(() => ({
  wakes: [] as unknown[], current: null as unknown, starts: [] as unknown[], held: [] as unknown[], requests: [] as Array<{ requestId: string; action: string; state: string }>,
  asked: [] as unknown[], routinesOf: [] as unknown[], sent: [] as unknown[], reviews: [] as Array<{ id: string; wakeId: string; state: string }>, broken: false,
}));
vi.mock('../wakeQueue', () => ({ currentWakeItem: () => h.current, getWakeQueue: () => ({ list: () => h.wakes }) }));
vi.mock('../botFanoutReceipts', () => ({ getBotFanoutReceipts: () => (h.broken ? null : { startsOf: (_b: string, ids: ReadonlySet<string>) => h.starts.filter((s) => ids.has((s as { wake: string }).wake)) }) }));
vi.mock('../heldFanouts', () => ({ getHeldFanouts: () => ({ heldOf: () => h.held }) }));
vi.mock('../approvals', () => ({ getApprovalService: () => ({ askedIn: (...a: unknown[]) => { h.asked = a; return h.requests; } }) }));
vi.mock('../skillReviews', () => ({ getSkillReviews: () => ({ askedIn: (_b: string, ids: ReadonlySet<string>) => h.reviews.filter((r) => ids.has(r.wakeId)) }) }));
vi.mock('../routines', () => ({ getRoutineStore: () => ({ madeIn: (...a: unknown[]) => { h.routinesOf = a; return [{ id: 'r-1', state: 'active', title: 'words' }]; } }) }));
vi.mock('../handoffRouter', () => ({ getHandoffRouter: () => ({ sentInRun: (...a: unknown[]) => { h.sent = a; return [{ id: 'h-1', kind: 'ask_person', status: 'delivered' }]; } }) }));
vi.mock('../../deck/taskLedgerHost', () => ({ getTaskLedger: () => ({ get: (id: string) => (id === 't-1' ? { status: 'working', title: 'words' } : null) }) }));

import { earlierWakes, sameFanoutBefore, sameRequestBefore, startedBefore } from '../earlierRuns';
import { sentAgainLines } from '../wakePrompt';

const BOT = 'bot-0a1b2c3d';
const human = (id: string, more: object = {}): WakeItem => ({ id, botId: BOT, workspaceId: 'ws1', enqueuedAt: 9, attempts: 1, priority: 0, state: 'done', reason: { kind: 'human', text: 'mail Kim', source: 'desktop', runId: 'run-c-1', ...more } }) as WakeItem;
const held = (id: string, askedBy: string): WakeItem => ({ ...human(id), reason: { kind: 'held_fanout', heldId: `held-${id}`, heldAt: 1, titles: ['x'], tainted: false, askedBy } }) as WakeItem;
const again = human('w-2', { fresh: 'conv-1' });

beforeEach(() => {
  h.wakes = [human('w-1'), again, held('w-h', 'w-1'), human('w-other', { runId: 'run-c-9' }), { ...human('w-bot'), botId: 'bot-ffffffff' }];
  h.current = again;
  h.starts = [{ wake: 'w-1', key: 'wake:w-1:1', request: 'aa', tasks: ['t-1', 't-gone'] }, { wake: 'w-h', key: 'wake:w-h:1', request: 'bb' }, { wake: 'w-1', key: 'wake:w-1:2', request: 'cc', tasks: [] }, { wake: 'w-other', key: 'wake:w-other:1', request: 'dd', tasks: ['t-9'] }];
  h.held = [{ id: 'held-3', fingerprint: 'ee', askedBy: 'w-1' }, { id: 'held-4', fingerprint: 'ff', askedBy: 'w-other' }];
  h.requests = [{ requestId: 'a-1', action: 'routine', state: 'pending' }];
  h.broken = false;
  h.reviews = [];
});

describe('what an owner message sent again started before', () => {
  it('its earlier wakes, and those of a fan-out held in one of them', () => {
    expect([...earlierWakes(h.wakes as WakeItem[], again)]).toEqual(['w-1', 'w-h']);
  });

  it('lists each by id and state, with none of the bot\'s words', () => {
    expect(startedBefore(again)).toEqual([
      { kind: 'task', id: 't-1', state: 'working' }, { kind: 'task', id: 't-gone', state: 'ended' },
      { kind: 'task start', id: 'wake:w-h:1', state: 'its outcome is not known yet' },
      { kind: 'waiting task start', id: 'held-3', state: 'starts by itself when a worker slot is free' },
      { kind: 'approval request', id: 'a-1', state: 'routine, pending' },
      { kind: 'routine', id: 'r-1', state: 'active' },
      { kind: 'question', id: 'h-1', state: 'delivered' },
    ]);
    expect(h.asked).toEqual([BOT, new Set(['w-1', 'w-h']), 'c-1']);
    expect(h.routinesOf[2]).toEqual(new Set(['a-1']));
    expect(h.sent).toEqual([BOT, 'run-c-1', 9]);
    expect(startedBefore(human('w-1'))).toBeUndefined();
    h.broken = true;
    expect(startedBefore(again)).toBeNull();
  });

  it('a skill too long for a card counts as a request too', () => {
    h.reviews = [{ id: 'skr-1', wakeId: 'w-1', state: 'denied' }];
    expect(startedBefore(again)).toContainEqual({ kind: 'approval request', id: 'skr-1', state: 'skill, denied' });
    expect(sameRequestBefore(BOT, 'skill')).toContain('skr-1, denied');
    h.reviews[0].state = 'expired';
    expect(sameRequestBefore(BOT, 'skill')).toBeNull();
  });

  it('the same fan-out does not start twice, unless nothing came of the first', () => {
    expect(sameFanoutBefore(BOT, 'aa')).toMatch(/started exactly this .*t-1/);
    expect(sameFanoutBefore(BOT, 'bb')).toMatch(/not known yet/);
    expect(sameFanoutBefore(BOT, 'cc')).toBeNull();
    expect(sameFanoutBefore(BOT, 'dd')).toBeNull();
    expect(sameFanoutBefore(BOT, 'ee')).toMatch(/starts by itself/);
    expect(sameFanoutBefore(BOT, 'ff')).toBeNull();
    h.current = human('w-3');
    expect(sameFanoutBefore(BOT, 'aa')).toBeNull();
  });

  it('the same request is not put to the owner, or saved, a second time', () => {
    expect(sameRequestBefore(BOT, 'routine')).toMatch(/made for this message before \(a-1, pending\); if this is another one, ask the owner/);
    expect(sameRequestBefore(BOT, 'skill')).toBeNull();
    h.requests = [{ requestId: 'a-1', action: 'routine', state: 'denied' }];
    expect(sameRequestBefore(BOT, 'routine')).toMatch(/a-1, denied/);
    h.requests = [{ requestId: 'a-1', action: 'routine', state: 'expired' }];
    expect(sameRequestBefore(BOT, 'routine')).toBeNull();
    h.current = human('w-3');
    h.requests = [{ requestId: 'a-1', action: 'routine', state: 'pending' }];
    expect(sameRequestBefore(BOT, 'routine')).toBeNull();
  });

  it('a change to the profile does not stand in for one to the people', () => {
    h.requests = [{ requestId: 'a-2', action: 'owner_profile', state: 'pending' }];
    expect(sameRequestBefore(BOT, 'owner_profile')).toMatch(/a-2/);
    expect(sameRequestBefore(BOT, 'owner_profile', 'people')).toBeNull();
  });

  it('the prompt names them, and a new conversation only when there is one', () => {
    const fresh = sentAgainLines(startedBefore(again) ?? null, true).join('\n');
    expect(fresh).toContain('to this new conversation');
    expect(fresh).toContain('- task t-1: working');
    expect(fresh).toContain('do not use room_read');
    expect(sentAgainLines([], false).join('\n')).not.toContain('new conversation');
    expect(sentAgainLines(null, true).join('\n')).toContain('ask the owner whether that is done already');
  });
});
