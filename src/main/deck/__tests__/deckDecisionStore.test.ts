import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  raiseDecisionIfFree,
  hasBrainBlockingDecision,
  resolveDecision,
  clearDecision,
  clearResolvedDecision,
  loadWorkspaceDecision,
  loadWorkspaceDecisions,
  isMainOwnedDecision,
  hasPendingDecision,
  renderDecisionBlock,
  isDecisionStale,
  getDeckDecisionPath,
  onDecisionsChanged,
  DECISION_LIMITS,
  type WorkspaceDecision,
} from '../deckDecisionStore';
import { raiseDecision } from './fixtures/legacyDecision';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'wmux-decision-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('deckDecisionStore', () => {
  it('raiseDecisionIfFree raises only into an empty slot and never clobbers', async () => {
    const first = await raiseDecisionIfFree('ws-1', { question: 'Hand it off?', options: ['Yes', 'No'] }, dir);
    expect(first).toMatchObject({ question: 'Hand it off?', status: 'pending' });
    expect(await raiseDecisionIfFree('ws-1', { question: 'Second?' }, dir)).toBeNull();
    expect(loadWorkspaceDecision('ws-1', dir)!.id).toBe(first!.id);
    // A resolved answer not consumed yet holds the slot too.
    await resolveDecision('ws-1', first!.id, 'Yes', dir);
    expect(await raiseDecisionIfFree('ws-1', { question: 'Third?' }, dir)).toBeNull();
    expect(loadWorkspaceDecision('ws-1', dir)!.resolution).toBe('Yes');
    await clearResolvedDecision('ws-1', first!.id, dir);
    expect(await raiseDecisionIfFree('ws-1', { question: 'Now?' }, dir)).toMatchObject({ question: 'Now?' });
  });

  it('keeps an ask_person card\'s origin and key through a resolve and a reload', async () => {
    const d = await raiseDecisionIfFree('ws-1', { question: 'Ship it?', origin: 'ask_person', ref: 'h-1' }, dir);
    expect(isMainOwnedDecision(d)).toBe(true);
    await resolveDecision('ws-1', d!.id, 'Not now', dir);
    expect(loadWorkspaceDecision('ws-1', dir)).toMatchObject({ origin: 'ask_person', ref: 'h-1', status: 'resolved' });
    expect(isMainOwnedDecision(await raiseDecision('ws-2', { question: 'Brain?' }, dir))).toBe(false);
  });

  it('tells change listeners after every write, and a throwing listener breaks nothing', async () => {
    let calls = 0;
    const offBad = onDecisionsChanged(() => { throw new Error('boom'); });
    const off = onDecisionsChanged(() => { calls++; });
    const d = await raiseDecision('ws-1', { question: 'A or B?' }, dir);
    await resolveDecision('ws-1', d!.id, 'A', dir);
    await clearDecision('ws-1', dir);
    off();
    offBad();
    await raiseDecision('ws-1', { question: 'again?' }, dir);
    expect(calls).toBe(3);
  });

  it('raises a pending decision and loads it back', async () => {
    const d = await raiseDecision('ws-1', { question: 'A or B?', options: ['A', 'B'], context: 'ctx' }, dir);
    expect(d).toMatchObject({ question: 'A or B?', options: ['A', 'B'], status: 'pending' });
    expect(d!.id).toBeTruthy();
    expect(loadWorkspaceDecision('ws-1', dir)).toMatchObject({ status: 'pending' });
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
    expect(hasPendingDecision('ws-2', dir)).toBe(false);
  });

  it('survives a fresh read from disk (durability)', async () => {
    await raiseDecision('ws-1', { question: 'persist?' }, dir);
    // A brand-new load (as a fresh process would do) sees the pending decision.
    expect(loadWorkspaceDecision('ws-1', dir)).toMatchObject({ question: 'persist?', status: 'pending' });
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
  });

  it('resolves only on a matching id + still-pending, and stops being pending', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Q?' }, dir))!;
    // wrong id → no-op
    await resolveDecision('ws-1', 'not-the-id', 'X', dir);
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
    // empty answer → no-op
    await resolveDecision('ws-1', d.id, '   ', dir);
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
    // real resolve
    const r = await resolveDecision('ws-1', d.id, 'go with A', dir);
    expect(r).toMatchObject({ status: 'resolved', resolution: 'go with A' });
    expect(hasPendingDecision('ws-1', dir)).toBe(false);
    expect(loadWorkspaceDecision('ws-1', dir)!.status).toBe('resolved');
    // resolving again is a no-op (already resolved)
    await resolveDecision('ws-1', d.id, 'change', dir);
    expect(loadWorkspaceDecision('ws-1', dir)!.resolution).toBe('go with A');
  });

  it('clears a decision', async () => {
    await raiseDecision('ws-1', { question: 'Q?' }, dir);
    await clearDecision('ws-1', dir);
    expect(loadWorkspaceDecision('ws-1', dir)).toBeNull();
  });

  it('rejects bad workspace ids and caps oversized fields', async () => {
    expect(await raiseDecision('bad id!', { question: 'Q' }, dir)).toBeNull();
    expect(loadWorkspaceDecision('bad id!', dir)).toBeNull();
    const long = 'x'.repeat(5000);
    const d = (await raiseDecision(
      'ws-1',
      { question: long, options: Array.from({ length: 20 }, () => 'o'), context: long },
      dir,
    ))!;
    expect(d.question.length).toBe(DECISION_LIMITS.MAX_QUESTION_CHARS);
    expect(d.options.length).toBe(DECISION_LIMITS.MAX_OPTIONS);
    expect(d.context.length).toBe(DECISION_LIMITS.MAX_CONTEXT_CHARS);
  });

  it('a resolved record that lost its resolution loads back as pending (fail-closed)', async () => {
    writeFileSync(
      getDeckDecisionPath(dir),
      JSON.stringify({ 'ws-1': { id: 'x', question: 'Q', options: [], context: '', status: 'resolved', raisedAt: 1 } }),
    );
    expect(loadWorkspaceDecision('ws-1', dir)!.status).toBe('pending');
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
  });

  it('fails open on a torn file — no decision, never throws', () => {
    writeFileSync(getDeckDecisionPath(dir), '{ not json');
    expect(loadWorkspaceDecision('ws-1', dir)).toBeNull();
    expect(hasPendingDecision('ws-1', dir)).toBe(false);
  });

  it('renders pending and resolved blocks for the prompt seam', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Ship it?', options: ['yes', 'no'] }, dir))!;
    const pending = renderDecisionBlock(d);
    expect(pending).toContain('BLOCKED');
    expect(pending).toContain('yes | no');
    // A moot card is withdrawn by asking the operator to close it.
    expect(pending).toContain('ask them to close the card with Not needed');
    const r = (await resolveDecision('ws-1', d.id, 'yes', dir))!;
    const resolved = renderDecisionBlock(r);
    expect(resolved).toContain('RESOLVED');
    expect(resolved).toContain('yes');
  });

  it('a dismissed decision survives a reload and renders as no answer, never as an option', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Continue the old session?', options: ['yes', 'no'] }, dir))!;
    await resolveDecision('ws-1', d.id, '', dir, 'human', { dismissed: true });
    const loaded = loadWorkspaceDecision('ws-1', dir)!;
    expect(loaded).toMatchObject({ status: 'resolved', dismissed: true, resolvedBy: 'human' });
    const block = renderDecisionBlock(loaded);
    expect(block).toContain('DISMISSED');
    expect(block).not.toContain('the human decided');
    // A brain resolve can never carry the flag.
    const e = (await raiseDecision('ws-2', { question: 'Q?' }, dir))!;
    expect(await resolveDecision('ws-2', e.id, 'x', dir, 'brain', { dismissed: true })).not.toHaveProperty('dismissed');
  });

  it('resolveDecision returns null on a stale resolve (no double-transition kick)', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Q?' }, dir))!;
    expect(await resolveDecision('ws-1', d.id, 'answer', dir)).toMatchObject({ status: 'resolved' });
    // A second resolve of the now-resolved decision returns null so the caller
    // does not kick a duplicate resume turn (double-resume guard).
    expect(await resolveDecision('ws-1', d.id, 'again', dir)).toBeNull();
    expect(loadWorkspaceDecision('ws-1', dir)!.resolution).toBe('answer');
    // Wrong id → null, and the pending decision stays pending.
    const e = (await raiseDecision('ws-2', { question: 'Q2?' }, dir))!;
    expect(await resolveDecision('ws-2', 'wrong-id', 'x', dir)).toBeNull();
    expect(hasPendingDecision('ws-2', dir)).toBe(true);
    expect(e.id).toBeTruthy();
  });

  it('clearResolvedDecision consumes ONLY the matching resolved id, never a pending one', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Q?' }, dir))!;
    await resolveDecision('ws-1', d.id, 'answer', dir);
    // A different id must not clear it (guards the "turn that raised a new
    // decision deletes the resolution it never carried" P1).
    await clearResolvedDecision('ws-1', 'other-id', dir);
    expect(loadWorkspaceDecision('ws-1', dir)?.status).toBe('resolved');
    // The matching id clears it.
    await clearResolvedDecision('ws-1', d.id, dir);
    expect(loadWorkspaceDecision('ws-1', dir)).toBeNull();
    // Never clears a PENDING decision, even with a matching id.
    const p = (await raiseDecision('ws-2', { question: 'P?' }, dir))!;
    await clearResolvedDecision('ws-2', p.id, dir);
    expect(hasPendingDecision('ws-2', dir)).toBe(true);
  });

  it('renderDecisionBlock output is byte-identical to the pre-WP3 wording (no drift for existing callers)', async () => {
    // The stale variant is a SIBLING — the plain pending/resolved output must not
    // have shifted, or withLoopContext / the UI hydrate would see different text.
    const d = (await raiseDecision('ws-1', { question: 'Ship it?', options: ['yes', 'no'], context: 'why' }, dir))!;
    expect(renderDecisionBlock(d)).toBe(
      [
        '[decision] BLOCKED — you are waiting on a human decision and must NOT proceed:',
        '  Ship it?',
        '  options: yes | no',
        '  context: why',
        'Do not act until the human resolves this. If they just messaged you, they may be answering — otherwise wait.',
        'If their message or a lookup already answers it, say so in one line and ask them to close the card with Not needed.',
      ].join('\n'),
    );
  });
});

describe('isDecisionStale', () => {
  const pending = (raisedAt: number): WorkspaceDecision => ({
    id: 'd1',
    question: 'Q?',
    options: [],
    context: '',
    status: 'pending',
    raisedAt,
  });

  it('is false before the TTL elapses and true strictly after', () => {
    const ttl = 30 * 60_000;
    const d = pending(1_000_000);
    expect(isDecisionStale(d, ttl, 1_000_000)).toBe(false); // age 0
    expect(isDecisionStale(d, ttl, 1_000_000 + ttl)).toBe(false); // exactly TTL — not yet stale
    expect(isDecisionStale(d, ttl, 1_000_000 + ttl + 1)).toBe(true); // one ms past
  });

  it('a resolved decision is never stale', () => {
    const d: WorkspaceDecision = { ...pending(0), status: 'resolved', resolution: 'x', resolvedAt: 1 };
    expect(isDecisionStale(d, 1_000, 10_000_000)).toBe(false);
  });

  it('a non-positive / non-finite TTL is never stale (guards a misconfigured 0)', () => {
    expect(isDecisionStale(pending(0), 0, 10_000_000)).toBe(false);
    expect(isDecisionStale(pending(0), Number.NaN, 10_000_000)).toBe(false);
  });

  it('a raisedAt of 0 (lost clock) reads as stale immediately (conservative)', () => {
    expect(isDecisionStale(pending(0), 30 * 60_000, 30 * 60_000 + 1)).toBe(true);
  });
});

describe('resolution provenance (resolvedBy)', () => {
  it('defaults to human, tags brain when asked, and round-trips through sanitize', async () => {
    const d1 = (await raiseDecision('ws-1', { question: 'Q1?' }, dir))!;
    await resolveDecision('ws-1', d1.id, 'the human answer', dir);
    expect(loadWorkspaceDecision('ws-1', dir)).toMatchObject({ resolvedBy: 'human' });
    await clearDecision('ws-1', dir);

    const d2 = (await raiseDecision('ws-1', { question: 'Q2?' }, dir))!;
    await resolveDecision('ws-1', d2.id, 'per policy rule X, settled', dir, 'brain');
    // A fresh read from disk exercises sanitizeDecision — the tag must survive.
    expect(loadWorkspaceDecision('ws-1', dir)).toMatchObject({ resolvedBy: 'brain' });
  });
});

describe('renderDecisionBlock provenance (round 3)', () => {
  it('presents a brain self-resolution as the brain own answer, never the human', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Q?' }, dir))!;
    await resolveDecision('ws-1', d.id, 'per policy rule, settled', dir, 'brain');
    const block = renderDecisionBlock(loadWorkspaceDecision('ws-1', dir)!);
    expect(block).toContain('RESOLVED (self)');
    expect(block).toContain('YOURSELF');
    expect(block).not.toContain('the human decided');
  });

  it('keeps the human-resolved wording byte-identical for human resolutions', async () => {
    const d = (await raiseDecision('ws-1', { question: 'Q?' }, dir))!;
    await resolveDecision('ws-1', d.id, 'human answer', dir);
    const block = renderDecisionBlock(loadWorkspaceDecision('ws-1', dir)!);
    expect(block).toContain('the human decided: human answer');
    expect(block).not.toContain('(self)');
  });
});

describe('main-owned cards in the store', () => {
  it('drops a card Moa raised in an earlier version on load: nothing can answer it, so it frees its slot', async () => {
    writeFileSync(
      getDeckDecisionPath(dir),
      JSON.stringify({
        'ws-h': { id: 'h', question: 'Moa proposes…', options: ['Hand off', 'Edit', 'Cancel'], context: '', status: 'pending', raisedAt: 1, origin: 'moa-handoff', ref: 'h1' },
        'ws-g': { id: 'g', question: 'Approve the goal?', options: ['Approve'], context: 'x'.repeat(5000), status: 'pending', raisedAt: 1, origin: 'moa-goal' },
        'ws-i': [
          { id: 'i', question: 'Hand it off?', options: [], context: '', status: 'pending', raisedAt: 1, origin: 'issue-proposal', ref: 'issue:github.com/a/b#1' },
          { id: 'b', question: 'Brain asks?', options: [], context: '', status: 'pending', raisedAt: 1, threadId: 'task:t1' },
        ],
      }),
    );
    expect(loadWorkspaceDecision('ws-h', dir)).toBeNull();
    expect(loadWorkspaceDecision('ws-g', dir)).toBeNull();
    expect(loadWorkspaceDecisions('ws-i', dir).map((d) => d.id)).toEqual(['b']);
    expect(hasPendingDecision('ws-h', dir)).toBe(false);
    // The slot is free again: a new card goes up where the old one sat.
    expect(await raiseDecisionIfFree('ws-h', { question: 'Now?' }, dir)).toMatchObject({ question: 'Now?' });
  });
});

describe('hasBrainBlockingDecision', () => {
  it('a pending main-owned card blocks no wake but still counts as pending', () => {
    writeFileSync(
      getDeckDecisionPath(dir),
      JSON.stringify({
        'ws-1': { id: 'h', question: 'A bot asks?', options: [], context: '', status: 'pending', raisedAt: 1, origin: 'ask_person' },
        'ws-2': { id: 'q', question: 'Brain asks?', options: [], context: '', status: 'pending', raisedAt: 1 },
      }),
    );
    expect(hasBrainBlockingDecision('ws-1', dir)).toBe(false);
    expect(hasPendingDecision('ws-1', dir)).toBe(true);
    expect(hasBrainBlockingDecision('ws-2', dir)).toBe(true);
  });
});
