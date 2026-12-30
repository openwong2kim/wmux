// The browser build's terminal bridge (webPty.ts) and viewer parser hooks
// (viewerParser.ts): stream rationing and back-off, the snapshot → replay
// contract, tickets, the input queue (replay wait, failure halts, receipts),
// the grant re-read, and — with a REAL xterm parser (@xterm/headless) — that a
// viewer answers no terminal query and disarms a dead TUI's mouse mode without
// touching ?2004.
import { describe, it, expect, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { createWebPty, newTerminalTarget, snapshotTail, STREAM_FAIL_LIMIT, WEB_LIVE_STREAM_CAP, type WebPtyDeps } from '../webPty';
import { installViewerParser } from '../viewerParser';
import { encodeStreamFrame } from '../../../daemon/web/paneStreamSender';
import type { WebCredential } from '../webCredential';
import { staleReplayResetLevel } from '../../../shared/terminal/staleReplayModeReset';
import { deliberateSleep } from '../../../test-utils/waitFor';

type Listener = (ev: MessageEvent) => void;

class FakeEventSource {
  static all: FakeEventSource[] = [];
  readyState = 1;
  onerror: ((ev: Event) => unknown) | null = null;
  closed = false;
  private listeners = new Map<string, Listener[]>();
  constructor(readonly url: string) { FakeEventSource.all.push(this); }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close(): void { this.closed = true; this.readyState = 2; }
  emit(type: string, data: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ data } as MessageEvent);
  }
  fail(): void { this.readyState = 2; this.onerror?.(new Event('error')); }
}

const openStreams = () => FakeEventSource.all.filter((e) => !e.closed);
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
// setImmediate, not setTimeout(0): the rationing test flushes ~400 times, and
// each timer wait (>= 1 ms, coarser on Windows) pushed it past 5 s on CI.
const flush = () => new Promise((r) => setImmediate(r));
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

type Reply = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

function make(opts: { operator?: boolean; credential?: WebCredential; reply?: Reply; deps?: Partial<WebPtyDeps> } = {}) {
  FakeEventSource.all = [];
  const calls: { url: string; method: string; body?: unknown; headers?: Record<string, string>; redirect?: RequestRedirect }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body, headers: init?.headers as Record<string, string>, redirect: init?.redirect });
    const custom = opts.reply?.(url, init);
    if (custom) return custom;
    if (url === '/api/stream-ticket') return new Response(JSON.stringify({ ticket: 'tk', expiresAt: Date.now() + 120_000 }), { status: 200 });
    return new Response('{}', { status: 200 });
  });
  const hub = createWebPty({
    credential: opts.credential ?? (opts.operator ? { kind: 'operator', token: 'secret' } : { kind: 'device', token: 'dev1.secret' }),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    createEventSource: (url) => new FakeEventSource(url),
    ...opts.deps,
  });
  const inputs = () => calls.filter((c) => c.url.startsWith('/api/input'));
  return { hub, calls, inputs };
}

async function showLive(hub: ReturnType<typeof createWebPty>, id: string): Promise<boolean> {
  const granted = hub.request(id);
  hub.pty.setViewerVisibility(id, true);
  await flush();
  return granted;
}

describe('live stream rationing', () => {
  it('never holds more than the cap open, across shows, hides, swaps and repeats', async () => {
    const { hub } = make();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const id of ids) await showLive(hub, id);
    expect(openStreams()).toHaveLength(WEB_LIVE_STREAM_CAP);
    expect(hub.liveIds()).toEqual(['a', 'b', 'c', 'd']);

    hub.activate('e');
    await flush();
    expect(hub.liveIds()).toEqual(['b', 'c', 'd', 'e']);
    expect(openStreams().some((e) => e.url.includes('session=a'))).toBe(false);

    hub.release('b');
    await flush();
    expect(hub.liveIds()).toContain('f');

    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 400; i++) {
      const id = ids[Math.floor(rnd() * ids.length)];
      const op = rnd();
      if (op < 0.3) hub.release(id);
      else if (op < 0.6) hub.request(id);
      else if (op < 0.8) hub.activate(id);
      else hub.pty.setViewerVisibility(id, rnd() < 0.5);
      await flush();
      expect(openStreams().length).toBeLessThanOrEqual(WEB_LIVE_STREAM_CAP);
      expect(hub.openStreamCount()).toBeLessThanOrEqual(WEB_LIVE_STREAM_CAP);
    }
  });

  it('opens a stream only for a live pane the terminal reports visible, and closes it on hide', async () => {
    const { hub } = make();
    hub.request('a');
    await flush();
    expect(openStreams()).toHaveLength(0);
    hub.pty.setViewerVisibility('a', true);
    await flush();
    expect(openStreams()).toHaveLength(1);
    hub.pty.setViewerVisibility('a', false);
    expect(openStreams()).toHaveLength(0);
  });

  it('backs off after a refused stream and, past the limit, gives the slot up', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const { hub } = make({ deps: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => undefined } });
    await showLive(hub, 'a');
    const delays: number[] = [];
    for (let i = 0; i < STREAM_FAIL_LIMIT; i++) {
      const es = openStreams().find((e) => e.url.includes('session=a'));
      expect(es).toBeDefined();
      es!.fail();
      if (i < STREAM_FAIL_LIMIT - 1) {
        const retry = timers.filter((t) => t.ms >= 1000 && t.ms <= 30_000).pop()!;
        delays.push(retry.ms);
        retry.fn();
        await flush();
      }
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    expect(hub.isLive('a')).toBe(false);
    expect(hub.isUnavailable('a')).toBe(true);
    expect(openStreams()).toHaveLength(0);
    // The user asks again: it gets a fresh slot.
    hub.activate('a');
    await flush();
    expect(hub.isLive('a')).toBe(true);
    expect(openStreams()).toHaveLength(1);
  });
});

describe('credentials on the stream URL', () => {
  it('a device credential opens with a ticket, never itself', async () => {
    const { hub } = make();
    await showLive(hub, 'a');
    expect(FakeEventSource.all[0].url).toBe('/api/stream?session=a&z=1&ticket=tk');
  });

  it('no ticket → no stream: a device credential never falls back to ?token=', async () => {
    const { hub } = make({ reply: (url) => (url === '/api/stream-ticket' ? new Response('', { status: 503 }) : undefined) });
    await showLive(hub, 'a');
    await flush();
    expect(FakeEventSource.all).toHaveLength(0);
  });

  it('the operator token opens with ?token= and never asks for a ticket', async () => {
    const { hub, calls } = make({ operator: true });
    await showLive(hub, 'a');
    expect(FakeEventSource.all[0].url).toBe('/api/stream?session=a&z=1&token=secret');
    expect(calls.some((c) => c.url === '/api/stream-ticket')).toBe(false);
  });
});

describe('a sign-in proxy session', () => {
  const proxy = { kind: 'proxy' } as const;
  // A sign-in proxy's 302 to its provider, as `redirect: 'manual'` sees it.
  const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false, json: async () => ({}) }) as unknown as Response;

  it('carries no credential anywhere: no Authorization, no ?token=, no ticket, no redirects followed', async () => {
    const { hub, calls } = make({
      credential: proxy,
      reply: (url) => (url === '/api/config' ? new Response(JSON.stringify({ allowInput: true }), { status: 200 }) : undefined),
    });
    await hub.refreshConfig();
    await showLive(hub, 'a');
    await hub.pty.write('a', 'x');
    await hub.createTerminal({ workspaceId: 'ws-a' });
    expect(FakeEventSource.all.map((e) => e.url)).toEqual(['/api/stream?session=a&z=1']);
    expect(calls.map((c) => c.url)).toEqual(['/api/config', '/api/input?session=a', '/api/sessions']);
    for (const c of calls) {
      expect(c.headers?.Authorization).toBeUndefined();
      expect(c.redirect).toBe('manual');
    }
  });

  it('a sign-in that ended (a redirect to the provider, or a 401) is handed over, not retried', async () => {
    for (const ended of [opaqueRedirect, () => new Response('', { status: 401 })]) {
      const onUnauthorized = vi.fn();
      const { hub } = make({ credential: proxy, reply: (url) => (url === '/api/config' ? ended() : undefined), deps: { onUnauthorized } });
      await hub.refreshConfig();
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    }
  });

  it('a keystroke refused by an ended sign-in halts the pane and hands over', async () => {
    const onUnauthorized = vi.fn();
    const { hub } = make({ credential: proxy, reply: (url) => (url.startsWith('/api/input') ? opaqueRedirect() : undefined), deps: { onUnauthorized } });
    hub.setAllowInput(true);
    await hub.pty.write('a', 'x');
    expect(hub.inputHaltOf('a')?.reason).toBe('unauthorized');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('a stream that keeps failing re-reads /api/config, which finds the sign-in ended', async () => {
    const onUnauthorized = vi.fn();
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const { hub } = make({
      credential: proxy,
      reply: (url) => (url === '/api/config' ? opaqueRedirect() : undefined),
      deps: { onUnauthorized, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => undefined },
    });
    await showLive(hub, 'a');
    for (let i = 0; i < STREAM_FAIL_LIMIT; i++) {
      openStreams().find((e) => e.url.includes('session=a'))!.fail();
      if (i < STREAM_FAIL_LIMIT - 1) {
        timers.filter((t) => t.ms >= 1000 && t.ms <= 30_000).pop()!.fn();
        await flush();
      }
    }
    await until(() => onUnauthorized.mock.calls.length > 0);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('snapshot → replay contract', () => {
  it('replays the snapshot as one reset-prefixed write, then reports the flush', async () => {
    const { hub } = make();
    const seen: Array<[string, string, boolean | undefined]> = [];
    const flushes: Array<[string, number]> = [];
    hub.pty.onData((id, data, replay) => seen.push([id, data, replay]));
    hub.pty.onFlushComplete((id, n) => flushes.push([id, n]));
    await showLive(hub, 'a');
    const es = FakeEventSource.all[0];
    es.emit('meta', JSON.stringify({ cols: 120, rows: 40 }));
    es.emit('snapshot', b64('hello'));
    expect(hub.geometryOf('a')).toEqual({ cols: 120, rows: 40 });
    expect(seen).toEqual([['a', '\x1bchello', true]]);
    expect(flushes).toEqual([['a', 5]]);
  });

  it('decodes as one stream, so a character split across snapshot and data survives', async () => {
    const { hub } = make();
    const seen: string[] = [];
    hub.pty.onData((_id, data) => seen.push(data));
    await showLive(hub, 'a');
    const bytes = Buffer.from('ab한글', 'utf8');
    const es = FakeEventSource.all[0];
    es.emit('snapshot', bytes.subarray(0, 3).toString('base64'));
    es.emit('data', bytes.subarray(3, 6).toString('base64'));
    es.emit('data', bytes.subarray(6).toString('base64'));
    expect(seen.join('')).toBe('\x1bcab한글');
  });

  it('asks for compressed frames and paints them in their turn, with a split character intact', async () => {
    const { hub } = make();
    const seen: Array<[string, boolean | undefined]> = [];
    hub.pty.onData((_id, data, replay) => seen.push([data, replay]));
    await showLive(hub, 'a');
    const es = FakeEventSource.all[0];
    expect(es.url).toContain('&z=1');
    const screen = '화면 '.repeat(400);
    const live = Buffer.from('빌드 ok\r\n'.repeat(300));
    const wire = [
      encodeStreamFrame('snapshot', Buffer.from(screen), true),
      encodeStreamFrame('data', live.subarray(0, 2000), true), // ends inside a character
      encodeStreamFrame('data', live.subarray(2000), true),
      encodeStreamFrame('data', Buffer.from('$ '), true),
    ];
    expect(wire.map((f) => f.event)).toEqual(['zsnapshot', 'zdata', 'zdata', 'data']);
    es.emit('meta', JSON.stringify({ cols: 80, rows: 24 }));
    for (const f of wire) es.emit(f.event, f.data);
    es.emit('meta', JSON.stringify({ cols: 100, rows: 30, resize: true }));
    // The resize stands behind the output it follows.
    expect(hub.geometryOf('a')).toEqual({ cols: 80, rows: 24 });
    await until(() => hub.geometryOf('a')?.cols === 100);
    expect(seen[0]).toEqual([`\x1bc${screen}`, true]);
    expect(seen.slice(1).map(([d]) => d).join('')).toBe(`${live.toString()}$ `);
    expect(seen.slice(1).every(([, replay]) => replay === false)).toBe(true);
  });

  it('a compressed frame that does not inflate reopens the stream; a closed stream paints nothing more', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { hub } = make();
    const seen: string[] = [];
    hub.pty.onData((_id, data) => seen.push(data));
    await showLive(hub, 'a');
    FakeEventSource.all[0].emit('zdata', 'AAAA');
    await until(() => FakeEventSource.all[0].closed);
    expect(FakeEventSource.all[0].closed).toBe(true);
    quiet.mockRestore();

    await showLive(hub, 'b');
    const es = FakeEventSource.all.find((e) => e.url.includes('session=b'))!;
    es.emit('zdata', encodeStreamFrame('data', Buffer.from('late '.repeat(400)), true).data);
    hub.release('b');
    await deliberateSleep(50, 'the inflate settles; nothing may come of it');
    expect(seen).toEqual([]);
  });

  it('shows nothing that was queued behind an unreadable frame, and after two such frames opens the stream uncompressed', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const { hub } = make({ deps: { setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => undefined } });
    const seen: string[] = [];
    hub.pty.onData((_id, data) => seen.push(data));
    await showLive(hub, 'a');
    const streams = () => FakeEventSource.all.filter((e) => e.url.includes('session=a'));
    for (let round = 0; round < 2; round++) {
      const es = streams().at(-1)!;
      expect(es.url).toContain('&z=1');
      es.emit('meta', JSON.stringify({ cols: 80, rows: 24 }));
      // A good snapshot in between does not start the count over.
      es.emit('snapshot', b64('$ '));
      es.emit('zdata', 'AAAA');
      es.emit('zdata', 'AAAA');
      es.emit('data', b64('late'));
      es.emit('meta', JSON.stringify({ cols: 100, rows: 30, resize: true }));
      es.emit('snapshot', b64('late too'));
      await until(() => es.closed);
      await deliberateSleep(50, 'the frames queued behind the failed one have had their turn');
      const retries = timers.filter((t) => t.ms >= 1000 && t.ms < 10_000);
      expect(retries.map((t) => t.ms)).toEqual([1000]);
      timers.length = 0;
      retries[0].fn();
      await flush();
    }
    quiet.mockRestore();
    expect(hub.geometryOf('a')).toEqual({ cols: 80, rows: 24 });
    expect(streams()).toHaveLength(3);
    expect(streams()[2].url).not.toContain('z=1');
    streams()[2].emit('snapshot', b64('plain'));
    expect(seen).toEqual(['\x1bc$ ', '\x1bc$ ', '\x1bcplain']);
  });

  it('applies a mid-stream resize at once and keeps the snapshot gate', async () => {
    const applied: unknown[] = [];
    const { hub } = make({ deps: { applyGeometry: (id, g) => applied.push([id, g]) } });
    await showLive(hub, 'a');
    const es = FakeEventSource.all[0];
    es.emit('meta', JSON.stringify({ cols: 80, rows: 24, commandRunning: false }));
    es.emit('snapshot', b64('$ '));
    es.emit('meta', JSON.stringify({ cols: 100, rows: 30, resize: true }));
    expect(hub.geometryOf('a')).toEqual({ cols: 100, rows: 30 });
    expect(applied).toEqual([['a', { cols: 80, rows: 24 }], ['a', { cols: 100, rows: 30 }]]);
    expect(await hub.pty.list()).toEqual([{ id: 'a', commandRunning: false }]);
  });
});

describe('a viewer terminal (real parser)', () => {
  const armed = '\x1b[?2004h$ vim\r\n\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[?1004h';
  const newTerm = (mayInput = true) => {
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    installViewerParser(term as unknown as Parameters<typeof installViewerParser>[0], { mayInput: () => mayInput });
    return term;
  };
  const write = (term: Terminal, data: string) => new Promise<void>((r) => term.write(data, r));

  it('answers no terminal query — replayed or live — so nothing reaches the shell', async () => {
    const term = newTerm();
    const answers: string[] = [];
    term.onData((d) => answers.push(d));
    // DA1, DA2, DA3, DSR, CPR, DECDSR, DECRQM (ANSI + DEC), XTVERSION, DECRQSS, OSC 10/11/12/4 queries.
    await write(term, '\x1b[c\x1b[0c\x1b[>c\x1b[=c\x1b[5n\x1b[6n\x1b[?6n\x1b[4$p\x1b[?2004$p\x1b[>q\x1bP$qm\x1b\\\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b]4;1;?\x07');
    expect(answers).toEqual([]);
    // Control: an unhooked terminal does answer the same bytes.
    const plain = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const plainAnswers: string[] = [];
    plain.onData((d) => plainAnswers.push(d));
    await write(plain, '\x1b[c\x1b[6n');
    expect(plainAnswers.length).toBe(2);
    term.dispose();
    plain.dispose();
  });

  it('still applies colour changes (only queries are absorbed)', async () => {
    const term = newTerm();
    await write(term, '\x1b]11;#102030\x07');
    const seen: string[] = [];
    term.onData((d) => seen.push(d));
    await write(term, '\x1b]11;?\x07');
    expect(seen).toEqual([]);
    term.dispose();
  });

  it.each([
    { owner: 'a live agent', gate: { commandRunning: false, agentProcessAlive: true } },
    { owner: 'an unrecognized agent with a running command', gate: { commandRunning: true } },
  ])('preserves mouse and focus modes for $owner through both replay paths', async ({ gate }) => {
    const { hub } = make();
    const replays: string[] = [];
    hub.pty.onData((_id, data, replay) => { if (replay) replays.push(data); });
    await showLive(hub, 'a');
    const es = FakeEventSource.all[0];
    es.emit('meta', JSON.stringify({ cols: 80, rows: 24, ...gate }));
    es.emit('snapshot', b64(armed));
    const term = newTerm();
    try {
      await write(term, replays[0]);
      expect(term.modes.mouseTrackingMode).toBe('any');
      expect(term.modes.sendFocusMode).toBe(true);
      expect(term.modes.bracketedPasteMode).toBe(true);
      const session = (await hub.pty.list()).find((entry) => entry.id === 'a');
      expect(session).toBeDefined();
      expect(staleReplayResetLevel(session)).toBe('none');
    } finally {
      term.dispose();
    }
  });

  it.each([
    { owner: 'a dead agent', agentProcessAlive: false },
    { owner: 'an unrecognized agent', agentProcessAlive: undefined },
  ])('disarms mouse and focus modes for $owner at a prompt and leaves bracketed paste alone', async ({ agentProcessAlive }) => {
    const { hub } = make();
    const replays: string[] = [];
    hub.pty.onData((_id, data, replay) => { if (replay) replays.push(data); });
    await showLive(hub, 'a');
    const es = FakeEventSource.all[0];
    es.emit('meta', JSON.stringify({ cols: 80, rows: 24, commandRunning: false, agentProcessAlive }));
    es.emit('snapshot', b64(armed));
    const term = newTerm();
    try {
      await write(term, replays[0]);
      expect(term.modes.mouseTrackingMode).toBe('none');
      expect(term.modes.sendFocusMode).toBe(false);
      expect(term.modes.bracketedPasteMode).toBe(true);
      expect(replays[0]).not.toContain('\x1b[?2004l');
      expect(staleReplayResetLevel((await hub.pty.list()).find((session) => session.id === 'a'))).toBe('mouse');
    } finally {
      term.dispose();
    }
  });

  it('a read-only viewer never arms mouse reporting (a live TUI\'s included)', async () => {
    const ro = newTerm(false);
    await write(ro, '\x1b[?1000h\x1b[?1006h');
    expect(ro.modes.mouseTrackingMode).toBe('none');
    await write(ro, '\x1b[?1049h');
    expect(ro.buffer.active.type).toBe('alternate');
    const rw = newTerm(true);
    await write(rw, '\x1b[?1000h');
    expect(rw.modes.mouseTrackingMode).toBe('vt200');
    ro.dispose();
    rw.dispose();
  });

  it('caps a recovered pane (resumeAgent) at the alive-shell set', async () => {
    expect(snapshotTail({ resumeAgent: 'claude' })).not.toContain('\x1b[?2004l');
    expect(snapshotTail({ resumeAgent: 'claude' })).toContain('\x1b[?1003l');
    expect(snapshotTail({ commandRunning: true })).toBe('');
    expect(snapshotTail({})).toBe('');
  });
});

describe('input', () => {
  it('keys typed during a replay parse wait for it, in order — none dropped', async () => {
    let replaying = true;
    const { hub, inputs } = make({ deps: { isReplaying: () => replaying } });
    hub.setAllowInput(true);
    const sent = ['e', 'c', 'h', 'o', '\x1b[200~multi\rline\x1b[201~'].map((k) => hub.pty.write('a', k));
    await deliberateSleep(60, 'negative: no input is sent while replaying');
    expect(inputs()).toEqual([]);
    replaying = false;
    await Promise.all(sent);
    expect(inputs().map((c) => c.body)).toEqual(['e', 'c', 'h', 'o', '\x1b[200~multi\rline\x1b[201~']);
  });

  it('keys typed before the grant is known wait for it', async () => {
    const { hub, inputs } = make();
    const p = hub.pty.write('a', 'x');
    await deliberateSleep(40, 'negative: no input is sent before the grant is known');
    expect(inputs()).toEqual([]);
    hub.setAllowInput(true);
    await p;
    expect(inputs().map((c) => c.body)).toEqual(['x']);
  });

  it('never sends the viewer\'s own focus reports', async () => {
    const { hub, inputs } = make();
    hub.setAllowInput(true);
    await hub.pty.write('a', '\x1b[I');
    await hub.pty.write('a', '\x1b[O');
    expect(inputs()).toEqual([]);
  });

  it('a read-only caller cannot send input', async () => {
    const { hub, inputs } = make();
    hub.setAllowInput(false);
    await showLive(hub, 'a');
    await hub.pty.write('a', 'rm -rf ~\r');
    expect(inputs()).toEqual([]);
  });

  it('a refused delivery stops the pane\'s input and counts what was not sent', async () => {
    const { hub, inputs } = make({ reply: (url) => (url.startsWith('/api/input') ? new Response(JSON.stringify({ error: 'terminal-prompt-active' }), { status: 409 }) : undefined) });
    hub.setAllowInput(true);
    await hub.pty.write('a', '1');
    await hub.pty.write('a', '\r');
    await hub.pty.write('a', 'y');
    expect(inputs()).toHaveLength(1);
    expect(hub.inputHaltOf('a')).toEqual({ reason: 'refused:terminal-prompt-active', dropped: 2 });
    hub.resumeInput('a');
    expect(hub.inputHaltOf('a')).toBeUndefined();
  });

  it('offline without receipts: stops at once instead of guessing (no silent loss, no double send)', async () => {
    const { hub, inputs } = make({ reply: (url) => (url.startsWith('/api/input') ? Promise.reject(new TypeError('offline')) : undefined) });
    hub.setAllowInput(true);
    for (const k of 'hello'.split('')) void hub.pty.write('a', k);
    await hub.pty.write('a', '!');
    expect(inputs()).toHaveLength(1);
    expect(hub.inputHaltOf('a')).toEqual({ reason: 'offline', dropped: 5 });
  });

  it('an unconfirmed keystroke is never re-sent (it may have arrived)', async () => {
    const { hub, inputs } = make({ reply: (url) => (url.startsWith('/api/input') ? new Response('', { status: 502 }) : undefined) });
    hub.setAllowInput(true);
    await hub.pty.write('a', 'x');
    expect(inputs()).toHaveLength(1);
    expect(hub.inputHaltOf('a')?.reason).toBe('offline');
  });

  it('a launch line asks the daemon\'s folder-trust policy; a refusal rejects it and halts nothing', async () => {
    let verdict: string | null = 'trust';
    const { hub, inputs } = make({ reply: (url) => (url.includes('&launch=') && verdict
      ? new Response(JSON.stringify({ error: 'folder-trust', verdict, effect: 'none' }), { status: 409 }) : undefined) });
    hub.setAllowInput(true);
    // A missing origin is automated; a person's line says so.
    await expect(hub.pty.writeLaunch('a', 'claude --resume x\r')).rejects.toThrow(/folder-trust prompt; answer it in the pane/);
    verdict = 'unknown';
    await expect(hub.pty.writeLaunch('a', 'claude --resume x', 'human')).rejects.toThrow(/cannot be ruled out/);
    expect(inputs().map((c) => c.url)).toEqual(['/api/input?session=a&launch=auto', '/api/input?session=a&launch=human']);
    expect(hub.inputHaltOf('a')).toBeUndefined();
    verdict = null;
    await hub.pty.write('a', 'x');
    expect(inputs().at(-1)).toMatchObject({ url: '/api/input?session=a', body: 'x' });
  });

  it('keeps input in order per pane', async () => {
    const { hub, inputs } = make();
    hub.setAllowInput(true);
    await Promise.all(['1', '2', '3'].map((k) => hub.pty.write('a', k)));
    expect(inputs().map((c) => c.body)).toEqual(['1', '2', '3']);
  });
});

describe('the caller\'s grant', () => {
  it('re-reads /api/config: a failed first read and a 403 latch both recover', async () => {
    let answer: Response | Error = new TypeError('down');
    const { hub, inputs } = make({ reply: (url) => (url === '/api/config' ? (answer instanceof Error ? Promise.reject(answer) : answer.clone()) : undefined) });
    await hub.refreshConfig();
    expect(hub.inputState()).toBe('checking');
    answer = new Response(JSON.stringify({ allowInput: true, hostPlatform: 'win32' }), { status: 200 });
    await hub.refreshConfig();
    expect(hub.inputState()).toBe('allowed');
    expect(hub.pty.hostPlatform()).toBe('win32');
    // The server shut the door mid-session…
    answer = new Response(JSON.stringify({ allowInput: false }), { status: 200 });
    await hub.refreshConfig();
    expect(hub.inputState()).toBe('read-only');
    await hub.pty.write('a', 'x');
    expect(inputs()).toEqual([]);
    // …and opened it again.
    answer = new Response(JSON.stringify({ allowInput: true }), { status: 200 });
    await hub.refreshConfig();
    expect(hub.inputState()).toBe('allowed');
    await hub.pty.write('a', 'y');
    await until(() => inputs().length === 1);
    expect(inputs().map((c) => c.body)).toEqual(['y']);
  });

  it('a 403 on input turns input off until the grant is re-read', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 403 }));
    const ro = createWebPty({ credential: { kind: 'operator', token: 't' }, fetchImpl: fetchImpl as unknown as typeof fetch, createEventSource: (u) => new FakeEventSource(u) });
    ro.setAllowInput(true);
    await ro.pty.write('a', 'a');
    expect(ro.inputState()).toBe('read-only');
    await ro.pty.write('a', 'b');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('createTerminal', () => {
  const sessionsCall = (calls: ReturnType<typeof make>['calls']) => calls.filter((c) => c.url === '/api/sessions' && c.method === 'POST');

  it('posts the target and answers the new pane id', async () => {
    const { hub, calls } = make({ operator: true, reply: (url, init) => (url === '/api/sessions' && init?.method === 'POST'
      ? new Response(JSON.stringify({ id: 'pty-9', cwd: '/root' }), { status: 201 }) : undefined) });
    await expect(hub.createTerminal({ workspaceId: 'ws-a' })).resolves.toEqual({ ok: true, id: 'pty-9' });
    const [call] = sessionsCall(calls);
    expect(JSON.parse(String(call.body))).toEqual({ workspaceId: 'ws-a' });
    expect(call.headers?.Authorization).toBe('Bearer secret');
  });

  it('only the daemon\'s read-only 403 turns the page read-only; other refusals keep their code and words', async () => {
    const denied = make({ reply: (url) => (url === '/api/sessions'
      ? new Response(JSON.stringify({ error: 'read-only: server started without --allow-input', detail: 'x' }), { status: 403 }) : undefined) });
    denied.hub.setAllowInput(true);
    await expect(denied.hub.createTerminal({ workspaceId: 'ws-a' })).resolves.toEqual({ ok: false, code: 'read-only' });
    expect(denied.hub.inputState()).toBe('read-only');

    const other = make({ reply: (url) => (url === '/api/sessions' ? new Response('{"ok":false,"error":"forbidden"}', { status: 403 }) : undefined) });
    other.hub.setAllowInput(true);
    await expect(other.hub.createTerminal({ workspaceId: 'ws-a' })).resolves.toEqual({ ok: false, code: 'forbidden' });
    expect(other.hub.inputState()).toBe('allowed');

    const capped = make({ reply: (url) => (url === '/api/sessions'
      ? new Response(JSON.stringify({ error: 'create-failed', detail: 'Session limit reached' }), { status: 409 }) : undefined) });
    await expect(capped.hub.createTerminal({ workspaceId: 'ws-a' })).resolves.toEqual({ ok: false, code: 'create-failed', detail: 'Session limit reached' });
  });

  it('a reply that stalls mid-body is aborted and reported as offline', async () => {
    let cancelled = false;
    const { hub } = make({
      operator: true,
      // Real fetch ties the body to the signal; the fake does the same.
      reply: (url, init) => {
        if (url !== '/api/sessions') return undefined;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"id":'));
            init?.signal?.addEventListener('abort', () => { cancelled = true; c.error(new DOMException('aborted', 'AbortError')); });
          },
        });
        return new Response(body, { status: 201 });
      },
      deps: { setTimer: (fn, ms) => setTimeout(fn, Math.min(ms, 20)) },
    });
    await expect(hub.createTerminal({ workspaceId: 'ws-a' })).resolves.toEqual({ ok: false, code: 'offline' });
    expect(cancelled).toBe(true);
  });
});

describe('newTerminalTarget', () => {
  it('uses the active workspace, or the first while the active id is stale', () => {
    expect(newTerminalTarget('ws-a', ['ws-b', 'ws-a'], 'main')).toEqual({ workspaceId: 'ws-a' });
    expect(newTerminalTarget('ws-gone', ['ws-b', 'ws-a'], 'main')).toEqual({ workspaceId: 'ws-b' });
  });

  it('starts a valid new workspace when there is none, and a retry reuses it', () => {
    const fresh = newTerminalTarget('', [], 'main');
    expect(fresh.workspaceName).toBe('main');
    // The daemon's own rule for a workspace id it stamps into a pane.
    expect(fresh.workspaceId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(newTerminalTarget('', [], 'main').workspaceId).not.toBe(fresh.workspaceId);
    expect(newTerminalTarget('', [], 'main', fresh)).toBe(fresh);
  });
});
