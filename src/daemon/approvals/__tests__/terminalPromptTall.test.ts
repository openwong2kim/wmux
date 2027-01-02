// A permission dialog taller than its pane: the card is made from the whole
// dialog, read on a taller screen for a moment, and so is the proof right before
// the key. Real screens of Claude Code 2.1.358, made-up words.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalRegistry, type PromptScreenMark } from '../ApprovalRegistry';
import { type ApprovalRequest, TERMINAL_PROMPT_WEB_ANSWER, TERMINAL_PROMPT_WEB_DECLINE } from '../types';
import type { LastCalls, SessionToolUses } from '../../transcript/agentToolUses';
import type { PendingToolUse } from '../../transcript/pendingToolUse';

interface Tall { cols: number; call: { tool: string; input: Record<string, string> }; small: string[]; tall: string[] }
const load = (name: string): Tall => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-dialogs-tall', `${name}.json`), 'utf8')) as Tall;
const AGENT = 'a1b2c3d4e5f6a7b8c';

let tmpDir: string;
beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-prompt-tall-')); });
afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

function make(name: 'agent-60' | 'lead-60', opts: { canLook?: boolean } = {}) {
  const fixture = load(name);
  const ofAgent = name === 'agent-60';
  const call: PendingToolUse = { id: 'toolu_1', name: fixture.call.tool, input: fixture.call.input, unanswered: 1 };
  const logs: string[] = [];
  const h = {
    small: fixture.small, tall: fixture.tall as string[] | 'busy' | null,
    looks: 0, ready: true, never: false, readyAsked: 0, tries: 0, writes: [] as string[], now: 1_800_000_000_000,
    mark: { bytes: 1, keyInputRevision: 3, incarnation: 'inc-1' } as PromptScreenMark,
    /** Runs while the dialog is drawn taller. */
    during: null as (() => void) | null,
    /** Runs at each wait of the registry; it ends the endless ones. */
    waits: 0,
    uses: {
      lead: { waiting: ofAgent ? [] : [call], done: [] },
      agents: new Map(ofAgent ? [[AGENT, { waiting: [call], done: [] }]] : []),
    } as SessionToolUses,
  };
  let next = 1;
  const registry: ApprovalRegistry = new ApprovalRegistry({
    wmuxDir: tmpDir,
    readScreenTail: async () => [...h.small],
    writeToSession: (_id, data) => { h.writes.push(data); return true; },
    readPromptScreen: async () => ({ rows: h.small, cols: fixture.cols, mark: { ...h.mark } }),
    ...(opts.canLook === false ? {} : {
      tallPromptState: () => { h.readyAsked++; return h.never ? 'never' as const : h.ready ? 'ready' as const : 'busy' as const; },
      readTallPrompt: async () => {
        h.tries++;
        if (h.tall === 'busy' || !h.ready) return 'busy' as const;
        h.looks++;
        // The bytes of the moment come to the pane with its size.
        h.mark = { ...h.mark, bytes: h.mark.bytes + 2 };
        const rows = h.tall;
        const { bytes } = h.mark;
        h.during?.();
        return rows && { rows, cols: fixture.cols, bytes };
      },
    }),
    promptScreenMark: () => ({ ...h.mark }),
    pendingToolUse: () => (ofAgent ? null : call),
    sessionToolUses: async () => h.uses,
    agentSessionId: () => 'session-1',
    promptReadDelay: () => new Promise((resolve) => { if (++h.waits < 3_000) setTimeout(resolve, 1); }),
    schedule: (fn) => { void fn(); return () => undefined; },
    log: (_level, message) => { logs.push(message); },
    now: () => h.now,
    newId: () => `req-${next++}`,
  });
  const hook = (input: Record<string, string> = fixture.call.input, agentId: string | undefined = ofAgent ? AGENT : undefined, toolName = 'Bash') => registry.noteTerminalPrompt({
    sessionId: 'pty-a', agent: 'claude', source: 'hook', toolName, toolInput: input, hookSessionId: 'session-1', ...(agentId ? { agentId } : {}),
  });
  const pending = (): ApprovalRequest => registry.list().pending.find((r) => r.kind === 'terminal_prompt')!;
  const press = (record = pending()) => {
    h.now += 60_000;
    return registry.resolve({
      id: record.id, decision: 'approve', choiceKey: '1', promptFingerprint: record.promptFingerprint,
      resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER,
    });
  };
  const decline = (record = pending()) => {
    h.now += 60_000;
    return registry.resolve({
      id: record.id, decision: 'deny', resolvedBy: 'device Test phone (dev-1)', terminalPromptDecline: TERMINAL_PROMPT_WEB_DECLINE,
    });
  };
  const logged = (text: RegExp) => vi.waitFor(() => { expect(logs.join('\n')).toMatch(text); }, { timeout: 3_000 });
  const withoutAllow = async () => {
    expect(pending()).not.toHaveProperty('choices');
    await logged(/screen shape outcome=not-(bound|offered)/);
  };
  return { h, fixture, call, registry, hook, pending, press, decline, logged, withoutAllow };
}

describe.each(['agent-60', 'lead-60'] as const)('a dialog taller than its pane (%s)', (name) => {
  it('is offered from one look and allowed after another, each with the pane as it was', async () => {
    const t = make(name);
    await t.hook();
    expect(t.pending()).toMatchObject({ toolName: 'Bash', toolUseId: 'toolu_1', choices: [{ key: '1' }, { key: '3' }] });
    expect(t.h.looks).toBe(1);
    expect(await t.press()).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['1']);
    expect(t.h.looks).toBe(2);
  });

  it('gets no Allow when the hidden part is not the call\'s', async () => {
    const t = make(name);
    const other = { ...t.fixture.call.input, command: t.fixture.call.input.command!.replace('step 1 of', 'step 1 in') };
    t.call.input = other;
    await t.hook(other);
    await t.withoutAllow();
  });

  it('gets no Allow when the pane does not show the end of the whole dialog', async () => {
    const t = make(name);
    const ended = (text: string) => text.replaceAll('step 99', 'step 98');
    const other = { ...t.fixture.call.input, command: ended(t.fixture.call.input.command!) };
    t.call.input = other;
    t.h.tall = t.fixture.tall.map(ended);
    await t.hook(other);
    await t.withoutAllow();
    expect(t.h.looks).toBe(3);
  });

  it('writes nothing when the whole dialog is another one at the second look', async () => {
    const t = make(name);
    await t.hook();
    const record = t.pending();
    t.h.tall = t.fixture.tall.map((row) => row.replace('step 1 of', 'step 1 in'));
    expect(await t.press(record)).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(t.h.writes).toEqual([]);
  });

  it.each([
    ['a key is typed', (t: ReturnType<typeof make>) => { t.h.mark = { ...t.h.mark, keyInputRevision: 4 }; }],
    ['another dialog is up', (t: ReturnType<typeof make>) => { t.h.small = t.h.small.map((row) => row.replace('step 99', 'step 98')); }],
    ['the dialog is gone', (t: ReturnType<typeof make>) => { t.h.small = ['❯ ']; }],
    ['something is drawn', (t: ReturnType<typeof make>) => { t.h.mark = { ...t.h.mark, bytes: t.h.mark.bytes + 1 }; }],
    ['another request comes', (t: ReturnType<typeof make>) => { void t.hook({ command: 'ls' }, 'b2'); }],
  ])('writes nothing when %s during the second look', async (_label, happens) => {
    const t = make(name);
    await t.hook();
    const record = t.pending();
    t.h.during = () => { t.h.during = null; happens(t); };
    expect(await t.press(record)).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(t.h.writes).toEqual([]);
  });

  it('writes nothing and keeps the card when the pane is not at rest', async () => {
    const t = make(name);
    await t.hook();
    const record = t.pending();
    const tall = t.h.tall;
    t.h.tall = 'busy';
    expect(await t.press(record)).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(t.h.writes).toEqual([]);
    expect(t.pending().choices).toHaveLength(2);
    t.h.tall = tall;
    expect(await t.press()).toMatchObject({ ok: true });
  });

  it('is read whole later when the pane was not at rest, and three times at most when it does not come out', async () => {
    const later = make(name);
    later.h.tall = 'busy';
    await later.hook();
    expect(later.pending()).not.toHaveProperty('choices');
    later.h.tall = later.fixture.tall;
    await vi.waitFor(() => { expect(later.pending().choices).toHaveLength(2); }, { timeout: 3_000 });

    const never = make(name);
    never.h.tall = never.fixture.small;
    await never.hook();
    await never.withoutAllow();
    await never.registry.followReplacedPrompt('pty-a');
    expect(never.h.looks).toBe(3);
  });

  it('is not drawn taller again by the watch over the pane, nor for another card of the same dialog', async () => {
    const t = make(name);
    await t.hook();
    const { id } = t.pending();
    for (let i = 0; i < 5; i++) await t.registry.followReplacedPrompt('pty-a');
    expect(t.pending().id).toBe(id);
    expect(t.h.looks).toBe(1);
  });

  it('gets no Allow while another waiting call could end in the rows the pane shows', async () => {
    const command = make(name).call.input['command'] as string;
    const tail = command.split('\n').slice(-30).join('\n');
    for (const [input, allowed, tool = 'Bash'] of [
      [{ command: `rm -rf build\n${tail}` }, false],
      [{ command: tail.replace(/\s+/g, ' ') }, false],
      [{ command: `${command} ` }, false],
      [{ command: `${command}\nls` }, true],
      [{ command: 'ls' }, true],
      // It may be drawn just like the tail.
      [{ command: tail.replace('step', 'st\u200bep') }, false],
      // Told by its question, by its last row, or by nothing that is known.
      [{ url: 'https://example.com/', prompt: tail }, true, 'WebFetch'],
      [{ file_path: '/a/notes.txt' }, true, 'Read'],
      [{ query: tail }, true, 'WebSearch'],
      [{ text: tail }, false, 'mcp__notes__add'],
    ] as Array<[Record<string, string>, boolean, string?]>) {
      const t = make(name);
      const other: PendingToolUse = { id: 'toolu_2', name: tool, input };
      t.h.uses = { ...t.h.uses, agents: new Map([...t.h.uses.agents as ReadonlyMap<string, LastCalls>, ['b2', { waiting: [other], done: [] }]]) };
      await t.hook();
      if (allowed) expect(t.pending().choices, JSON.stringify(input).slice(0, 40)).toHaveLength(2);
      else await t.withoutAllow();
      // And one that comes only before the key.
      const late = make(name);
      await late.hook();
      const record = late.pending();
      late.h.uses = { ...late.h.uses, agents: new Map([...late.h.uses.agents as ReadonlyMap<string, LastCalls>, ['b2', { waiting: [other], done: [] }]]) };
      expect((await late.press(record)).ok, JSON.stringify(input).slice(0, 40)).toBe(allowed);
      expect(late.h.writes).toEqual(allowed ? ['1'] : []);
    }
  });

  it('gets its Allow once such a call is over, without another look', async () => {
    const t = make(name);
    const own = t.h.uses;
    t.h.uses = { ...own, agents: new Map([...own.agents as ReadonlyMap<string, LastCalls>, ['b2', { waiting: [{ id: 'toolu_2', name: 'mcp__notes__add', input: {} }], done: [] }]]) };
    await t.hook();
    // Long after the first seconds.
    const { waits } = t.h;
    await vi.waitFor(() => { expect(t.h.waits).toBeGreaterThan(waits + 60); }, { timeout: 3_000 });
    expect(t.pending()).not.toHaveProperty('choices');
    t.h.uses = own;
    await vi.waitFor(() => { expect(t.pending().choices).toHaveLength(2); }, { timeout: 3_000 });
    expect(t.h.looks).toBe(1);
  });

  it('gets no Allow in a pane that shows nothing of the command', async () => {
    const t = make(name);
    const from = t.fixture.small.findIndex((row) => row.startsWith('╌'));
    t.h.small = t.fixture.small.slice(from);
    await t.hook();
    await t.withoutAllow();
    const one = make(name);
    one.h.small = one.fixture.small.slice(from - 1);
    await one.hook();
    expect(one.pending().choices).toHaveLength(2);
  });

  it('asks a pane that is not calm only whether it is, by one loop a card, and looks soon after it is', async () => {
    const t = make(name);
    t.h.ready = false;
    await t.hook();
    for (let i = 0; i < 5; i++) void t.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'detector' });
    await vi.waitFor(() => { expect(t.h.readyAsked).toBeGreaterThan(40); }, { timeout: 3_000 });
    // Once for the card, twice in the first seconds.
    expect(t.h.tries).toBeLessThanOrEqual(3);
    const { waits } = t.h;
    t.h.ready = true;
    await vi.waitFor(() => { expect(t.pending().choices).toHaveLength(2); }, { timeout: 3_000 });
    expect(t.h.looks).toBe(1);
    expect(t.h.waits - waits).toBeLessThanOrEqual(6);
  });

  it('keeps one loop for a card however many requests come while it has no Allow', async () => {
    const t = make(name);
    t.h.tall = 'busy';
    await t.hook();
    for (let i = 0; i < 5; i++) await t.hook({ command: `ls ${i}` }, `c${i}`);
    const at = t.h.tries;
    const { waits } = t.h;
    await vi.waitFor(() => { expect(t.h.waits).toBeGreaterThan(waits + 200); }, { timeout: 3_000 });
    // 200 seconds: every 5 s at first, every 30 s later.
    expect(t.h.tries - at).toBeLessThan(20);
  });

  it('is read anew for a card after the last one was settled', async () => {
    const t = make(name);
    await t.hook();
    await t.press();
    await t.registry.expireForSession('pty-a', 'screen-cleared', 'terminal_prompt');
    const { looks } = t.h;
    t.h.mark = { ...t.h.mark, bytes: 1 };
    await t.hook();
    expect(t.h.looks).toBe(looks + 1);
  });

  it('can be declined', async () => {
    const t = make(name);
    await t.hook();
    expect(await t.decline()).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['\x1b']);
  });
});

it('nothing is drawn taller for a dialog that fits, or with no request pending', async () => {
  const fits = make('agent-60');
  fits.h.small = fits.fixture.tall;
  await fits.hook();
  expect(fits.pending().choices).toHaveLength(2);
  expect(await fits.press()).toMatchObject({ ok: true });
  expect(fits.h.looks).toBe(0);
  const noHook = make('lead-60');
  await noHook.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'detector' });
  expect(noHook.pending()).not.toHaveProperty('choices');
  expect(noHook.h.looks).toBe(0);
  // One that could not be allowed anyway.
  const edit = make('lead-60');
  await edit.hook({ file_path: 'list.txt', old_string: 'a', new_string: 'b' }, undefined, 'Edit');
  expect(edit.h.looks).toBe(0);
});

it('a call is told from a command by its question or its last row', async () => {
  const { mayEndIn } = await import('../terminalPromptParse');
  const { small } = load('lead-60');
  const { parseTerminalPrompt } = await import('../terminalPromptParse');
  const shown = parseTerminalPrompt(small, { cols: 60 })!;
  expect(mayEndIn(shown, 'echo"(x)', 'Read', { file_path: '/a' })).toBe(true);
  expect(mayEndIn(shown, 'echox', 'Read', { file_path: '/a' })).toBe(false);
  expect(mayEndIn({ ...shown, question: 'Do you want to allow Claude to fetch this content?' }, 'x', 'WebFetch', {})).toBe(true);
});

it('where the program cannot be read whole as it runs, a dialog goes by the part on screen, and by the whole one once it can', async () => {
  const lead = make('lead-60');
  lead.h.never = true;
  await lead.hook();
  expect(lead.pending().choices).toHaveLength(2);
  const first = lead.pending();
  // Its process becomes known: the whole dialog counts from then on.
  lead.h.never = false;
  expect(await lead.press(first)).toMatchObject({ ok: false, reason: 'prompt-changed' });
  expect(await lead.press()).toMatchObject({ ok: true });
  expect(lead.h.writes).toEqual(['1']);
  const agent = make('agent-60');
  agent.h.never = true;
  await agent.hook();
  await agent.withoutAllow();
  expect(lead.h.looks).toBe(2);
  expect(agent.h.tries).toBe(0);
});

it('where no dialog can be read whole, the lead\'s own is still offered by the part on screen, an agent\'s is not', async () => {
  const lead = make('lead-60', { canLook: false });
  await lead.hook();
  expect(lead.pending().choices).toHaveLength(2);
  const agent = make('agent-60', { canLook: false });
  await agent.hook();
  await agent.withoutAllow();
});
