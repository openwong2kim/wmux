// A permission dialog is answered only as far as it was read: with its top off
// the screen, with cells the ring no longer holds, and while an older question
// of the same pane is still pending. Real screens (fixtures/claude-dialogs)
// with made-up words in them.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalRegistry, type PromptScreenMark } from '../ApprovalRegistry';
import { renderPaneScreen } from '../../AwaitingScreenVerifier';
import { renderSeenPaneScreen, type FolderTrustSession } from '../../folderTrustState';
import { enqueueSnapshotJob, generateTextSnapshot } from '../../HeadlessSnapshot';
import { RingBuffer } from '../../RingBuffer';
import { noteScreenOutput } from '../../screenCheckpoint';
import { UNKNOWN_CELL } from '../../sessionTextReplay';
import { OutputModeTracker } from '../../util/outputModeTracker';
import { parseAskPicker } from '../askPicker';
import { questionOnScreen } from '../approvalKeystrokes';
import { parsePlanPrompt, parseTerminalPrompt, terminalPromptAnswerability } from '../terminalPromptParse';
import { DECISION_V2_WEB_ANSWER, TERMINAL_PROMPT_WEB_ANSWER, TERMINAL_PROMPT_WEB_DECLINE } from '../types';

const DIR = path.join(__dirname, 'fixtures', 'claude-dialogs', '2.1.358');
interface Run { cols: number; calls: Array<{ tool: string; input: Record<string, string> }>; frames: Array<{ screen: string[] }> }
const run = (name: string): Run => JSON.parse(fs.readFileSync(path.join(DIR, `claude-${name}.json`), 'utf8')) as Run;
const COLS = 60;
const RULE = '─'.repeat(COLS);
const EDGE = '╌'.repeat(COLS);

let tmpDir: string;
beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-prompt-whole-')); });
afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

type Pending = { id: string; name: string; input: Record<string, unknown>; unanswered: number } | null;
function make(screen: { rows: readonly string[]; unknown?: readonly string[] }, pending: Pending = null) {
  const h = {
    screen, pending, now: 1_800_000_000_000, writes: [] as string[],
    mark: { bytes: 1, keyInputRevision: 3, incarnation: 'inc-1' } as PromptScreenMark,
    /** After a read, before what it is used for. */
    onRead: (() => undefined) as () => void,
  };
  let next = 1;
  const registry = new ApprovalRegistry({
    wmuxDir: tmpDir,
    readScreenTail: async () => [...h.screen.rows],
    writeToSession: (_id, data) => { h.writes.push(data); return true; },
    readPromptScreen: async () => {
      const read = { ...h.screen, cols: COLS, mark: { ...h.mark } };
      h.onRead();
      return read;
    },
    promptScreenMark: () => ({ ...h.mark }),
    pendingToolUse: () => h.pending,
    agentSessionId: () => 'session-1',
    promptReadDelay: async () => undefined,
    schedule: (fn) => { void fn(); return () => undefined; },
    now: () => h.now,
    newId: () => `req-${next++}`,
  });
  return { h, registry };
}
const ask = async (t: ReturnType<typeof make>, tool: string, input: Record<string, unknown>) => {
  await t.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'hook', toolName: tool, toolInput: input, hookSessionId: 'session-1' });
  return t.registry.list().pending.find((r) => r.kind === 'terminal_prompt')!;
};

describe('a dialog whose title scrolled off', () => {
  const COMMAND = Array.from({ length: 45 }, (_, i) => `echo "step ${i + 1}"`);
  /** The last rows of a dialog 11 rows taller than the pane; `head` are its first visible rows. */
  const tall = (head: string[] = []): string[] => {
    const rest = ['', EDGE, '', ' This command requires approval', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' ↑ 11 more lines', ' tab to amend · esc to cancel'].slice(1);
    return [...head, ...COMMAND.slice(-(40 - head.length - rest.length)).map((row) => ` │ ${row}`), ...rest];
  };
  const asked = (rows: string[], extra: Record<string, unknown>) => {
    const input = { command: COMMAND.join('\n'), description: 'Count the steps', ...extra };
    const t = make({ rows }, { id: 'toolu_01', name: 'Bash', input, unanswered: 1 });
    return { t, record: ask(t, 'Bash', input) };
  };
  const record = (rows: string[], extra: Record<string, unknown> = {}) => asked(rows, extra).record;

  it('is offered for a call with the inputs its screen and its card can show', async () => {
    for (const extra of [{}, { timeout: 5_000, run_in_background: true }, { dangerouslyDisableSandbox: false }]) {
      const r = await record(tall(), extra);
      expect(r.choices).toEqual([{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
      expect(r).not.toHaveProperty('risk');
    }
  });

  it('is marked critical when the call itself asks to run outside the sandbox', async () => {
    for (const asks of [true, 'true']) {
      const r = await record(tall(), { dangerouslyDisableSandbox: asks });
      expect(r.choices).toHaveLength(2);
      expect(r.risk).toBe('critical');
    }
  });

  it('can only be declined for a call with an input nothing shows', async () => {
    const { t, record: created } = asked(tall(), { somewhere: 'another place' });
    const { id, ...rest } = await created;
    expect(rest).not.toHaveProperty('choices');
    t.h.now += 3_000;
    expect(await t.registry.resolve({ id, decision: 'deny', resolvedBy: 'phone', terminalPromptDecline: TERMINAL_PROMPT_WEB_DECLINE })).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['\x1b']);
  });

  it('stays informational while a title it does not know is still on screen', async () => {
    const boxed = (title: string): string[] => {
      const rows = [title, ' Count the steps', '', EDGE, ...COMMAND.slice(0, 20).map((row) => ` │ ${row}`), EDGE, '',
        ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' tab to amend · esc to cancel'];
      return rows;
    };
    const input = { command: COMMAND.slice(0, 20).join('\n'), description: 'Count the steps' };
    const of = (title: string) => ask(make({ rows: boxed(title) }, { id: 'toolu_01', name: 'Bash', input, unanswered: 1 }), 'Bash', input);
    expect((await of(' Bash command')).choices).toHaveLength(2);
    expect(await of(' Bash command · runs on build-box')).not.toHaveProperty('choices');
    expect(await of(' Bash command (runs on build-box)')).not.toHaveProperty('choices');
  });
});

describe('a dialog with cells the read could not see', () => {
  const SHORT = run('bash-short-down-60x40');
  const ROWS = SHORT.frames[0]!.screen;
  const { tool, input } = SHORT.calls[0]!;
  /** The screen with `text` in the row holding `at` unseen. */
  const unseen = (at: string, text: string) => {
    const i = ROWS.map((row) => row.includes(at)).lastIndexOf(true);
    expect(i).toBeGreaterThanOrEqual(0);
    const marked = ROWS.map((row, j) => (j !== i ? row : text && row.includes(text) ? row.replace(text, UNKNOWN_CELL.repeat(text.length)) : `${row.padEnd(50)}${UNKNOWN_CELL}`));
    return { rows: marked.map((row) => row.split(UNKNOWN_CELL).join(' ').trimEnd()), unknown: marked };
  };

  it.each([
    ['its title', 'Bash command', ''],
    ['its command', ' npm publish --dry-run', ''],
    ['its question', 'Do you want to proceed?', ''],
    ['an option', '4. No', ''],
    ['the end of a longer option', '2. Yes, and', ', and don’t ask again for: npm publish *'],
    ['its key row', 'tab to amend', ''],
  ])('is offered no answer when they are in %s', async (_where, at, text) => {
    expect((await ask(make({ rows: ROWS }), tool, input)).choices).toHaveLength(2);
    expect(await ask(make(unseen(at, text)), tool, input)).not.toHaveProperty('choices');
  });

  it('is offered no answer when they are under its key row', async () => {
    const rows = [...ROWS.slice(1), ''];
    expect((await ask(make({ rows }), tool, input)).choices).toHaveLength(2);
    expect(await ask(make({ rows, unknown: [...ROWS.slice(1), UNKNOWN_CELL] }), tool, input)).not.toHaveProperty('choices');
  });

  it('may have them above it: that is not the dialog', async () => {
    const unknown = ROWS.map((row, i) => (i < 20 ? UNKNOWN_CELL.repeat(COLS) : row));
    expect((await ask(make({ rows: ROWS, unknown }), tool, input)).choices).toHaveLength(2);
  });

  it('is answered only from a read that sees all of it', async () => {
    const t = make({ rows: ROWS });
    const record = await ask(t, tool, input);
    const press = () => t.registry.resolve({
      id: record.id, decision: 'approve', choiceKey: '1', promptFingerprint: record.promptFingerprint,
      resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER,
    });
    t.h.now += 3_000;
    t.h.screen = { rows: ROWS, unknown: unseen('1. Yes', '').unknown };
    expect(await press()).toMatchObject({ ok: false });
    expect(t.h.writes).toEqual([]);
    t.h.screen = { rows: ROWS };
    expect(await press()).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['1']);
  });

  it('keeps its answers when one read after a key misses some', async () => {
    const t = make({ rows: ROWS }, { id: 'toolu_01', name: tool, input, unanswered: 1 });
    const { id } = await ask(t, tool, input);
    t.h.now += 3_000;
    t.h.mark.keyInputRevision++;
    t.h.screen = unseen('1. Yes', '');
    t.h.onRead = () => { t.h.screen = { rows: ROWS }; };
    t.registry.noteFenceInput('pty-a');
    await vi.waitFor(() => {
      const pending = t.registry.list().pending;
      expect(pending).toHaveLength(1);
      expect(pending[0]!.id).not.toBe(id);
      expect(pending[0]!.choices).toHaveLength(2);
    }, { timeout: 10_000 });
  });

  it('holds for a plan too, on the record and at the answer', async () => {
    const r = run('plan-feedback-60x40');
    const rows = r.frames[0]!.screen;
    const unknown = rows.map((row) => (row.includes('manually approve') ? `${row.trimEnd()} ${UNKNOWN_CELL}` : row));
    expect(unknown).not.toEqual(rows);
    const plan = { plan: r.calls[1]!.input.content! };
    expect(await ask(make({ rows, unknown }), 'ExitPlanMode', plan)).not.toHaveProperty('form');
    const t = make({ rows });
    const record = await ask(t, 'ExitPlanMode', plan);
    t.h.now += 3_000;
    t.h.screen = { rows, unknown };
    expect(await t.registry.resolve({
      id: record.id, decision: 'approve', resolvedBy: 'device Test phone (dev-1)',
      decisionV2: { ticket: DECISION_V2_WEB_ANSWER, requestId: '01J00000000000000000000000', formFingerprint: record.formFingerprint!, action: 'approve-manual' },
    } as Parameters<typeof t.registry.resolve>[0])).toMatchObject({ ok: false });
    expect(t.h.writes).toEqual([]);
  });

  // Claude's fullscreen view draws no blank that is there already, so after
  // hours of output a replay of the ring alone has seen none of them.
  it.each([[true, 2], [false, undefined]])('in a long session reads them from the screen checkpoint (kept: %s)', async (kept, choices) => {
    const ring = new RingBuffer(8192, 'node');
    const modes = new OutputModeTracker();
    const size = { cols: COLS, rows: ROWS.length };
    const feed = async (text: string) => {
      ring.write(Buffer.from(text));
      modes.feed(text, ring.totalBytesWritten);
      if (kept) noteScreenOutput(ring, modes, () => size);
      await enqueueSnapshotJob(async () => undefined);
    };
    await feed('\x1b[?1049h\x1b[2J');
    for (let i = 0; i < 600; i++) await feed(`\x1b[1;1H● line ${i}`.padEnd(40));
    await feed(ROWS.flatMap((row, i) => [...row.matchAll(/\S+/g)].map((m) => `\x1b[${i + 1};${m.index + 1}H${m[0]}`)).join(''));
    const pane = { meta: size, ptyProcess: size, ringBuffer: ring, bridge: { isMuted: false, outputModes: modes } } as unknown as FolderTrustSession;
    expect((await renderPaneScreen(() => pane, generateTextSnapshot))!.unknown).toBeDefined();
    const seen = (await renderSeenPaneScreen(() => pane, generateTextSnapshot))!;
    expect(seen.unknown === undefined).toBe(kept);
    expect(seen.mark).toBe(ring.totalBytesWritten);
    expect(seen.rows.slice(20)).toEqual(ROWS.slice(20).map((row) => row.trimEnd()));
    // A reader that polls parses the same bytes once.
    let parses = 0;
    const counted: typeof generateTextSnapshot = (request) => { parses++; return generateTextSnapshot(request); };
    for (let i = 0; i < 3; i++) await renderSeenPaneScreen(() => pane, counted, { reuse: true });
    expect(parses).toBe(kept ? 2 : 1);
    expect((await ask(make({ rows: seen.rows, ...(seen.unknown ? { unknown: seen.unknown } : {}) }), tool, input)).choices?.length).toBe(choices);
  });

  it('is not answerable with two plain Yes', () => {
    const rows = ROWS.map((row) => row.replace(/2\. Yes, and.*/, '2. Yes'));
    const parsed = parseTerminalPrompt(rows, { cols: COLS })!;
    expect(parsed).toMatchObject({ active: true, cut: false });
    expect(terminalPromptAnswerability(parsed)).toEqual({ answerable: false, choices: [] });
  });
});

describe('an older question still pending under a permission dialog', () => {
  const QUESTION = { question: 'Which size?', choices: [{ key: '1', label: 'Small' }, { key: '2', label: 'Medium' }, { key: '3', label: 'Large' }] };
  const LISTED = ['cat > notes.txt <<END', 'Which size?', '1. Small', '2. Medium', '3. Large', '4. Type something.', 'END'];
  const dialog = (foot = ' tab to amend · esc to cancel'): string[] => [
    '', RULE, ' Bash command', ' Write the notes', '', EDGE, ...LISTED.map((row) => ` │ ${row}`), EDGE, '',
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', foot,
  ];
  const ASKED = (JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'terminal-prompts', 'claude-ask-multi-01-q1.json'), 'utf8')) as { screen: string[] }).screen;
  const asked = async () => {
    const t = make({ rows: ASKED });
    await t.registry.noteHookAwaitingInput({ sessionId: 'pty-a', agent: 'claude', attribution: 'exact', ...QUESTION });
    return { t, id: t.registry.list().pending[0]!.id };
  };

  it('is answered while it is the dialog that is up', async () => {
    const { t, id } = await asked();
    expect(await t.registry.resolve({ id, decision: 'approve', choiceKey: '1', resolvedBy: 'phone' })).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['1']);
  });

  it.each([['approve', '1'], ['deny', undefined]] as const)('takes no %s from rows a shown command holds, and ends', async (decision, choiceKey) => {
    expect(questionOnScreen(dialog(), QUESTION)).toBe('match');
    const { t, id } = await asked();
    t.h.screen = { rows: dialog() };
    expect(await t.registry.resolve({ id, decision, ...(choiceKey ? { choiceKey } : {}), resolvedBy: 'phone' })).toMatchObject({ ok: false, reason: 'prompt-gone' });
    expect(t.h.writes).toEqual([]);
    expect(t.registry.list().pending).toEqual([]);
  });

  it('may use a permission dialog\'s own words in a narrow pane', async () => {
    const choices = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
    const rows = run('ask-plain-digit-60x40').frames[0]!.screen.map((row) => row
      .replace('Keep the old files?', 'Do you want to proceed?').replace('1. Keep', '1. Yes').replace('2. Move to the archive', '2. No')
      .replace(/\S.* · esc to cancel/, 'esc to cancel'));
    expect(parseTerminalPrompt(rows)?.active).toBe(true);
    const t = make({ rows });
    await t.registry.noteHookAwaitingInput({ sessionId: 'pty-a', agent: 'claude', attribution: 'exact', question: 'Do you want to proceed?', choices });
    expect(await t.registry.resolve({ id: t.registry.list().pending[0]!.id, decision: 'approve', choiceKey: '1', resolvedBy: 'phone' })).toMatchObject({ ok: true });
  });

  it('can be cancelled when a short pane hides the tab bar of several', async () => {
    const rows = ASKED.slice(ASKED.findIndex((row) => row.startsWith('Which size?')));
    expect(parseAskPicker(rows)).toBeNull();
    const t = make({ rows });
    await t.registry.noteHookAwaitingInput({ sessionId: 'pty-a', agent: 'claude', attribution: 'exact', ...QUESTION, questionShape: 'multi-question' });
    const { id } = t.registry.list().pending[0]!;
    expect(await t.registry.resolve({ id, decision: 'approve', choiceKey: '1', resolvedBy: 'phone' })).toMatchObject({ ok: false, reason: 'needs-v2' });
    expect(t.h.writes).toEqual([]);
    expect(await t.registry.resolve({ id, decision: 'deny', resolvedBy: 'phone' })).toMatchObject({ ok: true });
    expect(t.h.writes).toEqual(['\x1b']);
  });

  it.each([['approve', '1'], ['deny', undefined]] as const)('takes no %s over a dialog this version does not know, and stays', async (decision, choiceKey) => {
    const { t, id } = await asked();
    t.h.screen = { rows: dialog(' q to quit') };
    expect(parseTerminalPrompt(dialog(' q to quit'), { cols: COLS })!.active).toBe(false);
    expect(await t.registry.resolve({ id, decision, ...(choiceKey ? { choiceKey } : {}), resolvedBy: 'phone' })).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(t.h.writes).toEqual([]);
    expect(t.registry.list().pending).toHaveLength(1);
  });
});

describe('every recorded question', () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.json') ? [path.join(dir, e.name)] : []));

  it('reads as a question, never as a permission dialog or a plan, so its card stays answerable', () => {
    let seen = 0;
    for (const file of files(path.join(__dirname, 'fixtures'))) {
      const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { cols?: number; screen?: string[]; frames?: Array<{ screen: string[] }> };
      for (const rows of [d.screen, ...(d.frames ?? []).map((f) => f.screen)]) {
        if (!rows || !Array.isArray(rows) || !rows.some((row) => /^ *(?:❯ *)?\d+\. +(?:\[.\] )?Type something/.test(row))) continue;
        seen++;
        expect(parseAskPicker(rows)?.view, file).toBe('question');
        const opts = d.cols ? { cols: d.cols } : {};
        expect(parseTerminalPrompt(rows, opts)?.active ?? false, file).toBe(false);
        expect(parsePlanPrompt(rows, opts)?.active ?? false, file).toBe(false);
      }
    }
    expect(seen).toBeGreaterThan(40);
  });
});
