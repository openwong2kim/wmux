// Permission dialogs as Claude Code draws them from 2.1.339 on: the key row
// reads `tab to amend · esc to cancel`, Fetch has one (`enter to confirm · esc
// to cancel`), the plan's may be `esc to cancel` alone, and the countdown says
// "block … to avoid holding up". None of them read as active before, so the
// phone was offered no Yes. Real screens (fixtures/claude-dialogs).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalRegistry } from '../ApprovalRegistry';
import { TERMINAL_PROMPT_WEB_ANSWER } from '../types';
import { screenShowsActiveDialog } from '../../transcript/chatScreenGate';
import {
  dialogMatchesToolCall, parsePlanPrompt, parseTerminalPrompt, terminalPromptAnswerability, toolOfDialog,
} from '../terminalPromptParse';

const DIR = path.join(__dirname, 'fixtures', 'claude-dialogs');
interface Run { cols: number; calls: Array<{ tool: string; input: Record<string, string> }>; frames: Array<{ screen: string[] }> }
// Read with fs, not a JSON import: a JSON import breaks the daemon build.
const run = (name: string, version = '2.1.358'): Run =>
  JSON.parse(fs.readFileSync(path.join(DIR, version, `claude-${name}.json`), 'utf8')) as Run;
const parse = (r: Run, frame = 0) => parseTerminalPrompt(r.frames[frame]!.screen, { cols: r.cols })!;
/** What the registry binds a call by (see buildTerminalPrompt). */
const callOf = (r: Run) => {
  const { tool, input } = r.calls.at(-1)!;
  const description = input.prompt ?? input.description;
  return { name: tool, command: input.command ?? input.url ?? input.query ?? input.file_path!, ...(description ? { description } : {}) };
};

describe('the key row of 2.1.339 and later', () => {
  it.each([
    ['bash-short-down-60x40', '2.1.358', ['1', '4']],
    ['bash-short-down-120x40', '2.1.358', ['1', '4']],
    ['bash-short-down-60x40', '2.1.339', ['1', '4']],
    ['bash-named-show-60x40', '2.1.358', ['1', '4']],
    ['bash-long-show-60x40', '2.1.358', ['1', '3']],
    ['bash-long-show-120x40', '2.1.358', ['1', '3']],
    ['bash-danger-down-60x40', '2.1.358', ['1', '2']],
    ['bash-danger-down-120x40', '2.1.358', ['1', '2']],
    ['bash-danger-down-60x40', '2.1.339', ['1', '2']],
    ['fetch-down-60x40', '2.1.358', ['1', '3']],
    ['fetch-down-120x40', '2.1.358', ['1', '3']],
    ['fetch-down-60x40', '2.1.339', ['1', '3']],
    ['read-show-60x40', '2.1.358', ['1', '3']],
    ['search-show-60x40', '2.1.358', ['1']],
    ['search-show-120x40', '2.1.358', ['1']],
  ])('%s (%s): active, bound to its own call only, offering no standing grant', (name, version, keys) => {
    const r = run(name, version);
    r.frames.forEach((_, i) => {
      // The cursor may be on any row: the same dialog.
      expect(parse(r, i)).toMatchObject({ active: true, topRuleFound: true, cut: false, fingerprint: parse(r).fingerprint });
    });
    const parsed = parse(r);
    const call = callOf(r);
    expect(toolOfDialog(parsed)).toBe(call.name);
    expect(dialogMatchesToolCall(parsed, call)).toBe(true);
    expect(dialogMatchesToolCall(parsed, { ...call, command: `${call.command} x` })).toBe(false);
    expect(dialogMatchesToolCall(parsed, { ...call, command: call.command.slice(0, -1) })).toBe(false);
    expect(terminalPromptAnswerability(parsed).choices.map((c) => c.key)).toEqual(keys);
  });

  it.each(['write-show-60x40', 'edit-show-60x40'])('%s stays informational: the screen does not spell its call', (name) => {
    const r = run(name);
    expect(parse(r).active).toBe(true);
    expect(dialogMatchesToolCall(parse(r), callOf(r))).toBe(false);
  });

  it('is not active with another key row, or with anything under it', () => {
    const r = run('bash-short-down-60x40');
    const rows = r.frames[0]!.screen;
    const at = rows.findIndex((row) => row.includes('tab to amend'));
    const active = (edit: (rows: string[]) => void): boolean => {
      const copy = [...rows];
      edit(copy);
      return parseTerminalPrompt(copy, { cols: r.cols })!.active;
    };
    expect(active(() => undefined)).toBe(true);
    for (const hint of [' enter to confirm · esc to cancel', ' enter to select · esc to cancel', ' tab to amend', ' q to quit · esc to cancel']) {
      expect(active((copy) => { copy[at] = hint; }), hint).toBe(false);
    }
    expect(active((copy) => { copy.splice(0, 2); copy.push('❯ ', ' '); })).toBe(false);
    // Only a rule as wide as the dialog's own is a session's name.
    expect(active((copy) => { copy.splice(0, 1); copy.push(`${'─'.repeat(40)} my-session ─`); })).toBe(false);
  });

  it('never takes a question that asks the same words for a permission dialog', () => {
    const ask = run('ask-plain-digit-60x40');
    const rows = ask.frames[0]!.screen.map((row) => row.replace('Keep the old files?', 'Do you want to proceed?').replace('1. Keep', '1. Yes').replace('2. Move to the archive', '2. No'));
    expect(parseTerminalPrompt(rows, { cols: ask.cols })?.active).toBe(false);
  });

  it('reads the plan dialog, with an editor set and without', () => {
    for (const name of ['plan-feedback-60x40', 'plan-editor-feedback-60x40']) {
      const r = run(name);
      const plan = parsePlanPrompt(r.frames[0]!.screen, { cols: r.cols })!;
      expect(plan).toMatchObject({ active: true, topRuleFound: true, cut: false, plan: { approve: { key: '2' }, feedback: { key: '3' }, bypass: false } });
      expect(parsePlanPrompt([...r.frames[0]!.screen.slice(2), '❯ ', '  ? for shortcuts'])!.active).toBe(false);
    }
    const typed = run('plan-feedback-60x40').frames.at(-1)!.screen;
    expect(parsePlanPrompt(typed)!.options[2]).toMatchObject({ key: '3', label: 'also empty the second folder', selected: true });
  });
});

describe('a dialog taller than the pane', () => {
  const at = (name: string) => {
    const r = run(name);
    return { r, parsed: parse(r), call: callOf(r) };
  };

  it('reads as open with its top off the screen, and binds as a cut dialog only', () => {
    const whole = at('bash-tall-show-60x40');
    expect(whole.parsed).toMatchObject({ active: true, topRuleFound: false, commandBoxed: true, cut: false });
    const tail = at('bash-taller-show-60x40');
    expect(tail.parsed).toMatchObject({ active: true, topRuleFound: false, cut: false });
    expect(tail.parsed).not.toHaveProperty('commandBoxed');
    for (const { parsed, call } of [whole, tail]) {
      expect(parsed.reason).toMatch(/^Dangerous rm operation .* literal path\)$/);
      expect(dialogMatchesToolCall(parsed, call)).toBe(false);
      expect(dialogMatchesToolCall(parsed, call, { topCut: true })).toBe(true);
      expect(dialogMatchesToolCall(parsed, { ...call, command: `${call.command} x` }, { topCut: true })).toBe(false);
      expect(dialogMatchesToolCall(parsed, { ...call, command: call.command.replace('step 12', 'step 99') }, { topCut: true })).toBe(false);
    }
    // All of a boxed command is on screen: one with more before it is another.
    expect(dialogMatchesToolCall(whole.parsed, { ...whole.call, command: `cd /tmp\n${whole.call.command}` }, { topCut: true })).toBe(false);
  });

  it('is not open when rows below are hidden', () => {
    const { r } = at('bash-taller-show-60x40');
    const rows = r.frames[0]!.screen.map((row) => row.replace('↑ 11 more lines', '↓ 11 more lines'));
    expect(rows).not.toEqual(r.frames[0]!.screen);
    expect(parseTerminalPrompt(rows, { cols: 60 })!.active).toBe(false);
  });
});

describe('a session with a name', () => {
  it('still waits for its person while a dialog is up, and no longer once it is gone', () => {
    for (const name of ['bash-named-show-60x40', 'ask-named-show-60x40', 'ask-named-show-44x15']) {
      const rows = run(name).frames[0]!.screen;
      const label = rows.filter((row) => row.trim()).at(-1)!;
      expect(label).toMatch(/^─+ my-session ─$/);
      expect(screenShowsActiveDialog(rows), name).toBe(true);
      // Answered: the name is over the input box now, and the dialog's text may still be above it.
      const text = rows.filter((row) => row.trim() && row !== label);
      expect(screenShowsActiveDialog([...text, '● Done.', label, '❯ ', '─'.repeat(label.length), '  ? for shortcuts']), name).toBe(false);
    }
  });
});

describe('the reworded countdown', () => {
  const DANGER = run('bash-danger-down-60x40');

  it('is read off and kept out of the reason and the hash', () => {
    const parsed = parse(DANGER);
    expect(parsed.autoDenyRemainingMs).toBeGreaterThan(100_000);
    expect(parsed.reason).toMatch(/^Dangerous rm operation .* literal path\)$/);
    const later = DANGER.frames[0]!.screen.map((row) => row.replace(/^ 1:\d\d, to avoid/, ' 0:35, to avoid'));
    expect(later).not.toEqual(DANGER.frames[0]!.screen);
    expect(parseTerminalPrompt(later, { cols: 60 })).toMatchObject({ autoDenyRemainingMs: 35_000, fingerprint: parsed.fingerprint });
    // A key at the desk stops it: Claude takes the row away.
    expect(parse(DANGER, 1)).not.toHaveProperty('autoDenyRemainingMs');
  });

  describe('through the registry', () => {
    let tmpDir: string;
    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-key-row-test-')); });
    afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

    const NOW = 1_800_000_000_000;
    const make = (rows: readonly string[], pending: { id: string; name: string; input: Record<string, unknown>; unanswered?: number } | null = null) => {
      const clock = { now: NOW };
      const h = { writes: [] as string[], logs: [] as string[], clock, mark: { bytes: 1, keyInputRevision: 3, incarnation: 'inc-1' }, rows };
      let next = 1;
      const registry = new ApprovalRegistry({
        wmuxDir: tmpDir,
        readScreenTail: async () => null,
        writeToSession: (_id, data) => { h.writes.push(data); return true; },
        readPromptScreen: async () => ({ rows: h.rows, cols: 60, mark: { ...h.mark } }),
        promptScreenMark: () => ({ ...h.mark }),
        pendingToolUse: () => pending,
        agentSessionId: () => 'session-1',
        promptReadDelay: async () => undefined,
        log: (_level, message) => { h.logs.push(message); },
        now: () => clock.now,
        newId: () => `req-${next++}`,
      });
      return { ...h, h, registry };
    };
    const logged = (t: ReturnType<typeof make>, text: RegExp) => vi.waitFor(() => { expect(t.logs.join('\n')).toMatch(text); }, { timeout: 10_000 });
    const create = async (t: ReturnType<typeof make>, { tool, input }: Run['calls'][number] = DANGER.calls[0]!) => {
      await t.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'hook', toolName: tool, toolInput: input, hookSessionId: 'session-1' });
      return t.registry.list().pending[0]!;
    };

    it('gives the phone the deadline and the whole command, and presses only its Yes', async () => {
      const t = make(DANGER.frames[0]!.screen);
      const record = await create(t);
      expect(record.choices).toEqual([{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
      expect(record.autoDenyAt).toBe(new Date(NOW + parse(DANGER).autoDenyRemainingMs!).toISOString());
      expect(t.registry.terminalPromptDetail(record.id)).toMatchObject({ command: DANGER.calls[0]!.input.command, truncated: false });
      const answer = (rows: readonly string[]) => {
        t.h.rows = rows;
        t.clock.now += 3_000;
        return t.registry.resolve({
          id: record.id, decision: 'approve', choiceKey: '1', promptFingerprint: record.promptFingerprint,
          resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER,
        });
      };
      expect(await answer(DANGER.frames[0]!.screen.map((row) => row.replace('rm -rf "$STAGE"/*', 'rm -rf "$OTHER"/*')))).toMatchObject({ ok: false, reason: 'prompt-changed' });
      expect(t.logs.join('\n')).toContain('outcome=prompt-changed:screen');
      expect(t.writes).toEqual([]);
    });

    it('takes the Yes while the countdown runs', async () => {
      const t = make(DANGER.frames[0]!.screen);
      const record = await create(t);
      t.h.rows = DANGER.frames[0]!.screen.map((row) => row.replace(/^ 1:\d\d, to avoid/, ' 0:35, to avoid'));
      t.clock.now += 3_000;
      expect(await t.registry.resolve({
        id: record.id, decision: 'approve', choiceKey: '1', promptFingerprint: record.promptFingerprint,
        resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER,
      })).toMatchObject({ ok: true });
      expect(t.writes).toEqual(['1']);
    });

    it('with its top scrolled off, is answerable only for the one call the transcript shows waiting', async () => {
      const tall = run('bash-taller-show-60x40');
      const { tool, input } = tall.calls[0]!;
      const call = { id: 'toolu_01', name: tool, input, unanswered: 1 };
      const answerable = async (pending: Parameters<typeof make>[1]) => {
        const t = make(tall.frames[0]!.screen, pending);
        return { t, record: await create(t, tall.calls[0]) };
      };
      const { t, record } = await answerable(call);
      expect(record.choices).toEqual([{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
      expect(t.registry.terminalPromptDetail(record.id)).toMatchObject({ command: input.command });
      for (const pending of [null, { ...call, unanswered: 2 }, { ...call, input: { ...input, command: `${input.command} x` } }]) {
        const { t: other, record: card } = await answerable(pending);
        expect(card).not.toHaveProperty('choices');
        await logged(other, /outcome=not-bound .* top=false .* cut=false/);
      }
    });

    it('offers a plan only with its text', async () => {
      const r = run('plan-feedback-60x40');
      const plan = r.calls[1]!.input.content!;
      const t = make(r.frames[0]!.screen);
      const record = await create(t, { tool: 'ExitPlanMode', input: { plan } });
      expect(record.form).toMatchObject({ kind: 'plan', actions: [{ id: 'approve-manual' }, { needsText: true }] });
      expect(t.registry.terminalPromptDetail(record.id)).toMatchObject({ command: plan });
      const bare = make(r.frames[0]!.screen);
      expect(await create(bare, { tool: 'ExitPlanMode', input: {} })).not.toHaveProperty('form');
      await logged(bare, /outcome=not-offered .* plan=true .* cut=false/);
    });

    it('logs why a dialog cannot be answered, as shapes only', async () => {
      const t = make(DANGER.frames[0]!.screen.map((row) => row.replace('tab to amend', 'q to quit')));
      const record = await create(t);
      expect(record).not.toHaveProperty('choices');
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      const line = t.logs.find((l) => l.includes('terminal prompt screen shape'))!;
      expect(line).toContain('outcome=not-active');
      expect(line).toContain('top=true boxed=true');
      expect(line).not.toMatch(/STAGE|Bash|proceed|rm /);
    });
  });
});
