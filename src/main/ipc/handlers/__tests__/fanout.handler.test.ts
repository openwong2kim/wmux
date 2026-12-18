// normalizeRequest — titles·taskPrompts 인덱스 정렬 회귀 방지(3자 리뷰 발견: Codex).
//
// titles가 .filter()로 비문자열 항목을 압축하고 taskPrompts는 .map()으로 원본 인덱스를
// 보존하던 예전 구현은, titles에 비문자열이 섞이면 압축으로 인덱스가 밀려 다른 태스크의
// 프롬프트가 오배달됐다. 페어링 후 필터링으로 고쳤으므로 그 회귀를 여기서 고정한다.

import { describe, it, expect } from 'vitest';
import { markLedgerEnded, markPrChecks, normalizeRequest } from '../fanout.handler';
import { PR_GRADE_PENDING_STALE_MS } from '../../../../shared/botTask';

function baseRaw(overrides?: Record<string, unknown>) {
  return {
    idempotencyKey: 'k1',
    prompt: '',
    repoPath: '/repo',
    agentCmd: 'claude',
    verifiedWorkspaceId: 'ws-1',
    ...overrides,
  };
}

describe('normalizeRequest — titles/taskPrompts 인덱스 정렬 (§7 리뷰)', () => {
  it('titles에 비문자열이 섞여도 taskPrompts가 올바른 태스크와 페어링된다', () => {
    const res = normalizeRequest(
      baseRaw({ titles: ['A', null, 'B'], taskPrompts: ['pa', 'ignored', 'pb'] }),
    );
    if ('error' in res) throw new Error(`unexpected error: ${res.error}`);
    expect(res.titles).toEqual(['A', 'B']);
    // B는 원본 인덱스 2의 'pb'를 받아야 한다 — 압축된 titles[1]과 자리만 맞춰
    // taskPrompts[1]='ignored'를 받으면 오배달.
    expect(res.taskPrompts).toEqual(['pa', 'pb']);
  });

  it('정상 입력(비문자열 없음)은 그대로 정렬 유지', () => {
    const res = normalizeRequest(baseRaw({ titles: ['A', 'B'], taskPrompts: ['pa', 'pb'] }));
    if ('error' in res) throw new Error(`unexpected error: ${res.error}`);
    expect(res.titles).toEqual(['A', 'B']);
    expect(res.taskPrompts).toEqual(['pa', 'pb']);
  });

  it('taskPrompts가 아예 없으면 undefined(빈 배열과 구분)', () => {
    const res = normalizeRequest(baseRaw({ titles: ['A', 'B'] }));
    if ('error' in res) throw new Error(`unexpected error: ${res.error}`);
    expect(res.taskPrompts).toBeUndefined();
  });

  it('taskPrompts가 빈 배열로 명시되면 빈 배열 그대로 전달', () => {
    const res = normalizeRequest(baseRaw({ titles: ['A', 'B'], taskPrompts: [] }));
    if ('error' in res) throw new Error(`unexpected error: ${res.error}`);
    expect(res.taskPrompts).toEqual(['', '']);
  });

  it('repoPath 없으면 거부', () => {
    const res = normalizeRequest({ titles: ['A'] });
    expect('error' in res).toBe(true);
  });
});

describe('markLedgerEnded — FANOUT_LINEAGE tells the sidebar which tasks the ledger ended', () => {
  it('flags only answered entries whose ledger row ended; a failed read flags none', () => {
    const status: Record<string, string> = { 'ws-stop': 'cancelled', 'ws-fail': 'failed', 'ws-done': 'completed', 'ws-run': 'working', 'ws-rev': 'review_requested', 'ws-gone': 'cancelled' };
    const entry = () => ({ owner: 'ws-owner', at: 1 });
    const out = markLedgerEnded(
      { 'ws-stop': entry(), 'ws-fail': entry(), 'ws-done': entry(), 'ws-run': entry(), 'ws-rev': entry(), 'ws-none': entry(), 'ws-throw': entry() },
      (id) => {
        if (id === 'ws-throw') throw new Error('ledger down');
        return (status[id] ?? null) as never;
      },
    );
    expect(Object.keys(out).filter((id) => out[id].ledgerEnded)).toEqual(['ws-stop', 'ws-fail', 'ws-done']);
    // Never invents an entry from a ledger row: nesting reads these entries.
    expect(out['ws-gone']).toBeUndefined();
  });
});

describe('markPrChecks — FANOUT_LINEAGE tells Fleet a ready task still waits on its checks', () => {
  const HEAD = 'cccccccccccccccccccccccccccccccccccccccc';
  const PR = (n: number) => `https://github.com/acme/app/pull/${n}`;
  const g = (grade: string, prNumber: number, failing?: string[]) => ({ prNumber, headSha: HEAD, grade, at: 1, ...(failing ? { failing } : {}) });
  it('red over pending, only on an open task; green, none and an ended task add nothing; a failed read adds nothing', () => {
    const rows: Record<string, unknown> = {
      'ws-red': { status: 'review_requested', prGrades: { [PR(1)]: g('pending', 1), [PR(2)]: g('red', 2, ['lint']) } },
      'ws-run': { status: 'review_requested', prGrades: { [PR(1)]: g('green', 1), [PR(3)]: g('pending', 3) } },
      'ws-ok': { status: 'review_requested', prGrades: { a: g('green', 1), b: g('none', 2) } },
      'ws-done': { status: 'completed', prGrades: { a: g('red', 1, ['lint']) } },
      'ws-bare': { status: 'working' },
    };
    const entry = () => ({ owner: 'ws-owner', at: 1 });
    const out = markPrChecks(
      { 'ws-red': entry(), 'ws-run': entry(), 'ws-ok': entry(), 'ws-done': entry(), 'ws-bare': entry(), 'ws-none': entry(), 'ws-throw': entry() },
      (id) => {
        if (id === 'ws-throw') throw new Error('ledger down');
        return rows[id] as never;
      },
      { now: 60_000 },
    );
    expect(out['ws-red'].prChecks).toEqual({ grade: 'red', url: PR(2), prNumber: 2, headSha: HEAD, failing: ['lint'] });
    expect(out['ws-run'].prChecks).toEqual({ grade: 'pending', url: PR(3), prNumber: 3, headSha: HEAD });
    expect(Object.keys(out).filter((id) => out[id].prChecks)).toEqual(['ws-red', 'ws-run']);
  });

  it('a pending grade no watch followed to the end adds nothing, nor does anything while pull request status is off', () => {
    const row = { status: 'review_requested', prGrades: { [PR(3)]: { ...g('pending', 3), at: 0 } } } as never;
    const entry = () => ({ owner: 'ws-owner', at: 1 });
    expect(markPrChecks({ a: entry() }, () => row, { now: 60_000 }).a.prChecks?.grade).toBe('pending');
    expect(markPrChecks({ a: entry() }, () => row, { now: PR_GRADE_PENDING_STALE_MS + 1 }).a.prChecks).toBeUndefined();
    expect(markPrChecks({ a: entry() }, () => row, { now: 60_000, enabled: false }).a.prChecks).toBeUndefined();
  });
});
