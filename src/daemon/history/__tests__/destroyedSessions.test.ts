import { describe, it, expect } from 'vitest';
import { DestroyedSessions, transcriptEnv, type DestroyedSession } from '../destroyedSessions';
import { HISTORY_CLOSED_TTL_MS, HISTORY_MAX_CLOSED_PANES } from '../../../shared/historySearch';
import { CLOSED_PANES_TTL_MS } from '../../../main/history/closedPanes';

const entry = (id: string, at = 0): DestroyedSession => ({
  sessionId: id, createdAt: 100, binding: { agent: 'claude', sessionId: 's', cwd: '/w', ts: 1, transcriptPath: '/t/s.jsonl' }, size: 10, env: {}, at,
});

describe('DestroyedSessions', () => {
  it('keeps the newest records within the cap', () => {
    const records = new DestroyedSessions(() => 0);
    for (let i = 0; i < HISTORY_MAX_CLOSED_PANES + 3; i++) records.record(entry(`p${i}`));
    expect(records.size).toBe(HISTORY_MAX_CLOSED_PANES);
    expect(records.get('p0')).toBeUndefined();
    expect(records.get(`p${HISTORY_MAX_CLOSED_PANES + 2}`)).toBeDefined();
  });

  it('forgets a record after the TTL main uses too, and refuses a createdAt that does not match', () => {
    expect(CLOSED_PANES_TTL_MS).toBe(HISTORY_CLOSED_TTL_MS);
    let now = 0;
    const records = new DestroyedSessions(() => now);
    records.record(entry('p1'));
    expect(records.get('p1', 100)).toBeDefined();
    expect(records.get('p1', 101)).toBeUndefined();
    now = HISTORY_CLOSED_TTL_MS + 1;
    expect(records.get('p1')).toBeUndefined();
    expect(records.size).toBe(0);
  });

  it('forgets a record when a new session takes its id, and lists only live records', () => {
    let now = 0;
    const records = new DestroyedSessions(() => now);
    records.record(entry('p1'));
    records.record(entry('p2', 5));
    records.drop('p1');
    expect(records.get('p1')).toBeUndefined();
    expect([...records.entries()].map((e) => e.sessionId)).toEqual(['p2']);
    now = HISTORY_CLOSED_TTL_MS + 6;
    expect([...records.entries()]).toEqual([]);
  });

  it('keeps only the environment keys the transcript readers consult', () => {
    expect(transcriptEnv({ CLAUDE_CONFIG_DIR: '/c', GH_TOKEN: 'placeholder', PATH: '/bin', CODEX_HOME: '' })).toEqual({ CLAUDE_CONFIG_DIR: '/c' });
  });
});
