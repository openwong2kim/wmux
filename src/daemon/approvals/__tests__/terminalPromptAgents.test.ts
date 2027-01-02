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
import { AgentToolUsesReader, type SessionToolUses, type WaitingCalls } from '../../transcript/agentToolUses';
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
/** One agent's waiting calls, and who else waits (null: not all known). */
interface Transcript { own: WaitingCalls; others: () => readonly PendingToolUse[] | null }
const waiting = (id: string, call: Call): PendingToolUse => ({ id, name: call.tool, input: call.input });

/** A pane whose screen is `r`, drawn for a call of the agent AGENT. */
function make(r: Run) {
  const call = r.agent[0]!;
  const logs: string[] = [];
  const h = {
    rows: r.frames[0]!.screen,
    lead: null as PendingToolUse | null,
    /** The agent's own transcript (null: none), and who else waits. */
    transcript: { own: [waiting('toolu_agent', call)], others: () => [] } as Transcript | null,
    /** The transcript of the other agent, OTHER. */
    other: null as Transcript | null,
    /** The real reader's answer, in place of these. */
    read: null as (() => Promise<SessionToolUses>) | null,
    mark: { bytes: 1, keyInputRevision: 3, incarnation: 'inc-1' } as PromptScreenMark,
    now: 1_800_000_000_000,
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
    sessionToolUses: async () => {
      if (h.read) return h.read();
      const agents = new Map<string, WaitingCalls>([['third', h.transcript?.others() ?? (h.transcript ? 'unreadable' : [])]]);
      if (h.transcript) agents.set(AGENT, h.transcript.own);
      if (h.other) agents.set(OTHER, h.other.own);
      return { lead: h.lead ? [h.lead] : [], agents };
    },
    agentSessionId: () => 'session-1',
    promptReadDelay: async () => undefined,
    schedule: (fn) => { void fn(); return () => undefined; },
    log: (_level, message) => { logs.push(message); },
    now: () => h.now,
    newId: () => `req-${next++}`,
  });
  const hook = (made: Call = call, agentId: string | undefined = AGENT) => registry.noteTerminalPrompt({
    sessionId: 'pty-a', agent: 'claude', source: 'hook', toolName: made.tool, toolInput: made.input, hookSessionId: 'session-1', ...(agentId ? { agentId } : {}),
  });
  const pending = (): ApprovalRequest => registry.list().pending.find((p) => p.kind === 'terminal_prompt')!;
  const press = (record: ApprovalRequest, key: string) => registry.resolve({
    id: record.id, decision: key === '1' ? 'approve' : 'deny', choiceKey: key, promptFingerprint: record.promptFingerprint,
    resolvedBy: 'device Test phone (dev-1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER,
  });
  const logged = (text: RegExp) => vi.waitFor(() => { expect(logs.join('\n')).toMatch(text); }, { timeout: 10_000 });
  return { h, registry, call, hook, pending, press, logged };
}

const TALL = run('agent-tall-show-44x40');
const own = (t: { h: { transcript: Transcript | null } }): PendingToolUse[] => [...t.h.transcript!.own as readonly PendingToolUse[]];
/** Another call whose last rows are those of the tall one. */
const sameTail: Call = { tool: 'Bash', input: { ...TALL.agent[0]!.input, command: `echo "something else first"\n${TALL.agent[0]!.input.command!}` } };

describe('a background agent\'s dialog is answered from the phone', () => {
  it.each([
    ['agent-short-down-44x40', '4'], ['agent-short-down-60x40', '4'], ['agent-short-down-120x40', '4'],
    ['agent-danger-down-44x40', '2'], ['agent-danger-down-60x40', '2'], ['agent-danger-down-120x40', '2'],
    ['agent-tall-show-44x40', '2'], ['agent-tall-show-60x40', '2'], ['agent-tall-show-120x40', '2'],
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

  it('while the lead works on something else', async () => {
    for (const name of ['agent-short-down-60x40', 'agent-tall-show-60x40']) {
      const t = make(run(name));
      const lead: Call = { tool: 'Bash', input: { command: 'npm test', description: 'Run the tests' } };
      t.h.lead = { ...waiting('toolu_lead', lead), unanswered: 1 };
      // Under its title nobody else's tool counts; without it, each but a command does.
      t.h.transcript!.others = () => (name.includes('tall') ? [] : [waiting('toolu_third', { tool: 'Agent', input: { prompt: 'x' } })]);
      await t.hook();
      t.h.now += 3_000;
      expect(await t.press(t.pending(), '1'), name).toMatchObject({ ok: true });
    }
  });

  it('on its first card, though its transcript has the call only a moment after the hook', async () => {
    const t = make(TALL);
    const { own } = t.h.transcript!;
    let looks = 0;
    Object.defineProperty(t.h.transcript, 'own', { get: () => (++looks < 2 ? [] : own) });
    await t.hook();
    expect(t.pending()).toMatchObject({ id: 'req-1', choices: [{ key: '1' }, { key: '2' }] });
  });

  it('by its hook alone when its title is on screen and its transcript is not there', async () => {
    const t = make(run('agent-short-down-44x40'));
    t.h.transcript = null;
    await t.hook();
    t.h.now += 3_000;
    expect(await t.press(t.pending(), '1')).toMatchObject({ ok: true });
  });
});

describe('a background agent\'s dialog when the lead\'s turn ends', () => {
  const press = async (t: ReturnType<typeof make>) => {
    t.h.now += 3_000;
    return t.press(t.pending(), '1');
  };

  it('stays and is answered, also when the turn ends while it is read', async () => {
    const t = make(TALL);
    await t.hook();
    const { id } = t.pending();
    expect(t.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(true);
    expect(t.pending().id).toBe(id);
    expect(await press(t)).toMatchObject({ ok: true });

    const early = make(TALL);
    const reading = early.hook();
    expect(early.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(false);
    await reading;
    expect(await press(early)).toMatchObject({ ok: true });
  });

  // Another agent that ends is told to the lead as a prompt (UserPromptSubmit),
  // and the lead's answer to it ends with a Stop: both with this dialog up.
  it('stays and is answered when another agent ends', async () => {
    for (const early of [false, true]) {
      const t = make(TALL);
      const reading = t.hook();
      if (!early) await reading;
      await t.registry.expireForSession('pty-a', 'prompt-submitted', 'awaiting_input');
      await reading;
      t.registry.endTurnBehindAgents('pty-a', [AGENT]);
      expect(await press(t), String(early)).toMatchObject({ ok: true });
    }
  });

  it('ends with an agent that no longer runs', async () => {
    const t = make(TALL);
    await t.hook();
    t.h.transcript!.own = [];
    t.h.now += 10_000;
    expect(t.registry.endTurnBehindAgents('pty-a', ['ffffffffffffffff0'])).toBe(false);
    await vi.waitFor(() => { expect(t.registry.list().pending).toEqual([]); }, { timeout: 10_000 });
    // Its request went with it: the same screen is nobody's now.
    await t.registry.noteTerminalPrompt({ sessionId: 'pty-a', agent: 'claude', source: 'detector' });
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('ends with an answer on its way', async () => {
    const answered = make(TALL);
    await answered.hook();
    const { id } = answered.pending();
    expect(await press(answered)).toMatchObject({ ok: true });
    expect(answered.registry.endTurnBehindAgents('pty-a', [AGENT])).toBe(false);
    await vi.waitFor(() => { expect(answered.registry.list().recentlyResolved.find((r) => r.id === id)?.state).toBe('resolved'); }, { timeout: 10_000 });
  });

  it('stays as a card that was made again without an answer', async () => {
    const t = make(TALL);
    await t.hook();
    await t.hook(sameTail, OTHER);
    expect(await press(t)).toMatchObject({ ok: false, reason: 'prompt-changed' });
    const again = t.pending();
    expect(again).not.toHaveProperty('choices');
    expect(t.registry.endTurnBehindAgents('pty-a', [AGENT, OTHER])).toBe(true);
    expect(t.pending().id).toBe(again.id);
  });

  it('is not held up for good by a request that never had a card of its own', async () => {
    const t = make(TALL);
    t.h.other = { own: [waiting('toolu_other', sameTail)], others: () => [] };
    await t.hook(sameTail, OTHER);
    // Answered at the desk, or by another hook: its result is in its transcript.
    await t.registry.expireForSession('pty-a', 'answered-locally', 'awaiting_input');
    t.h.other.own = [];
    t.h.now += 10_000;
    await t.registry.expireForSession('pty-a', 'prompt-submitted');
    await t.hook();
    expect(await press(t)).toMatchObject({ ok: true });
  });

  it('gives way to the dialog that took its place', async () => {
    const next = run('agent-short-down-44x40');
    for (const sent of [false, true]) {
      const t = make(TALL);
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
    await vi.waitFor(() => { expect(t.registry.list().pending).toEqual([]); }, { timeout: 10_000 });
  });
});

describe('a background agent\'s dialog whose title is off the screen is not offered', () => {
  type T = ReturnType<typeof make>;
  it.each<[string, (t: T) => void]>([
    ['when the agent has no transcript', (t) => { t.h.transcript = null; }],
    ['when its transcript cannot be read', (t) => { t.h.transcript!.own = 'unreadable'; }],
    ['when the call has its result', (t) => { t.h.transcript!.own = []; }],
    ['when the agent waits for another call', (t) => { t.h.transcript!.own = [waiting('toolu_agent', sameTail)]; }],
    ['when the agent waits for two calls', (t) => { t.h.transcript!.own = own(t).concat(waiting('toolu_more', { tool: 'Read', input: { file_path: '/etc/hostname' } })); }],
    ['when the agent waits for the same call twice', (t) => { t.h.transcript!.own = own(t).concat(waiting('toolu_more', t.call)); }],
    ['when another agent waits with a call that fits the same rows', (t) => { t.h.transcript!.others = () => [waiting('toolu_other', sameTail)]; }],
    ['when the others cannot be read', (t) => { t.h.transcript!.others = () => { throw new Error('gone'); }; }],
    ['when not all of the others can be read', (t) => { t.h.transcript!.others = () => null; }],
    ['when its command is not the one on screen', (t) => { t.h.rows = t.h.rows.map((row) => row.replace('rm -rf "$STAGE"/*', 'rm -rf "$OTHER"/*')); }],
  ])('%s', async (_when, change) => {
    const t = make(TALL);
    change(t);
    await t.hook();
    expect(t.pending()).not.toHaveProperty('choices');
    await t.logged(/screen shape outcome=not-bound .* cut=false/);
  });

  // The title gives the agent's name or type, which two may share.
  it.each<[string, (t: T) => void]>([
    ['when the call has its result', (t) => { t.h.transcript!.own = []; }],
    ['when another agent waits with the same command', (t) => { t.h.transcript!.others = () => [waiting('toolu_other', { ...t.call, input: { ...t.call.input, timeout: '9000' } })]; }],
    ['when not all of the others can be read', (t) => { t.h.transcript!.others = () => null; }],
    ['when its transcript cannot be read', (t) => { t.h.transcript!.own = 'unreadable'; }],
  ])('nor one with its title, %s', async (_when, change) => {
    const t = make(run('agent-short-down-60x40'));
    change(t);
    await t.hook();
    expect(t.pending()).not.toHaveProperty('choices');
    await t.logged(/screen shape outcome=not-bound .* cut=false/);
  });

  it('when the hook names no agent, or another one', async () => {
    for (const agentId of ['', 'ffffffffffffffff0']) {
      const t = make(TALL);
      await t.hook(t.call, agentId);
      expect(t.pending()).not.toHaveProperty('choices');
      await t.logged(/screen shape outcome=not-bound/);
    }
  });

  it('when two agents ask at once', async () => {
    for (const second of [sameTail, TALL.agent[0]!]) {
      const t = make(TALL);
      await Promise.all([t.hook(), t.hook(second, 'ffffffffffffffff0')]);
      expect(t.pending()).not.toHaveProperty('choices');
      await t.logged(/screen shape outcome=not-bound/);
    }
  });
});

describe('a request goes only when it is over', () => {
  const settle = async (t: ReturnType<typeof make>) => {
    await t.registry.expireForSession('pty-a', 'screen-cleared', 'terminal_prompt');
    t.h.now += 60_000;
  };

  it('not because its call waits twice', async () => {
    const t = make(TALL);
    t.h.other = { own: [waiting('b1', sameTail), waiting('b2', sameTail)], others: () => [] };
    await t.hook(sameTail, OTHER);
    t.h.now += 60_000;
    await t.hook();
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('not because its transcript cannot be read', async () => {
    const t = make(TALL);
    t.h.other = { own: 'unreadable', others: () => [] };
    await t.hook(sameTail, OTHER);
    t.h.now += 60_000;
    t.h.other = { own: [], others: () => [] };
    const read = t.h.read;
    t.h.read = async () => ({ lead: [], agents: 'unreadable' });
    await t.hook();
    t.h.read = read;
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('not when another one\'s card settles while its dialog is up', async () => {
    const t = make(run('agent-short-down-44x40'));
    await t.hook();
    expect(t.pending().choices).toHaveLength(2);
    // Another agent asks behind it; the first is answered at the desk.
    t.h.other = { own: [waiting('b1', sameTail)], others: () => [] };
    await t.hook(sameTail, OTHER);
    t.h.transcript!.own = [];
    t.h.rows = TALL.frames[0]!.screen;
    await settle(t);
    // Its dialog is up now, and a third one asks for a call with those last rows.
    t.h.transcript!.own = [waiting('toolu_a', TALL.agent[0]!)];
    await t.hook(TALL.agent[0]!);
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('with its card, so that the next one is answered', async () => {
    const t = make(run('agent-short-down-44x40'));
    await t.hook();
    t.h.transcript!.own = [];
    await settle(t);
    t.h.rows = TALL.frames[0]!.screen;
    t.h.other = { own: [waiting('b1', TALL.agent[0]!)], others: () => [] };
    await t.hook(TALL.agent[0]!, OTHER);
    expect(t.pending().choices).toHaveLength(2);
  });
});

describe('a dialog without its title, by the transcripts themselves', () => {
  const entry = (calls: PendingToolUse[]) => `${JSON.stringify({ type: 'assistant', isSidechain: true, message: { id: 'm1', content: calls.map((c) => ({ type: 'tool_use', ...c })) } })}\n`;
  const session = (agents: Record<string, PendingToolUse[]>) => {
    fs.writeFileSync(path.join(tmpDir, 'session-1.jsonl'), '');
    fs.mkdirSync(path.join(tmpDir, 'session-1', 'subagents'), { recursive: true });
    for (const [id, calls] of Object.entries(agents)) fs.writeFileSync(path.join(tmpDir, 'session-1', 'subagents', `agent-${id}.jsonl`), entry(calls));
    const reader = new AgentToolUsesReader();
    return () => reader.read(path.join(tmpDir, 'session-1.jsonl'));
  };

  it('is allowed when its agent alone waits', async () => {
    const t = make(TALL);
    t.h.read = session({ [AGENT]: [waiting('toolu_agent', t.call)], [OTHER]: [] });
    await t.hook();
    t.h.now += 3_000;
    expect(await t.press(t.pending(), '1')).toMatchObject({ ok: true });
  });

  // One message with the same Write twice, of a file taller than the pane: its
  // dialog has no title and gets no Allow. Later another agent asks for a command
  // that ends with the rows of that file.
  it('is not the one of a command that ends like a file another agent writes', async () => {
    const t = make(TALL);
    const command = TALL.agent[0]!.input.command!;
    const write: Call = { tool: 'Write', input: { file_path: '/work/notes.txt', content: command } };
    t.h.read = session({ [AGENT]: [waiting('toolu_agent', t.call)], [OTHER]: [waiting('w1', write), waiting('w2', write)] });
    await t.hook(write, OTHER);
    await t.hook(write, OTHER);
    expect(t.pending()).not.toHaveProperty('choices');
    t.h.now += 6_000;
    await t.hook();
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
    // And with the hooks of the other agent lost.
    await t.registry.expireForSession('pty-a', 'session-start');
    await t.hook();
    await t.logged(/screen shape outcome=not-bound[\s\S]*screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it.each<[string, Call]>([
    ['a file it writes', { tool: 'Write', input: { file_path: '/a', content: 'x' } }],
    ['a file it edits', { tool: 'Edit', input: { file_path: '/a', old_string: 'x', new_string: 'y' } }],
    ['a page', { tool: 'WebFetch', input: { url: 'https://example.com/', prompt: 'x' } }],
    ['a search', { tool: 'WebSearch', input: { query: 'x' } }],
    ['a file it reads', { tool: 'Read', input: { file_path: '/a' } }],
    ['a tool of a server', { tool: 'mcp__made__up', input: { x: 'y' } }],
    ['a command with a character that is not drawn', { tool: 'Bash', input: { command: 'echo a\u200bb' } }],
    ['a command with a control character', { tool: 'Bash', input: { command: 'echo a\u0007b' } }],
    ['a command whose description has one', { tool: 'Bash', input: { command: 'echo a', description: 'a\u202eb' } }],
  ])('is not allowed while another agent waits with %s', async (_what, rival) => {
    const t = make(TALL);
    t.h.read = session({ [AGENT]: [waiting('toolu_agent', t.call)], [OTHER]: [waiting('b1', rival)] });
    await t.hook();
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('is not allowed when its question has other words', async () => {
    const t = make(TALL);
    t.h.read = session({ [AGENT]: [waiting('toolu_agent', t.call)] });
    t.h.rows = t.h.rows.map((row) => row.replace('Do you want to proceed?', 'Do you want to create notes.txt?'));
    await t.hook();
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
  });

  it('is not the lead\'s either while an agent waits for what nobody can rule out', async () => {
    const t = make(TALL);
    t.h.lead = { ...waiting('toolu_lead', t.call), unanswered: 1 };
    const write = waiting('b1', { tool: 'Write', input: { file_path: '/a', content: 'x' } });
    t.h.read = async () => ({ lead: [waiting('toolu_lead', t.call)], agents: new Map([[OTHER, [write]]]) });
    await t.hook(t.call, '');
    await t.logged(/screen shape outcome=not-bound/);
    expect(t.pending()).not.toHaveProperty('choices');
    t.h.read = async () => ({ lead: [waiting('toolu_lead', t.call)], agents: new Map([[OTHER, []]]) });
    await t.registry.expireForSession('pty-a', 'session-start');
    await t.hook(t.call, '');
    expect(t.pending().choices).toHaveLength(2);
  });
});

it('a dialog that is the first of two in its title is not offered', async () => {
  const t = make(run('agent-short-down-120x40'));
  t.h.rows = t.h.rows.map((row) => (/^ Bash command · from the/.test(row) ? `${row.trimEnd()}      1 of 2` : row));
  expect(t.h.rows.join('\n')).toContain('1 of 2');
  await t.hook();
  await t.logged(/screen shape outcome=/);
  expect(t.pending()).not.toHaveProperty('choices');
});

describe('an allow does not reach another dialog', () => {
  type T = ReturnType<typeof make>;
  it.each<[string, string, (t: T) => unknown]>([
    ['call', 'a second agent asks before it comes', (t) => t.hook(sameTail, 'ffffffffffffffff0')],
    ['call', 'the call has its result by then', (t) => { t.h.transcript!.own = []; }],
    ['call', 'the agent made the same call again', (t) => { t.h.transcript!.own = [waiting('toolu_later', t.call)]; }],
    ['call', 'its transcript cannot be read by then', (t) => { t.h.transcript!.own = 'unreadable'; }],
    ['call', 'another call that fits waits by then', (t) => { t.h.transcript!.others = () => [waiting('toolu_other', sameTail)]; }],
    ['input', 'a key was typed since', (t) => { t.h.mark.keyInputRevision++; }],
    ['input', 'the pane is a new one', (t) => { t.h.mark.incarnation = 'inc-2'; }],
    ['screen', 'the dialog has another command', (t) => { t.h.rows = t.h.rows.map((row) => row.replace('rm -rf "$STAGE"/*', 'rm -rf "$OTHER"/*')); }],
  ])('%s: %s', async (why, _when, change) => {
    const t = make(TALL);
    await t.hook();
    const record = t.pending();
    expect(record.choices).toHaveLength(2);
    t.h.now += 3_000;
    await change(t);
    expect(await t.press(record, '1')).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await t.logged(new RegExp(`outcome=prompt-changed:${why}`));
    expect(t.h.writes).toEqual([]);
  });

  it('nor a later call, from a card that had only the hook to go by', async () => {
    const t = make(run('agent-short-down-60x40'));
    const { transcript } = t.h;
    t.h.transcript = null;
    await t.hook();
    const record = t.pending();
    expect(record.choices).toHaveLength(2);
    t.h.now += 3_000;
    t.h.transcript = { ...transcript!, own: [] };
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
      expect(t.pending()).not.toHaveProperty('choices');
      await t.logged(/screen shape outcome=not-bound/);
    }
  });
});
