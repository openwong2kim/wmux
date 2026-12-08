// daemon.history.search: which panes a workspace's search reaches, the caps, and refs.
import { describe, it, expect } from 'vitest';
import { createHistoryRefCodec, createHistorySearch, type HistorySearchDeps } from '../historySearch';
import { DestroyedSessions } from '../destroyedSessions';
import { createSearchCursorCodec, SEARCH_LIMITS, SearchAdmission, SearchSlots, type HistoryEntry, type TurnSource } from '../../web/hostSearch';
import { HISTORY_RESULT_BYTES, HISTORY_TURN_BYTES, type HistoryAnswer, type HistorySearchAnswer, type HistoryTurnAnswer } from '../../../shared/historySearch';
import type { ManagedSession } from '../../DaemonSessionManager';
import type { TurnEvent } from '../../../shared/transcript/turnEvents';

const NOW = Date.parse('2026-12-06T12:00:00Z');

function session(id: string, opts: { state?: string; createdAt?: string; cwd?: string; agent?: string; env?: Record<string, string> } = {}): ManagedSession {
  return {
    meta: {
      id,
      state: opts.state ?? 'attached',
      env: opts.env ?? {},
      lastActivity: '2026-12-06T11:00:00Z',
      createdAt: opts.createdAt ?? '2026-12-06T10:00:00Z',
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      lastDetectedAgent: opts.agent ?? 'claude',
    },
  } as unknown as ManagedSession;
}

const user = (id: string, text: string, ts = NOW - 1000): TurnEvent => ({ kind: 'user_text', id, text, ts } as TurnEvent);
const said = (id: string, text: string, ts = NOW - 900): TurnEvent => ({ kind: 'assistant_text', id, text, ts } as TurnEvent);

/**
 * A transcript read newest page first, one event per line, line ends 100
 * apart. `before` starts the read there, as the projector's window does.
 */
function fileSource(events: TurnEvent[], pageSize = 1000, before?: number): TurnSource {
  const ends = events.map((_, i) => (i + 1) * 100);
  let upto = before === undefined ? events.length : ends.filter((end) => end <= before).length;
  const readableEnd = events.length * 100;
  return {
    kind: 'file',
    next: () => {
      const from = Math.max(0, upto - pageSize);
      const page = { events: events.slice(from, upto), lineEnds: ends.slice(from, upto), bytes: (upto - from) * 100, done: from === 0, readableEnd };
      upto = from;
      return page;
    },
    cursorFor: (lineEnd) => `web-cursor-${lineEnd}`,
  };
}

function setup(over: Omit<Partial<HistorySearchDeps>, 'sessions'> & { transcripts?: Record<string, TurnEvent[]>; sessions?: ManagedSession[]; closedTranscripts?: Record<string, TurnEvent[]>; reads?: string[]; windows?: unknown[] } = {}) {
  const transcripts = over.transcripts ?? {};
  const sessions = over.sessions ?? [];
  const slots = over.slots ?? new SearchSlots();
  const refs = over.refs ?? createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW);
  const handle = createHistorySearch({
    sessions: () => sessions,
    turns: async (id, window) => { over.windows?.push(window); return transcripts[id] ? fileSource(transcripts[id], 1000, window?.before) : { kind: 'skip', reason: 'none' }; },
    ...(over.destroyed ? { destroyed: over.destroyed } : {}),
    destroyedTurns: async (id) => {
      over.reads?.push(id);
      const events = over.closedTranscripts?.[id];
      return events ? fileSource(events) : { kind: 'skip', reason: 'none' };
    },
    history: over.history,
    slots,
    admission: over.admission ?? new SearchAdmission(() => NOW, 100, 1, 4),
    refs,
    now: () => NOW,
  });
  return { handle, slots, refs, sessions };
}

const scopeA = { workspaceId: 'ws-a', live: ['a1', 'brain-1'], closed: ['a-closed', 'b-live'] };
const asSearch = (r: HistoryAnswer) => { expect(r.ok).toBe(true); return r as HistorySearchAnswer; };

describe('history search scope', () => {
  const sessions = [
    session('a1'),
    session('a-closed', { state: 'dead' }),
    session('b-live'),
    session('b1'),
    session('brain-1'),
  ];
  const transcripts = Object.fromEntries(['a1', 'a-closed', 'b-live', 'b1', 'brain-1'].map((id) => [id, [user(`${id}-u`, `deploy token from ${id}`)]]));

  it('reaches live panes and closed tombstones of the workspace, never another workspace or a brain pane', async () => {
    const { handle } = setup({ sessions, transcripts });
    const r = asSearch(await handle({ ...scopeA, query: 'deploy token', scope: 'turns' }));
    expect(r.results.map((h) => h.paneId).sort()).toEqual(['a-closed', 'a1']);
    // A "closed" id whose session is still live is somebody else's live pane.
    expect(r.results.find((h) => h.paneId === 'b-live')).toBeUndefined();
  });

  it('a closed pane hit carries alive=false and a ref', async () => {
    const { handle } = setup({ sessions, transcripts });
    const r = asSearch(await handle({ ...scopeA, query: 'from a-closed' }));
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ kind: 'turn', paneId: 'a-closed', alive: false });
    expect(r.results[0].ref).toMatch(/^h1\./);
  });

  it('a plain shell pane with no conversation does not make the answer truncated', async () => {
    const { handle } = setup({ sessions: [...sessions, session('shell')], transcripts });
    const r = asSearch(await handle({ ...scopeA, live: ['a1', 'shell'], query: 'deploy token', scope: 'turns' }));
    expect(r.skippedCount).toBe(1);
    expect(r.truncated).toBe(false);
  });

  it('leaves out a ref that would be longer than a ref may be', async () => {
    const { handle } = setup({ sessions, transcripts: { a1: [user('x'.repeat(1200), 'deploy token')] } });
    const r = asSearch(await handle({ ...scopeA, query: 'deploy token' }));
    expect(r.results).toHaveLength(1);
    expect(r.results[0].ref).toBeUndefined();
  });

  it("never returns another workspace's run history", async () => {
    const history: HistoryEntry[] = [
      { id: 'r1', sessionId: 'b1', workspace: 'B', agent: 'codex', at: NOW, summary: 'secret rollout plan' },
      { id: 'r2', sessionId: 'a1', workspace: 'A', agent: 'claude', at: NOW, summary: 'rollout plan for A' },
    ];
    const { handle } = setup({ sessions, transcripts, history: () => history });
    const r = asSearch(await handle({ ...scopeA, query: 'rollout plan', scope: 'sessions' }));
    expect(r.results.map((h) => h.paneId)).toEqual(['a1']);
  });

  it('caps the count and the UTF-8 bytes, with long cwds and multibyte snippets', async () => {
    const many = Array.from({ length: 30 }, (_, i) => session(`m${i}`, { cwd: `/${'디렉터리'.repeat(400)}/${'😀'.repeat(300)}${i}`, agent: '에이전트'.repeat(100) }));
    const big = Object.fromEntries(many.map((s) => [s.meta.id, [user(`${s.meta.id}-u`, `${'한글 😀 '.repeat(60)}needle ${'한글 😀 '.repeat(60)}`)]]));
    const { handle } = setup({ sessions: many, transcripts: big });
    const ids = many.map((s) => s.meta.id);
    const capped = asSearch(await handle({ workspaceId: 'ws-a', live: ids, closed: [], query: 'needle', limit: 50 }));
    // Twenty hits of this size exceed the byte cap, so fewer come back.
    expect(capped.results.length).toBeLessThan(20);
    expect(capped.results.length).toBeGreaterThan(0);
    expect(capped.truncated).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(capped), 'utf8');
    expect(bytes).toBeLessThanOrEqual(HISTORY_RESULT_BYTES);
    for (const hit of capped.results) {
      expect(hit.cwd!.length).toBeLessThanOrEqual(512);
      expect(hit.title.length).toBeLessThanOrEqual(200);
      expect(Buffer.from(hit.snippet, 'utf8').toString('utf8')).toBe(hit.snippet);
    }
    const few = asSearch(await handle({ workspaceId: 'ws-a', live: ids, closed: [], query: 'needle', limit: 3 }));
    expect(few.results).toHaveLength(3);
  });

  it('refuses a malformed scope and a call with both or neither of query and ref', async () => {
    const { handle } = setup({ sessions, transcripts });
    expect(await handle({ workspaceId: 'ws-a', live: 'a1', query: 'xx' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await handle({ ...scopeA })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await handle({ ...scopeA, query: 'xx', ref: 'h1.x.y' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });
});

describe('history refs', () => {
  const conversation = [
    user('u1', 'first question'),
    said('a1', 'first answer'),
    user('u2', 'how do we rotate the signing key?'),
    said('a2', 'Rotate it with\nwmux keys rotate'),
    said('a3', 'then restart the daemon'),
    user('u3', 'thanks'),
  ];
  const sessions = [session('a1'), session('a-closed', { state: 'dead' })];

  async function refFor(handle: ReturnType<typeof setup>['handle'], query: string) {
    const r = asSearch(await handle({ ...scopeA, query, scope: 'turns' }));
    expect(r.results[0]?.ref).toBeDefined();
    return r.results[0].ref!;
  }

  it('reads the whole turn back, from its user message to the next one, line breaks kept', async () => {
    const { handle } = setup({ sessions, transcripts: { 'a-closed': conversation } });
    const ref = await refFor(handle, 'wmux keys rotate');
    const turn = (await handle({ ...scopeA, ref })) as HistoryTurnAnswer;
    expect(turn).toMatchObject({ ok: true, mode: 'turn', paneId: 'a-closed', alive: false, truncated: false, startsEarlier: false });
    expect(turn.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'how do we rotate the signing key?'],
      ['assistant', 'Rotate it with\nwmux keys rotate'],
      ['assistant', 'then restart the daemon'],
    ]);
  });

  it("starts a ref's read one page past the turn's place, not at the end of the file", async () => {
    const windows: unknown[] = [];
    const { handle } = setup({ sessions, transcripts: { a1: conversation }, windows });
    const ref = await refFor(handle, 'wmux keys rotate');
    windows.length = 0;
    await handle({ ...scopeA, ref });
    expect(windows).toEqual([{ before: 400 + 256 * 1024 }]);
  });

  it("reads forward for a turn's tail that lies past the first window", async () => {
    const tools = Array.from({ length: 3000 }, (_, i) => ({ kind: 'tool_use', id: `t${i}`, name: 'Read', input: {} } as unknown as TurnEvent));
    const long = [user('u1', 'find the needle'), said('n1', 'looking for the needle'), ...tools, said('done', 'here is the answer'), user('u2', 'next')];
    const { handle } = setup({ sessions, transcripts: { a1: long } });
    const turn = (await handle({ ...scopeA, ref: await refFor(handle, 'looking for the needle') })) as HistoryTurnAnswer;
    expect(turn.messages.map((m) => m.text)).toEqual(['find the needle', 'looking for the needle', 'here is the answer']);
    expect(turn.truncated).toBe(false);
  });

  it('budgets turn text by its escaped size, keeping a cut message', async () => {
    const heavy = [user('u1', 'needle please'), said('a1', '\\\n'.repeat(15_000))]; // 30 kB raw: fits, but twice that once escaped
    const { handle } = setup({ sessions, transcripts: { a1: heavy } });
    const turn = (await handle({ ...scopeA, ref: await refFor(handle, 'needle please') })) as HistoryTurnAnswer;
    expect(turn.truncated).toBe(true);
    expect(turn.messages).toHaveLength(2);
    const escaped = turn.messages.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m.text), 'utf8') - 2, 0);
    expect(escaped).toBeLessThanOrEqual(HISTORY_TURN_BYTES);
  });

  it('cuts a long turn at the byte cap on a code point boundary', async () => {
    const long = [user('u1', 'tell me'), said('a1', `needle ${'😀'.repeat(HISTORY_TURN_BYTES)}`)];
    const { handle } = setup({ sessions, transcripts: { a1: long } });
    const turn = (await handle({ ...scopeA, ref: await refFor(handle, 'needle') })) as HistoryTurnAnswer;
    expect(turn.truncated).toBe(true);
    const total = turn.messages.reduce((n, m) => n + Buffer.byteLength(m.text, 'utf8'), 0);
    expect(total).toBeLessThanOrEqual(HISTORY_TURN_BYTES);
    expect(turn.messages[1].text.endsWith('\ud83d')).toBe(false);
  });

  it('refuses a ref used from another workspace', async () => {
    const { handle } = setup({ sessions, transcripts: { a1: conversation } });
    const ref = await refFor(handle, 'wmux keys rotate');
    expect(await handle({ workspaceId: 'ws-b', live: ['a1'], closed: [], ref })).toMatchObject({ ok: false, error: { code: 'NOT_IN_SCOPE' } });
  });

  it('refuses a ref signed with another key, a forged one, an expired one and a web search cursor', async () => {
    const { handle } = setup({ sessions, transcripts: { a1: conversation } });
    const other = createHistoryRefCodec(Buffer.alloc(32, 2), () => NOW);
    const foreign = other.encode({ w: 'ws-a', s: 'a1', c: Date.parse('2026-12-06T10:00:00Z'), e: 'a2', p: 400 });
    const expired = createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW - 25 * 60 * 60 * 1000)
      .encode({ w: 'ws-a', s: 'a1', c: Date.parse('2026-12-06T10:00:00Z'), e: 'a2', p: 400 });
    const genuine = await refFor(handle, 'wmux keys rotate');
    const [, payload, mac] = genuine.split('.');
    const edited = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    edited.w = 'ws-a';
    edited.s = 'a-closed';
    const forged = `h1.${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${mac}`;
    const webCodec = createSearchCursorCodec(Buffer.alloc(32, 1));
    const webCursor = webCodec.encode({ query: 'rotate', scopes: ['turns'], limit: 10, cursor: null },
      { at: NOW, order: 0, sessionId: 'a1', kind: 'turn', pos: 400, id: 'a2' });
    for (const ref of [foreign, expired, forged, webCursor, `h1.${webCursor}`, 'x'.repeat(2000)]) {
      expect(await handle({ ...scopeA, ref })).toMatchObject({ ok: false, error: { code: 'STALE_REF' } });
    }
  });

  it('refuses a ref whose pane id now names a new pane', async () => {
    const first = setup({ sessions: [session('a1', { createdAt: '2026-12-06T10:00:00Z' })], transcripts: { a1: conversation } });
    const ref = await refFor(first.handle, 'wmux keys rotate');
    const again = setup({ sessions: [session('a1', { createdAt: '2026-12-06T11:30:00Z' })], transcripts: { a1: conversation }, refs: first.refs });
    expect(await again.handle({ ...scopeA, ref })).toMatchObject({ ok: false, error: { code: 'NOT_IN_SCOPE' } });
  });

  it('answers stale-ref when the turn moved', async () => {
    const transcripts: Record<string, TurnEvent[]> = { a1: conversation };
    const { handle } = setup({ sessions, transcripts });
    const ref = await refFor(handle, 'wmux keys rotate');
    transcripts.a1 = [user('u0', 'inserted'), ...conversation];
    expect(await handle({ ...scopeA, ref })).toMatchObject({ ok: false, error: { code: 'STALE_REF' } });
  });
});

describe('history search admission', () => {
  it('shares the daemon-wide slots with the web search: two running web searches leave none', async () => {
    const slots = new SearchSlots();
    const { handle } = setup({ sessions: [session('a1')], transcripts: { a1: [user('u', 'needle')] }, slots });
    expect(slots.take()).toBe(true);
    expect(slots.take()).toBe(true);
    expect(await handle({ ...scopeA, query: 'needle' })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    slots.release();
    expect(asSearch(await handle({ ...scopeA, query: 'needle' })).results).toHaveLength(1);
    expect(slots.inFlight).toBe(1);
  });

  it('limits how often one workspace searches', async () => {
    const { handle } = setup({ sessions: [session('a1')], transcripts: { a1: [user('u', 'needle')] }, admission: new SearchAdmission(() => NOW, 1, 60_000, 1) });
    expect((await handle({ ...scopeA, query: 'needle' })).ok).toBe(true);
    expect(await handle({ ...scopeA, query: 'needle' })).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect((await handle({ workspaceId: 'ws-b', live: ['a1'], closed: [], query: 'needle' })).ok).toBe(true);
  });
});


describe('closed panes whose session was destroyed', () => {
  const CREATED = Date.parse('2026-12-06T09:00:00Z');
  const TRANSCRIPT_PATH = '/accounts/a/projects/-w/11111111-2222-4333-8444-555566667777.jsonl';
  const conversation = [user('u1', 'how do we rotate the signing key?'), said('a1', 'Rotate it with wmux keys rotate-zebra'), user('u2', 'thanks')];
  function records() {
    const r = new DestroyedSessions(() => NOW);
    for (const id of ['x-closed', 'other-ws-closed']) {
      // Each closed pane had its own conversation file.
      const file = id === 'x-closed' ? TRANSCRIPT_PATH : TRANSCRIPT_PATH.replace('/-w/', '/-other/');
      r.record({ sessionId: id, createdAt: CREATED, agent: 'claude', cwd: '/work', at: NOW - 1000, env: { CLAUDE_CONFIG_DIR: '/accounts/a' },
        binding: { agent: 'claude', sessionId: '11111111-2222-4333-8444-555566667777', cwd: '/work', ts: 1, transcriptPath: file }, size: 300 });
    }
    return r;
  }
  const closedTranscripts = { 'x-closed': conversation, 'other-ws-closed': conversation };
  const scopeZ = { workspaceId: 'ws-a', live: ['z'], closed: ['x-closed'] };

  it('finds a closed pane from another pane of its workspace, alive false, and its ref reads the turn', async () => {
    const reads: string[] = [];
    const { handle } = setup({ sessions: [session('z')], destroyed: records(), closedTranscripts, reads });
    const r = asSearch(await handle({ ...scopeZ, query: 'rotate-zebra' }));
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ kind: 'turn', paneId: 'x-closed', alive: false, agent: 'claude' });
    const turn = (await handle({ ...scopeZ, ref: r.results[0].ref })) as HistoryTurnAnswer;
    expect(turn).toMatchObject({ ok: true, mode: 'turn', paneId: 'x-closed', alive: false });
    expect(turn.messages.map((m) => m.text)).toEqual(['how do we rotate the signing key?', 'Rotate it with wmux keys rotate-zebra']);
    expect(reads.every((id) => id === 'x-closed')).toBe(true);
    // Neither answer carries the transcript path or the account folder.
    for (const body of [JSON.stringify(r), JSON.stringify(turn)]) {
      expect(body).not.toContain(TRANSCRIPT_PATH);
      expect(body).not.toContain('/accounts/a');
    }
    // Nor does the ref.
    expect(Buffer.from(r.results[0].ref!.split('.')[1], 'base64url').toString('utf8')).not.toContain('accounts');
  });

  it('never reads a record main did not send as closed in the caller workspace', async () => {
    const reads: string[] = [];
    const { handle } = setup({ sessions: [session('z')], destroyed: records(), closedTranscripts, reads });
    const r = asSearch(await handle({ workspaceId: 'ws-a', live: ['z'], closed: [], query: 'rotate-zebra' }));
    expect(r.results).toEqual([]);
    expect(reads).toEqual([]);
    const forged = createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW).encode({ w: 'ws-a', s: 'other-ws-closed', c: CREATED, e: 'a1', p: 200 });
    expect(await handle({ ...scopeZ, ref: forged })).toMatchObject({ ok: false, error: { code: 'NOT_IN_SCOPE' } });
    expect(reads).toEqual([]);
  });

  it('does not use a record for an id the session manager holds again', async () => {
    const reads: string[] = [];
    const { handle } = setup({ sessions: [session('z'), session('x-closed')], destroyed: records(), closedTranscripts, reads });
    const r = asSearch(await handle({ ...scopeZ, query: 'rotate-zebra' }));
    expect(r.results).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("keeps a closed pane's run history even without a transcript record, never another pane's", async () => {
    const history: HistoryEntry[] = [
      { id: 'r1', sessionId: 'no-record', workspace: 'A', agent: 'opencode', at: NOW, summary: 'migrated the billing tables' },
      { id: 'r2', sessionId: 'elsewhere', workspace: 'B', agent: 'codex', at: NOW, summary: 'migrated the billing tables' },
    ];
    const { handle } = setup({ sessions: [session('z')], destroyed: records(), history: () => history });
    const r = asSearch(await handle({ workspaceId: 'ws-a', live: ['z'], closed: ['no-record'], query: 'billing tables', scope: 'sessions' }));
    expect(r.results.map((h) => [h.paneId, h.alive])).toEqual([['no-record', false]]);
  });

  it("drops a closed pane's hits when its file turns out to be replaced mid-read", async () => {
    const pages = [
      { events: [user('late', 'rotate-zebra late')], lineEnds: [300], bytes: 100, done: false },
      { events: [], lineEnds: [], bytes: 0, done: true, replaced: true as const },
    ];
    const handle = createHistorySearch({
      sessions: () => [session('z')],
      turns: async () => ({ kind: 'skip', reason: 'none' }),
      destroyed: records(),
      destroyedTurns: async () => ({ kind: 'file', next: () => pages.shift() ?? null }),
      slots: new SearchSlots(),
      admission: new SearchAdmission(() => NOW, 100, 1, 4),
      refs: createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW),
      now: () => NOW,
    });
    const r = asSearch(await handle({ ...scopeZ, query: 'rotate-zebra' }));
    expect(r.results).toEqual([]);
    expect(r.truncated).toBe(true);
  });

  it('refuses a ref whose createdAt does not match the record', async () => {
    const { handle, refs } = setup({ sessions: [session('z')], destroyed: records(), closedTranscripts });
    const stale = refs.encode({ w: 'ws-a', s: 'x-closed', c: CREATED + 1, e: 'a1', p: 200 });
    expect(await handle({ ...scopeZ, ref: stale })).toMatchObject({ ok: false, error: { code: 'NOT_IN_SCOPE' } });
  });
});

describe('a transcript shared with a pane outside the workspace', () => {
  const FILE = '/accounts/a/projects/-w/11111111-2222-4333-8444-555566667777.jsonl';
  // P in A ran the session; the user resumed it in Q in B, which wrote on.
  const shared = [user('u1', 'p asked in A'), said('a1', 'p answer in A'), user('u2', 'q asks in B'), said('a2', 'the b-secret is 42')];
  const bindings: Record<string, { transcriptPath: string; ts: number }> = { p: { transcriptPath: FILE, ts: 1 }, q: { transcriptPath: FILE, ts: 2 } };
  const make = (over: Partial<HistorySearchDeps> = {}) => createHistorySearch({
    sessions: () => [session('p'), session('q'), session('z')],
    turns: async (id) => (id === 'z' ? { kind: 'skip', reason: 'none' } : fileSource(shared)),
    bindingOf: (id) => bindings[id],
    slots: new SearchSlots(),
    admission: new SearchAdmission(() => NOW, 100, 1, 4),
    refs: createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW),
    now: () => NOW,
    ...over,
  });
  const scopeA = { workspaceId: 'ws-a', live: ['p', 'z'], closed: [] };
  const forgedRef = (s: string) => createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW)
    .encode({ w: 'ws-a', s, c: Date.parse('2026-12-06T10:00:00Z'), e: 'a2', p: 400 });

  it('never returns what the other pane wrote, by snippet or by ref', async () => {
    const handle = make();
    const r = asSearch(await handle({ ...scopeA, query: 'b-secret' }));
    expect(JSON.stringify(r)).not.toContain('b-secret');
    expect(r.skippedCount).toBeGreaterThanOrEqual(1);
    expect(await handle({ ...scopeA, ref: forgedRef('p') })).toMatchObject({ ok: false, error: { code: 'NOT_IN_SCOPE' } });
  });

  it('also when the other pane has closed, and when this pane has', async () => {
    const records = new DestroyedSessions(() => NOW);
    records.record({ sessionId: 'q-closed', createdAt: 1, binding: { agent: 'claude', sessionId: 's', cwd: '/w', ts: 5, transcriptPath: FILE }, size: 400, env: {}, at: NOW });
    records.record({ sessionId: 'p-closed', createdAt: 1, binding: { agent: 'claude', sessionId: 's', cwd: '/w', ts: 3, transcriptPath: FILE }, size: 400, env: {}, at: NOW });
    const handle = make({ sessions: () => [session('z')], destroyed: records, destroyedTurns: async () => fileSource(shared), bindingOf: () => undefined });
    const r = asSearch(await handle({ workspaceId: 'ws-a', live: ['z'], closed: ['p-closed'], query: 'b-secret' }));
    expect(JSON.stringify(r)).not.toContain('b-secret');
  });

  it('a pane whose transcript no one else bound is read as before', async () => {
    const handle = make({ bindingOf: (id) => (id === 'p' ? bindings.p : undefined) });
    const r = asSearch(await handle({ ...scopeA, query: 'p answer' }));
    expect(r.results.map((h) => h.paneId)).toEqual(['p']);
  });
});

describe('closed-pane record identity, the turn cap and the read deadline', () => {
  it('reads a closed pane only through the record taken from that pane', async () => {
    const calls: Array<number | undefined> = [];
    const records = new DestroyedSessions(() => NOW);
    records.record({ sessionId: 'x', createdAt: 77, binding: { agent: 'claude', sessionId: 's', cwd: '/w', ts: 1, transcriptPath: '/t.jsonl' }, size: 400, env: {}, at: NOW });
    const handle = createHistorySearch({
      sessions: () => [], turns: async () => ({ kind: 'skip', reason: 'none' }), destroyed: records,
      destroyedTurns: async (_id, _w, createdAt) => { calls.push(createdAt); return fileSource([user('u', 'needle')]); },
      slots: new SearchSlots(), admission: new SearchAdmission(() => NOW, 100, 1, 4), refs: createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW), now: () => NOW,
    });
    await handle({ workspaceId: 'ws-a', live: [], closed: ['x'], query: 'needle' });
    expect(calls).toEqual([77]);
  });

  it('charges each whole message, so many short messages stay within the cap', async () => {
    const chatter = [user('u1', 'needle start'), ...Array.from({ length: 3000 }, (_, i) => said(`a${i}`, 'x'))];
    const { handle } = setup({ sessions: [session('a1')], transcripts: { a1: chatter } });
    const r = asSearch(await handle({ workspaceId: 'ws-a', live: ['a1'], closed: [], query: 'needle start' }));
    const turn = (await handle({ workspaceId: 'ws-a', live: ['a1'], closed: [], ref: r.results[0].ref })) as HistoryTurnAnswer;
    expect(turn.truncated).toBe(true);
    const charged = turn.messages.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m), 'utf8') + 1, 0);
    expect(charged).toBeLessThanOrEqual(HISTORY_TURN_BYTES);
  });

  it('gives up on a ref read that outlasts the read budget', async () => {
    let stall = false;
    const handle = createHistorySearch({
      sessions: () => [session('a1')],
      turns: async () => (stall ? new Promise<TurnSource>(() => undefined) : fileSource([user('u', 'needle'), said('a', 'answer')])),
      slots: new SearchSlots(), admission: new SearchAdmission(() => NOW, 100, 1, 4), refs: createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW),
      now: () => Date.now(), limits: { ...SEARCH_LIMITS, budgetMs: 40 },
    });
    const r = asSearch(await handle({ workspaceId: 'ws-a', live: ['a1'], closed: [], query: 'needle' }));
    stall = true;
    expect(await handle({ workspaceId: 'ws-a', live: ['a1'], closed: [], ref: r.results[0].ref })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
  });
});

/**
 * A transcript of byte-sized lines read like the projector reads it: a window
 * of TAIL bytes ending at `before`, its first line dropped unless it starts at
 * 0 (the seek lands inside a line), and a line that crosses `before` dropped.
 */
function byteSource(lines: Array<{ event: TurnEvent; bytes: number }>, before?: number): TurnSource {
  const TAIL = 256 * 1024;
  const starts: number[] = [];
  let total = 0;
  for (const line of lines) { starts.push(total); total += line.bytes; }
  let cur = before === undefined ? total : Math.min(before, total);
  return {
    kind: 'file',
    next: () => {
      const winStart = Math.max(0, cur - TAIL);
      const picked = lines.map((line, i) => ({ line, start: starts[i], end: starts[i] + line.bytes }))
        .filter((l) => (winStart === 0 ? l.start >= 0 : l.start > winStart) && l.end <= cur);
      const head = picked.length ? picked[0].start : winStart;
      const page = { events: picked.map((l) => l.line.event), lineEnds: picked.map((l) => l.end), bytes: cur - head, done: winStart === 0, readableEnd: total };
      cur = head;
      return page;
    },
  };
}

describe("a turn's tail read across window edges", () => {
  it('keeps a line that crosses the edge between two forward windows', async () => {
    const TAIL = 256 * 1024;
    const tool = (i: number) => ({ kind: 'tool_use', id: `t${i}`, name: 'Read', input: {} } as unknown as TurnEvent);
    // The answer line starts 50 bytes before the first window's end (ref + TAIL).
    const lines = [
      { event: user('u1', 'find the needle'), bytes: 100 },
      { event: said('n1', 'looking for the needle'), bytes: 100 },
      ...Array.from({ length: 262 }, (_, i) => ({ event: tool(i), bytes: 1000 })),
      { event: tool(999), bytes: 94 },
      { event: said('done', 'here is the answer'), bytes: 100 },
      { event: user('u2', 'next question'), bytes: 100 },
      // More conversation after, so no window is clamped to the end of the file.
      ...Array.from({ length: 300 }, (_, i) => ({ event: tool(2000 + i), bytes: 1000 })),
    ];
    expect(lines.reduce((n, l) => n + l.bytes, 0)).toBeGreaterThan(200 + TAIL);
    const handle = createHistorySearch({
      sessions: () => [session('a1')],
      turns: async (_id, window) => byteSource(lines, window?.before),
      slots: new SearchSlots(), admission: new SearchAdmission(() => NOW, 100, 1, 4),
      refs: createHistoryRefCodec(Buffer.alloc(32, 1), () => NOW), now: () => NOW,
    });
    const scope = { workspaceId: 'ws-a', live: ['a1'], closed: [] };
    const r = asSearch(await handle({ ...scope, query: 'looking for the needle' }));
    const turn = (await handle({ ...scope, ref: r.results[0].ref })) as HistoryTurnAnswer;
    expect(turn.messages.map((m) => m.text)).toEqual(['find the needle', 'looking for the needle', 'here is the answer']);
    expect(turn.truncated).toBe(false);
  });
});
