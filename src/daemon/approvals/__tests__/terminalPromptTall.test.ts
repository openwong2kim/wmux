// A permission dialog taller than its pane: the card is made from the whole
// dialog, read on a taller screen for a moment, and so is the proof right before
// the key. Real screens of Claude Code 2.1.358, made-up words.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalRegistry, type PromptScreenMark } from '../ApprovalRegistry';
import { type ApprovalRequest, TERMINAL_PROMPT_WEB_ANSWER, TERMINAL_PROMPT_WEB_DECLINE } from '../types';
import type { SessionToolUses } from '../../transcript/agentToolUses';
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
    looks: 0, writes: [] as string[], now: 1_800_000_000_000,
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
      readTallPrompt: async () => {
        if (h.tall === 'busy') return 'busy' as const;
        h.looks++;
        // The bytes of the moment come to the pane with its size.
        h.mark = { ...h.mark, bytes: h.mark.bytes + 2 };
        const rows = h.tall;
        h.during?.();
        return rows && { rows, cols: fixture.cols };
      },
    }),
    promptScreenMark: () => ({ ...h.mark }),
    pendingToolUse: () => (ofAgent ? null : call),
    sessionToolUses: async () => h.uses,
    agentSessionId: () => 'session-1',
    promptReadDelay: async () => { if (++h.waits > 50) await new Promise(() => undefined); },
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
    await never.registry.expireForSession('pty-a', 'screen-cleared', 'terminal_prompt');
    await never.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'detector' });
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

it('where no dialog can be read whole, the lead\'s own is still offered by the part on screen, an agent\'s is not', async () => {
  const lead = make('lead-60', { canLook: false });
  await lead.hook();
  expect(lead.pending().choices).toHaveLength(2);
  const agent = make('agent-60', { canLook: false });
  await agent.hook();
  await agent.withoutAllow();
});
