// Permission dialogs of a background agent, as Claude Code draws them while the
// lead has nothing to do: the key hint has a part more (`tab to amend · ctrl+x
// ctrl+k twice to stop background agents · esc to cancel`), which a narrow pane
// cuts, a narrow pane draws the title in two columns, and the call is in the
// agent's own transcript, not in the lead's. None of them could be allowed from
// the phone. Real screens (fixtures/claude-dialogs) with made-up words.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApprovalRegistry, type PromptScreenMark } from '../ApprovalRegistry';
import { type ApprovalRequest, TERMINAL_PROMPT_WEB_ANSWER, TERMINAL_PROMPT_WEB_DECLINE } from '../types';
import { screenShowsLiveAgent } from '../../recoveryHint';
import { screenBlocksChatSend, screenShowsActiveDialog, screenShowsPermissionDialog } from '../../transcript/chatScreenGate';
import { AgentToolUsesReader, type LastCalls, type SessionToolUses, type TranscriptCalls } from '../../transcript/agentToolUses';
import type { PendingToolUse } from '../../transcript/pendingToolUse';
import { parseAskPicker } from '../askPicker';
import { parsePlanPrompt, parseTerminalPrompt, terminalPromptAnswerability, toolOfDialog } from '../terminalPromptParse';

const DIR = path.join(__dirname, 'fixtures', 'claude-dialogs');
interface Call { tool: string; input: Record<string, string> }
interface Run { cols: number; agent: Call[]; calls: Call[]; frames: Array<{ screen: string[] }> }
const run = (name: string, version = '2.1.358'): Run =>
  JSON.parse(fs.readFileSync(path.join(DIR, version, `claude-${name}.json`), 'utf8')) as Run;
const parse = (r: Run, frame = 0) => parseTerminalPrompt(r.frames[frame]!.screen, { cols: r.cols })!;

describe('the key hint while a background agent runs', () => {
  it.each([
    ['agent-short-down-44x40', '2.1.358', 'Bash', ['1', '4'], true],
    ['agent-short-down-60x40', '2.1.358', 'Bash', ['1', '4'], true],
    ['agent-short-down-120x40', '2.1.358', 'Bash', ['1', '4'], true],
    ['agent-short-down-44x40', '2.1.339', 'Bash', ['1', '4'], true],
    ['agent-danger-down-44x40', '2.1.358', 'Bash', ['1', '2'], true],
    ['agent-danger-down-60x40', '2.1.358', 'Bash', ['1', '2'], true],
    ['agent-search-show-44x40', '2.1.358', 'WebSearch', ['1'], true],
    ['agent-fetch-show-44x40', '2.1.358', 'WebFetch', ['1', '3'], true],
    ['agent-tall-show-44x40', '2.1.358', undefined, ['1', '2'], false],
    ['agent-tall-show-60x40', '2.1.358', undefined, ['1', '2'], false],
  ] as const)('%s (%s) is active', (name, version, tool, keys, whole) => {
    const r = run(name, version);
    r.frames.forEach((_, i) => {
      expect(parse(r, i)).toMatchObject({ active: true, topRuleFound: whole, cut: false, fingerprint: parse(r).fingerprint });
    });
    const parsed = parse(r);
    expect(toolOfDialog(parsed)).toBe(tool);
    if (tool === 'Bash') {
      expect(parsed.title).toBe('Bash command · from the general-purpose agent');
      expect(parsed.descriptionRows.join(' ')).toBe(r.agent[0]!.input.description);
    }
    expect(terminalPromptAnswerability(parsed).choices.map((c) => c.key)).toEqual(keys);
  });

  it('is that part and no other', () => {
    const r = run('agent-short-down-60x40');
    const rows = r.frames[0]!.screen;
    const at = rows.findIndex((row) => row.includes('tab to amend'));
    const active = (hint: string): boolean => {
      const copy = [...rows];
      copy[at] = ` ${hint}`;
      return parseTerminalPrompt(copy, { cols: r.cols })!.active;
    };
    // The last one is as drawn in a pane of 30 columns.
    for (const part of ['amend · ctrl+x ctrl+k twice to stop background agents', 'amend · ctrl+x ctrl+k twice to sto…', 'amend · c…', 'amen…']) {
      expect(active(`tab to ${part} · esc to cancel`), part).toBe(true);
    }
    for (const part of ['amend · ctrl+x ctrl+k twice to sto', 'amend · ctrl+x ctrl+k to delete', 'amend · enter to select', 'amend · shift+tab…', 'amen', 'switch…', 'amend · ctrl+x ctrl+k twice to stop background agents now']) {
      expect(active(`tab to ${part} · esc to cancel`), part).toBe(false);
    }
    for (const hint of ['ctrl+x ctrl+k twice to stop background agents · esc to cancel', 'ctrl+x ctrl+k twice to stop background ag… · esc to cancel']) expect(active(hint), hint).toBe(true);
    for (const hint of ['ctrl+x ctrl+e to edit · esc to cancel', 'ctrl+x to edit… · esc to cancel', 'ctrl+k… · esc to cancel', 'tab to amend · ctrl+x ctr…', 'tab to amend · ctrl+x ctr… · esc to cancel · more', '… · esc to cancel']) expect(active(hint), hint).toBe(false);
  });

  // Measured: the hint of a question and of a plan stays what it is, as the
  // lead is at work then, and an agent cannot ask either itself.
  it('is not under the lead\'s own question, plan or command', () => {
    expect(parseAskPicker(run('ask-lead-ask-digit-60x40').frames[0]!.screen)).not.toBeNull();
    expect(parsePlanPrompt(run('lead-plan-show-60x40').frames[0]!.screen)).toMatchObject({ active: true, cut: false });
    expect(parse(run('lead-bash-show-60x40'))).toMatchObject({ active: true, title: 'Bash command' });
    for (const name of ['ask-lead-ask-digit-60x40', 'lead-plan-show-60x40', 'lead-bash-show-60x40']) {
      expect(run(name).frames[0]!.screen.join('\n')).not.toContain('ctrl+x');
    }
  });

  it.each(['agent-short-down-44x40', 'agent-danger-down-60x40', 'agent-tall-show-44x40'])('%s holds the keyboard for every other reader of the screen', (name) => {
    const rows = run(name).frames[0]!.screen;
    expect(screenShowsActiveDialog(rows)).toBe(true);
    expect(screenShowsPermissionDialog(rows)).toBe(true);
    expect(screenBlocksChatSend(rows)).toBe(true);
    expect(screenShowsLiveAgent(rows, 'claude')).toBe(true);
  });
});

describe('a title in two columns', () => {
  const r = run('agent-short-down-44x40');
  const rows = r.frames[0]!.screen;
  const at = rows.findIndex((row) => row.includes('· from the general-purpose'));
  const titled = (...title: string[]) => parseTerminalPrompt([...rows.slice(0, at), ...title, ...rows.slice(at + 2)], { cols: r.cols })!;

  it('is one title, whichever column is the longer one', () => {
    expect(rows[at + 1]).toMatch(/^ command +agent$/);
    expect(titled(' PowerShell · from the', ' command    general-purpose', '            agent')).toMatchObject({
      title: 'PowerShell command · from the general-purpose agent', descriptionRows: ['Try the publish step'],
    });
  });

  it('is left as it is when it is none that wmux knows', () => {
    for (const title of [[' Edit       · from the general-purpose', ' file       agent'], [' Bash       · from the general-purpose', ' command on build-box agent']]) {
      const parsed = titled(...title);
      expect(toolOfDialog(parsed), title[0]).toBeUndefined();
      expect(parsed.title ?? '').not.toMatch(/agent$/);
    }
  });
});

let tmpDir: string;
beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-prompt-agents-')); });
afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

const AGENT = 'a1b2c3d4e5f6a7b8c';
const OTHER = 'ffffffffffffffff0';
const START = 1_800_000_000_000;
const waiting = (id: string, call: Call): PendingToolUse => ({ id, name: call.tool, input: call.input });
const last = (calls: PendingToolUse[], more: Partial<LastCalls> = {}): LastCalls => ({ waiting: calls, done: [], ...more });

/** A pane whose screen is `r`, drawn for a call of the agent AGENT. */
function make(r: Run) {
  const call = r.agent[0]!;
  const logs: string[] = [];
  const h = {
    rows: r.frames[0]!.screen,
    lead: null as PendingToolUse | null,
    /** The transcripts: each agent's last calls, and the lead's when it is not `lead`. */
    agents: new Map<string, TranscriptCalls>([[AGENT, last([waiting('toolu_agent', call)])]]) as SessionToolUses['agents'],
    leadCalls: null as TranscriptCalls | null,
    /** The real reader's answer, in place of these. */
    read: null as (() => Promise<SessionToolUses>) | null,
    session: 'session-1',
    mark: { bytes: 1, keyInputRevision: 3, incarnation: 'inc-1' } as PromptScreenMark,
    now: START,
    writes: [] as string[],
  };
  let next = 1;
  const registry = new ApprovalRegistry({
    wmuxDir: tmpDir,
    readScreenTail: async () => [...h.rows],
    writeToSession: (_id, data) => { h.writes.push(data); return true; },
    readPromptScreen: async () => ({ rows: h.rows, cols: r.cols, mark: { ...h.mark } }),
    promptScreenMark: () => ({ ...h.mark }),
    pendingToolUse: () => h.lead,
    sessionToolUses: async () => (h.read ? h.read() : { lead: h.leadCalls ?? last(h.lead ? [h.lead] : []), agents: h.agents }),
    agentSessionId: () => h.session,
    promptReadDelay: async () => undefined,
    schedule: (fn) => { void fn(); return () => undefined; },
    log: (_level, message) => { logs.push(message); },
    now: () => h.now,
    newId: () => `req-${next++}`,
  });
  const hook = (made: Call = call, agentId: string | undefined = AGENT, hookSessionId = 'session-1') => registry.noteTerminalPrompt({
    sessionId: 'pty-a', agent: 'claude', source: 'hook', toolName: made.tool, toolInput: made.input, hookSessionId, ...(agentId ? { agentId } : {}),
  });
  const pending = (): ApprovalRequest => registry.list().pending.find((p) => p.kind === 'terminal_prompt')!;
  const press = (record: ApprovalRequest, key: string, authorize?: () => Promise<'ok'>) => registry.resolve({
    id: record.id, decision: key === '1' ? 'approve' : 'deny', choiceKey: key, promptFingerprint: record.promptFingerprint,
    resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER, ...(authorize ? { authorize } : {}),
  });
  const logged = (text: RegExp) => vi.waitFor(() => { expect(logs.join('\n')).toMatch(text); }, { timeout: 3_000 });
  /** AGENT's last calls, besides or in place of the one drawn. */
  const agentCalls = (calls: TranscriptCalls, id = AGENT) => { h.agents = new Map([...h.agents as ReadonlyMap<string, TranscriptCalls>, [id, calls]]); };
  const noAllow = async () => {
    expect(pending()).not.toHaveProperty('choices');
    await logged(/screen shape outcome=not-bound/);
  };
  return { h, registry, call, hook, pending, press, logged, agentCalls, noAllow };
}
type T = ReturnType<typeof make>;

const WHOLE = run('agent-danger-down-60x40');
const TALL = run('agent-tall-show-44x40');
const edit: Call = { tool: 'Edit', input: { file_path: '/a', old_string: 'x', new_string: 'y' } };
/** The same command and description, and yet another call. */
const twin: Call = { tool: 'Bash', input: { ...WHOLE.agent[0]!.input, timeout: '9000' } };

describe('a background agent\'s dialog is answered from the phone', () => {
  it.each([
    ['agent-short-down-44x40', '4'], ['agent-short-down-60x40', '4'], ['agent-short-down-120x40', '4'],
    ['agent-danger-down-44x40', '2'], ['agent-danger-down-60x40', '2'], ['agent-danger-down-120x40', '2'],
  ])('%s: allowed with 1, refused with %s, declined with Esc', async (name, no) => {
    for (const key of ['1', no, 'esc']) {
      const t = make(run(name));
      await t.hook();
      const record = t.pending();
      expect(record.choices).toEqual([{ key: '1', label: 'Yes' }, { key: no, label: 'No' }]);
      expect(t.registry.terminalPromptDetail(record.id)).toMatchObject({ command: t.call.input.command, truncated: false });
      t.h.now += 3_000;
      expect(await (key === 'esc'
        ? t.registry.resolve({ id: record.id, decision: 'deny', resolvedBy: 'phone', terminalPromptDecline: TERMINAL_PROMPT_WEB_DECLINE })
        : t.press(record, key))).toMatchObject({ ok: true });
      expect(t.h.writes).toEqual([key === 'esc' ? '\x1b' : key]);
    }
  });

  it('while the lead and other agents wait for something else', async () => {
    const t = make(WHOLE);
    t.h.lead = { ...waiting('toolu_lead', { tool: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }), unanswered: 1 };
    t.agentCalls(last([waiting('b1', edit), waiting('b2', { tool: 'Bash', input: { command: 'echo something else' } })]), OTHER);
    await t.hook();
    t.h.now += 3_000;
    expect(await t.press(t.pending(), '1')).toMatchObject({ ok: true });
  });

  it('on its first card, though its transcript has the call only a moment after the hook', async () => {
    const t = make(WHOLE);
    let looks = 0;
    const agents = t.h.agents;
    t.h.read = async () => ({ lead: last([]), agents: ++looks < 2 ? new Map([[AGENT, last([])]]) : agents });
    await t.hook();
    expect(t.pending()).toMatchObject({ id: 'req-1', choices: [{ key: '1' }, { key: '2' }] });
  });

  it('by its hook alone when it has no transcript', async () => {
    const t = make(WHOLE);
    t.h.agents = new Map();
    await t.hook();
    t.h.now += 3_000;
    expect(await t.press(t.pending(), '1')).toMatchObject({ ok: true });
  });
});

describe('a background agent\'s dialog when the lead\'s turn ends', () => {
  const press = async (t: T) => {
    t.h.now += 3_000;
    return t.press(t.pending(), '1');
  };

  it('stays and is answered, also when the turn ends while it is read', async () => {
    const t = make(WHOLE);
    await t.hook();
    const { id } = t.pending();
    expect(t.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(true);
    expect(t.pending().id).toBe(id);
    expect(await press(t)).toMatchObject({ ok: true });

    const early = make(WHOLE);
    const reading = early.hook();
    // No card yet, and one is on its way: the screen is to be watched.
    expect(early.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(true);
    await reading;
    expect(await press(early)).toMatchObject({ ok: true });
  });

  // Another agent that ends is told to the lead as a prompt (UserPromptSubmit),
  // and the lead's answer to it ends with a Stop: both with this dialog up.
  it('stays and is answered when another agent ends', async () => {
    for (const early of [false, true]) {
      const t = make(WHOLE);
      const reading = t.hook();
      if (!early) await reading;
      await t.registry.expireForSession('pty-a', 'prompt-submitted', 'awaiting_input');
      await reading;
      t.registry.endTurnBehindAgents('pty-a', [AGENT]);
      expect(await press(t), String(early)).toMatchObject({ ok: true });
    }
  });

  it('ends with an agent that no longer runs', async () => {
    const t = make(WHOLE);
    await t.hook();
    t.registry.endTurnBehindAgents('pty-a', [OTHER]);
    await vi.waitFor(() => { expect(t.registry.list().pending).toEqual([]); }, { timeout: 3_000 });
  });

  it('ends with an answer on its way', async () => {
    const t = make(WHOLE);
    await t.hook();
    const { id } = t.pending();
    expect(await press(t)).toMatchObject({ ok: true });
    t.registry.endTurnBehindAgents('pty-a', [AGENT]);
    await vi.waitFor(() => { expect(t.registry.list().recentlyResolved.find((r) => r.id === id)?.state).toBe('resolved'); }, { timeout: 3_000 });
  });

  it('stays as a card that was made again without an answer', async () => {
    const t = make(WHOLE);
    await t.hook();
    await t.hook(twin, OTHER);
    expect(await press(t)).toMatchObject({ ok: false, reason: 'prompt-changed' });
    const again = t.pending();
    expect(again).not.toHaveProperty('choices');
    expect(t.registry.endTurnBehindAgents('pty-a', [AGENT, OTHER])).toBe(true);
    expect(t.pending().id).toBe(again.id);
  });

  it('gives way to the dialog that took its place', async () => {
    const next = run('agent-short-down-60x40');
    for (const sent of [false, true]) {
      const t = make(WHOLE);
      await t.hook();
      const { id } = t.pending();
      if (sent) expect(await press(t)).toMatchObject({ ok: true });
      await t.registry.followReplacedPrompt('pty-a');
      expect(t.pending().id).toBe(id);
      t.h.rows = next.frames[0]!.screen;
      await t.registry.followReplacedPrompt('pty-a');
      expect(t.pending().id).not.toBe(id);
      expect(t.pending().summary).toContain('npm publish --dry-run');
      expect(t.pending()).not.toHaveProperty('choices');
      expect(t.registry.list().recentlyResolved.find((r) => r.id === id)?.state).toBe(sent ? 'resolved' : 'superseded');
      // That one is an agent's too, whichever: it stays while any runs.
      expect(t.registry.endTurnBehindAgents('pty-a', [OTHER])).toBe(true);
    }
  });

  it('does not keep what the lead asks', async () => {
    const r = run('lead-bash-show-60x40');
    const t = make({ ...r, agent: r.calls });
    await t.hook(r.calls[0]!, '');
    expect(t.pending().choices).toHaveLength(2);
    expect(t.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(false);
    await vi.waitFor(() => { expect(t.registry.list().pending).toEqual([]); }, { timeout: 3_000 });
  });
});

describe('a background agent\'s dialog is not offered', () => {
  it.each<[string, (t: T) => void]>([
    ['when the call has its result', (t) => t.agentCalls(last([]))],
    ['when its transcript cannot be read', (t) => t.agentCalls('unreadable')],
    ['when the agent waits for the same call twice', (t) => t.agentCalls(last([waiting('a', t.call), waiting('b', t.call)]))],
    ['when the agent waits for the same command twice', (t) => t.agentCalls(last([waiting('a', t.call), waiting('b', twin)]))],
    ['when another agent waits with the same command', (t) => t.agentCalls(last([waiting('b1', twin)]), OTHER)],
    ['when another agent waits with a command that holds a character nobody sees', (t) => t.agentCalls(last([waiting('b1', { tool: 'Bash', input: { command: 'echo a\u200bb' } })]), OTHER)],
    ['when the lead waits with the same command', (t) => { t.h.leadCalls = last([waiting('l1', twin)]); }],
    ['when another transcript cannot be read', (t) => t.agentCalls('unreadable', OTHER)],
    ['when the lead\'s transcript cannot be read', (t) => { t.h.leadCalls = 'unreadable'; }],
    ['when not all of the agents are known', (t) => { t.h.agents = 'unreadable'; }],
    ['when the transcripts cannot be read', (t) => { t.h.read = async () => { throw new Error('gone'); }; }],
    ['when its command is not the one on screen', (t) => { t.h.rows = t.h.rows.map((row) => row.replace('rm -rf "$STAGE"/*', 'rm -rf "$OTHER"/*')); }],
  ])('%s', async (_when, change) => {
    const t = make(WHOLE);
    change(t);
    await t.hook();
    await t.noAllow();
  });

  it('when the hook names no agent, another one, or another session', async () => {
    for (const [agentId, session] of [['', 'session-1'], [OTHER, 'session-1'], [AGENT, 'session-0']] as const) {
      const t = make(TALL);
      await t.hook(t.call, agentId, session);
      await t.noAllow();
    }
  });

  it('when two agents ask at once', async () => {
    for (const second of [twin, WHOLE.agent[0]!, edit]) {
      const t = make(WHOLE);
      await Promise.all([t.hook(), t.hook(second, OTHER)]);
      await t.noAllow();
    }
  });

  it('as the first of two in its title', async () => {
    const t = make(run('agent-short-down-120x40'));
    t.h.rows = t.h.rows.map((row) => (/^ Bash command · from the/.test(row) ? `${row.trimEnd()}      1 of 2` : row));
    expect(t.h.rows.join('\n')).toContain('1 of 2');
    await t.hook();
    await t.logged(/screen shape outcome=/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it.each(['agent-tall-show-44x40', 'agent-tall-show-60x40', 'agent-tall-show-120x40'])('with its title off the screen: %s', async (name) => {
    const t = make(run(name));
    await t.hook();
    await t.noAllow();
  });

  // An agent writes what it likes into its command: a row of it is no title.
  it('with a title that is a row of its text', async () => {
    const t = make(TALL);
    const at = t.h.rows.findIndex((row) => row.trim());
    t.h.rows = t.h.rows.map((row, i) => (i === at ? ' Bash command · from the general-purpose agent' : row));
    await t.hook();
    await t.noAllow();
  });
});

describe('the lead\'s dialog whose title is off the screen', () => {
  const tall = (): T => {
    const t = make(TALL);
    t.h.lead = { ...waiting('toolu_lead', t.call), unanswered: 1 };
    t.h.agents = new Map();
    return t;
  };

  it('is offered while nobody else waits for anything', async () => {
    const t = tall();
    await t.hook(t.call, '');
    t.h.now += 3_000;
    expect(await t.press(t.pending(), '1')).toMatchObject({ ok: true });
  });

  it.each<[string, Call]>([
    ['an edit', edit],
    ['a page', { tool: 'WebFetch', input: { url: 'https://example.com/', prompt: 'x' } }],
    ['another command', { tool: 'Bash', input: { command: 'echo something else' } }],
    // With a rule that says so, this asks too.
    ['an agent', { tool: 'Agent', input: { prompt: 'x' } }],
  ])('is not while an agent waits for %s', async (_what, rival) => {
    const t = tall();
    t.h.agents = new Map([[OTHER, last([waiting('b1', rival)])]]);
    await t.hook(t.call, '');
    await t.noAllow();

    const later = tall();
    await later.hook(later.call, '');
    const record = later.pending();
    expect(record.choices).toHaveLength(2);
    later.h.now += 3_000;
    later.h.agents = new Map([[OTHER, last([waiting('b1', rival)])]]);
    expect(await later.press(record, '1')).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(later.h.writes).toEqual([]);
  });

  it('is not pressed once another request is pending, or its own is gone', async () => {
    for (const change of [(t: T) => t.hook(edit, OTHER), (t: T) => t.registry.expireForSession('pty-a', 'session-start', 'awaiting_input')]) {
      const t = tall();
      await t.hook(t.call, '');
      const record = t.pending();
      t.h.now += 3_000;
      await change(t);
      expect(await t.press(record, '1')).toMatchObject({ ok: false, reason: 'prompt-changed' });
      expect(t.h.writes).toEqual([]);
    }
  });
});

/** Real files, by the real reader. */
describe('a request is over only when its transcript says so', () => {
  const at = (ms: number) => ({ timestamp: new Date(START + ms).toISOString() });
  const says = (id: string, ms: number, ...calls: PendingToolUse[]) =>
    ({ type: 'assistant', isSidechain: true, ...at(ms), message: { id, content: calls.length ? calls.map((c) => ({ type: 'tool_use', ...c })) : [{ type: 'text', text: 'Done.' }] } });
  const result = (id: string, ms: number) => ({ type: 'user', isSidechain: true, ...at(ms), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
  const entries: Record<string, unknown[]> = {};
  const write = (id: string, ...more: unknown[]) => {
    entries[id] = [...(entries[id] ?? []), ...more];
    fs.writeFileSync(path.join(tmpDir, 'session-1', 'subagents', `agent-${id}.jsonl`), entries[id].map((e) => `${JSON.stringify(e)}\n`).join(''));
  };
  const lead = (...more: unknown[]) => fs.appendFileSync(path.join(tmpDir, 'session-1.jsonl'), more.map((e) => `${JSON.stringify({ ...e as object, isSidechain: false })}\n`).join(''));
  /** AGENT waits for the dialog's call; OTHER asked `asked` before, and nothing of it is written. */
  const pane = async (asked: Call = twin) => {
    for (const id of Object.keys(entries)) delete entries[id];
    fs.mkdirSync(path.join(tmpDir, 'session-1', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'session-1.jsonl'), '');
    const t = make(WHOLE);
    const reader = new AgentToolUsesReader();
    t.h.read = () => reader.read(path.join(tmpDir, 'session-1.jsonl'));
    write(OTHER, says('m0', -5_000));
    t.h.rows = ['nothing yet'];
    await t.hook(asked, OTHER);
    await t.registry.expireForSession('pty-a', 'screen-cleared', 'terminal_prompt');
    t.h.rows = WHOLE.frames[0]!.screen;
    t.h.now += 60_000;
    write(AGENT, says('a1', 59_000, waiting('toolu_agent', t.call)));
    return t;
  };

  it('not when its call was never written', async () => {
    const t = await pane(edit);
    await t.hook();
    await t.noAllow();
  });

  it('not when its call is written late, and waits', async () => {
    const t = await pane(edit);
    write(OTHER, says('m1', -100, waiting('b1', edit)));
    await t.hook();
    await t.noAllow();
  });

  it('not with the result of a call before it, or of its twin', async () => {
    const before = await pane(edit);
    write(OTHER, says('m1', -3_000, waiting('b1', edit)), result('b1', -2_000));
    await before.hook();
    await before.noAllow();

    const twins = await pane(edit);
    twins.h.now -= 60_000;
    await twins.hook(edit, OTHER);
    twins.h.now += 60_000;
    write(OTHER, says('m1', -100, waiting('b1', edit), waiting('b2', edit)), result('b1', 5_000));
    await twins.hook();
    await twins.noAllow();
  });

  it.each<[string, () => void]>([
    ['its result', () => write(OTHER, says('m1', -100, waiting('b1', edit)), result('b1', 5_000))],
    ['a later message', () => write(OTHER, says('m1', -100, waiting('b1', edit)), result('b1', 5_000), says('m2', 6_000))],
  ])('with %s', async (_what, over) => {
    const t = await pane(edit);
    over();
    await t.hook();
    expect(t.pending().choices).toHaveLength(2);
  });

  it('the lead\'s own the same way', async () => {
    const r = run('lead-bash-show-60x40');
    const call = r.calls[0]!;
    for (const over of [false, true]) {
      const t = await pane(edit);
      write(OTHER, says('m1', 1_000));
      t.h.rows = r.frames[0]!.screen;
      t.h.now = START;
      await t.hook(edit, '');
      await t.registry.expireForSession('pty-a', 'answered-locally', 'terminal_prompt');
      t.h.now += 60_000;
      if (over) lead(says('l1', -100, waiting('l1', edit)), result('l1', 5_000));
      await t.hook(call, '');
      if (over) expect(t.pending().choices).toHaveLength(2);
      else await t.noAllow();
    }
  });

  it('and a question of the lead is none at all', async () => {
    const r = run('lead-bash-show-60x40');
    const t = make({ ...r, agent: r.calls });
    await t.hook({ tool: 'AskUserQuestion', input: { questions: [{ question: 'Which?' }] } } as unknown as Call, '');
    await t.registry.expireForSession('pty-a', 'answered-locally');
    await t.hook(t.call, '');
    expect(t.pending().choices).toHaveLength(2);
  });
});

// A guard that stands for hours is, for the person with the phone, no button at all.
describe('an allow comes back', () => {
  /** OTHER asked, got no card of its own, and nothing tells its end. */
  const blocked = async () => {
    const t = make(WHOLE);
    t.agentCalls(last([waiting('b1', edit)]), OTHER);
    t.h.rows = run('edit-show-60x40').frames[0]!.screen;
    await t.hook(edit, OTHER);
    return t;
  };
  const next = async (t: T) => {
    t.h.now += 60_000;
    t.h.rows = WHOLE.frames[0]!.screen;
    await t.hook();
  };
  const allowed = (t: T) => vi.waitFor(() => { expect(t.pending().choices).toHaveLength(2); }, { timeout: 3_000 });
  const noDialog = ['❯ ', '  ⏸ manual mode on'];

  it('after an agent was stopped while it waited, by the result that leaves', async () => {
    const t = await blocked();
    t.agentCalls({ waiting: [], done: [{ ...waiting('b1', edit), at: START + 2_000 }], since: START - 50 }, OTHER);
    await next(t);
    await allowed(t);
  });

  it('by two looks in a row that show no dialog, whatever its transcript says', async () => {
    for (const looks of [['none', 'none'], ['none'], ['none', 'dialog', 'none'], ['none', 'blank', 'dialog', 'none']]) {
      const t = await blocked();
      t.agentCalls(last([]), OTHER);
      t.h.now += 30_000;
      for (const look of looks) {
        t.h.rows = look === 'none' ? noDialog : look === 'blank' ? [''] : WHOLE.frames[0]!.screen;
        await t.registry.dialogGoneFromScreen('pty-a');
        t.h.now += 3_000;
      }
      await next(t);
      if (looks.length === 2) await allowed(t);
      else await t.noAllow();
    }
  });

  it('but not for a request whose dialog may not be drawn yet', async () => {
    const t = make(WHOLE);
    t.h.rows = noDialog;
    await t.registry.dialogGoneFromScreen('pty-a');
    void t.hook();
    await t.registry.dialogGoneFromScreen('pty-a');
    expect(t.registry.subagentAsks('pty-a')).toBe(true);
    // Its dialog had seconds to be drawn before the first of the last two looks.
    t.h.now += 4_000;
    for (let i = 0; i < 2; i++) await t.registry.dialogGoneFromScreen('pty-a');
    expect(t.registry.subagentAsks('pty-a')).toBe(true);
    t.h.now += 2_000;
    await t.registry.dialogGoneFromScreen('pty-a');
    expect(t.registry.subagentAsks('pty-a')).toBe(true);
    await t.registry.dialogGoneFromScreen('pty-a');
    expect(t.registry.subagentAsks('pty-a')).toBe(false);
  });

  it('however many empty looks there were before the request: the watch ends a few looks later', async () => {
    const t = await blocked();
    t.h.rows = noDialog;
    for (let i = 0; i < 20; i++) { await t.registry.dialogGoneFromScreen('pty-a'); t.h.now += 3_000; }
    expect(t.registry.subagentAsks('pty-a')).toBe(false);
    await t.hook(edit, OTHER);
    let looks = 0;
    for (; t.registry.subagentAsks('pty-a') && looks < 20; looks++) { await t.registry.dialogGoneFromScreen('pty-a'); t.h.now += 3_000; }
    expect(looks).toBe(4);
  });

  it('when the agent that asked ends', async () => {
    const t = await blocked();
    t.agentCalls(last([]), OTHER);
    t.registry.endAgent('pty-a', AGENT);
    expect(t.registry.subagentAsks('pty-a')).toBe(true);
    t.registry.endAgent('pty-a', OTHER);
    await next(t);
    await allowed(t);
  });
});

describe('an allow does not reach another dialog', () => {
  it.each<[string, string, (t: T) => unknown]>([
    ['call', 'a second agent asks before it comes', (t) => t.hook(edit, OTHER)],
    ['call', 'the call has its result by then', (t) => t.agentCalls(last([]))],
    ['call', 'the agent made the same call again', (t) => t.agentCalls(last([waiting('toolu_later', t.call)]))],
    ['call', 'its transcript cannot be read by then', (t) => t.agentCalls('unreadable')],
    ['call', 'another one with its command waits by then', (t) => t.agentCalls(last([waiting('b1', twin)]), OTHER)],
    ['input', 'a key was typed since', (t) => { t.h.mark.keyInputRevision++; }],
    ['input', 'the pane is a new one', (t) => { t.h.mark.incarnation = 'inc-2'; }],
    ['screen', 'the dialog has another command', (t) => { t.h.rows = t.h.rows.map((row) => row.replace('rm -rf "$STAGE"/*', 'rm -rf "$OTHER"/*')); }],
  ])('%s: %s', async (why, _when, change) => {
    const t = make(WHOLE);
    await t.hook();
    const record = t.pending();
    expect(record.choices).toHaveLength(2);
    t.h.now += 3_000;
    await change(t);
    expect(await t.press(record, '1')).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await t.logged(new RegExp(`outcome=prompt-changed:${why}`));
    expect(t.h.writes).toEqual([]);
  });

  it('when a request comes between the proof and the key, also with a second tap behind it', async () => {
    for (const second of [false, true]) {
      const t = make(WHOLE);
      await t.hook();
      const record = t.pending();
      t.h.now += 3_000;
      let asks = 0;
      // Asked once before the proof and once after it.
      const pressed = await t.press(record, '1', async () => {
        if (++asks === 2) {
          await t.hook(edit, OTHER);
          if (second) expect(await t.press(record, '1')).toMatchObject({ ok: false });
        }
        return 'ok';
      });
      expect(asks).toBeGreaterThan(1);
      expect(pressed).toMatchObject({ ok: false });
      expect(t.h.writes).toEqual([]);
    }
  });

  it('nor a later call, from a card that had only the hook to go by', async () => {
    const t = make(WHOLE);
    t.h.agents = new Map();
    await t.hook();
    const record = t.pending();
    expect(record.choices).toHaveLength(2);
    t.h.now += 3_000;
    t.agentCalls(last([]));
    expect(await t.press(record, '1')).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await t.logged(/outcome=prompt-changed:call/);
    expect(t.h.writes).toEqual([]);
  });

  it('nor the lead\'s own dialog with the agent\'s very command', async () => {
    for (const known of [true, false]) {
      const t = make(run('agent-short-down-60x40'));
      t.h.rows = t.h.rows.map((row) => row.replace(' · from the general-purpose agent', ''));
      if (known) t.h.lead = { ...waiting('toolu_lead', { tool: 'Bash', input: { ...t.call.input, description: 'Another one' } }), unanswered: 1 };
      await t.hook();
      await t.noAllow();
    }
  });
});
