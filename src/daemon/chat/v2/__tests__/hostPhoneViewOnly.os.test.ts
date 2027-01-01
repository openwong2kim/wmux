// What a phone is shown of a chat's permission requests, and which of them it
// may allow. The rest it can deny, and they are allowed at the computer.
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalRegistry } from '../../../approvals/ApprovalRegistry';
import { coerceApprovalState, getApprovalStatePath } from '../../../approvals/approvalStore';
import { NATIVE_TEXT_MAX, NATIVE_TEXT_MAX_LINES, nativeText } from '../../../approvals/terminalPrompt';
import { DECISION_V2_WEB_ANSWER, TERMINAL_PROMPT_WEB_ANSWER, TERMINAL_PROMPT_WEB_DECLINE, type ApprovalEvent, type ApprovalRequest } from '../../../approvals/types';
import type { NativeDecisionOutcome, NativeDecisionReply } from '../../../approvals/types';
import { buildApprovalPushPayload } from '../../../push/approvalPushPayload';
import { approvalRequest } from '../approvalRequest';
import { ClaudeDriver } from '../claude/claudeDriver';
import { CodexDriver } from '../codex/codexDriver';
import { createChatV2Host } from '../host';
import { phoneRequest } from '../phoneRequest';
import type { ChatV2Driver, ChatV2DriverSink, ChatV2Host, ChatV2HostDeps } from '../types';
import { FakeClaude, until } from './fakeClaude';
import { FakeCodex, THREAD_ID } from './fakeCodex';

vi.mock('../../../../shared/execEnv', () => ({ agentExecEnv: async (env: NodeJS.ProcessEnv) => ({ ...env }) }));

const PANE = 'pty-phone-1';
let dir: string;
let host: ChatV2Host | undefined;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-phone-')); });
afterEach(async () => {
  await host?.dispose();
  host = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A driver whose requests the test raises itself. */
class RaisingDriver implements ChatV2Driver {
  readonly agent = 'codex' as const;
  readonly pid = undefined;
  readonly answers: NativeDecisionReply[] = [];
  private sink: ChatV2DriverSink | undefined;
  private revision = 0;
  async start(_spec: unknown, sink: ChatV2DriverSink): Promise<void> { this.sink = sink; sink.event({ type: 'session.started' }); }
  async send(): Promise<void> { /* The turn stays open. */ }
  async interrupt(): Promise<boolean> { return false; }
  async stop(): Promise<void> { /* No process. */ }
  async answer(_id: string, reply: NativeDecisionReply): Promise<NativeDecisionOutcome> {
    if (reply.decision === 'approve' && reply.revision !== String(this.revision)) return 'changed';
    this.answers.push(reply);
    return 'ok';
  }
  raise(summary: string): void {
    const revision = String(++this.revision);
    const request = approvalRequest({ tool: 'Shell', text: summary, incomplete: [] }, { requestId: 'r1', revision });
    this.sink?.decision({ kind: 'permission', requestId: 'r1', revision, question: 'Run this command?', toolName: 'Shell', summary, request, critical: false });
    this.sink?.event({ type: 'approval.requested', requestId: 'r1', title: 'Shell', kind: 'execute', callId: 'c1', request });
  }
}

/** `pathCheckMs`: long enough for any machine, unless the test is about a disk that does not answer. */
async function chat(driver: ChatV2Driver, pathCheckMs = 120_000) {
  const clock = { now: 100_000 };
  const ref: { host?: ChatV2Host } = {};
  const events: ApprovalEvent[] = [];
  const registry = new ApprovalRegistry({
    wmuxDir: dir,
    now: () => clock.now,
    readScreenTail: async () => null,
    writeToSession: () => { throw new Error('typed into the pane'); },
    answerNative: async (native, reply, sessionId) => ref.host?.answerNative(native, reply, sessionId) ?? 'unavailable',
    phoneDecisions: () => ({ native: true, stepwise: true }),
  });
  registry.onEvent((event) => events.push(event));
  const pane = { meta: { spawnCwd: dir, incarnationId: 'inc-1', env: { PATH: '/usr/bin' }, cmd: '/bin/zsh' } };
  const made = createChatV2Host({
    wmuxDir: dir,
    log: () => undefined,
    now: () => clock.now,
    pathCheckMs,
    sessionManager: { getSession: ((id: string) => (id === PANE ? pane : undefined)) as unknown as ChatV2HostDeps['sessionManager']['getSession'] },
    approvals: () => registry,
    paneFree: async () => true,
    writeToPane: () => true,
    sendTo: () => true,
    processIdentity: async () => null,
    killTree: async () => undefined,
    drivers: () => driver,
  });
  host = made;
  ref.host = made;
  const res = await made.call('create', { paneId: PANE, agent: driver.agent === 'claude' ? 'claude' : 'codex', mode: 'default' }, 'main');
  if (!res.ok) throw new Error(res.error.code);
  const { chatSessionId, epoch } = res.binding;
  await made.call('send', { paneId: PANE, chatSessionId, epoch, clientMessageId: 'msg-00001', text: 'go' }, 'main');
  const record = () => registry.list().pending.find((r) => r.sessionId === PANE);
  const card = () => made.sessionForPane(PANE)?.blocks.find((b) => b.approval)?.approval;
  const sessionCards = () => (made.sessionForPane(PANE)?.blocks ?? []).flatMap((b) => (b.approval ? [b.approval] : []));
  const desktop = (requestId: string, decision: 'allow' | 'deny', digest = card()?.request?.digest) =>
    made.call('answer', { paneId: PANE, chatSessionId, requestId, decision, digest }, 'main');
  const shown = () => registry.nativeRequestText(record()?.id ?? '');
  const decline = () => registry.resolve({ id: record()?.id ?? '', resolvedBy: 'device Phone (d1)', decision: 'deny', terminalPromptDecline: TERMINAL_PROMPT_WEB_DECLINE });
  /** The two ways a phone allows: its Yes and its form. */
  const phone = async () => {
    const r = record();
    if (!r) throw new Error('no card');
    const by = { id: r.id, resolvedBy: 'device Phone (d1)' };
    return [
      await registry.resolve({ ...by, decision: 'approve', choiceKey: '1', promptFingerprint: r.formFingerprint, terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER }),
      await registry.resolve({ ...by, decision: 'approve', decisionV2Answer: DECISION_V2_WEB_ANSWER, decisionAnswer: { formFingerprint: r.formFingerprint ?? '', clientAnswerId: 'phone-1', action: 'approve' } }),
    ];
  };
  return { registry, clock, events, record, card, sessionCards, shown, decline, desktop, phone };
}

describe('a chat permission on the phone', () => {
  const cases: Array<{ name: string; input: Record<string, unknown>; viewOnly: boolean; text?: string }> = [
    { name: '4,000 characters', input: { command: 'a'.repeat(NATIVE_TEXT_MAX) }, viewOnly: false },
    { name: '4,001 characters', input: { command: 'a'.repeat(NATIVE_TEXT_MAX + 1) }, viewOnly: true, text: `${'a'.repeat(NATIVE_TEXT_MAX)}…` },
    { name: 'a line break', input: { command: 'make build\nmake test' }, viewOnly: false },
    { name: 'a tab', input: { command: 'printf\tx' }, viewOnly: false },
    { name: 'more lines than are shown', input: { command: `ls${'\n'.repeat(NATIVE_TEXT_MAX_LINES)}ls` }, viewOnly: true, text: `ls${'\n'.repeat(NATIVE_TEXT_MAX_LINES - 1)}…` },
    { name: 'outside the sandbox', input: { command: 'ls', dangerouslyDisableSandbox: true }, viewOnly: true, text: 'ls\ndangerouslyDisableSandbox: true' },
    { name: 'a Unicode line separator', input: { command: 'make\u2028build' }, viewOnly: true, text: 'make[U+2028]build' },
    { name: 'a short command', input: { command: 'ls' }, viewOnly: false },
    { name: 'a field the daemon does not know', input: { command: 'ls', mood: 'calm' }, viewOnly: false, text: 'ls\nmood: "calm"' },
  ];
  it.each(cases)('$name: view-only is $viewOnly', async ({ input, viewOnly, text }) => {
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    fake.canUseTool('req-1', 'Bash', input, 'toolu_1');
    await until(() => !!t.card());
    t.clock.now += 2_000;
    expect(t.shown()).toBe(text ?? input.command);
    // Everywhere but on the card: one short line.
    expect(buildApprovalPushPayload(t.record() as ApprovalRequest).body.length).toBeLessThan(260);
    expect(t.record()?.summary?.length).toBeLessThanOrEqual(201);
    expect(t.record()?.summary).not.toMatch(/[\n\t]/);
    expect(JSON.stringify(t.events)).not.toContain('a'.repeat(202));
    if (!viewOnly) {
      expect(t.record()).toMatchObject({ channel: 'native-rpc', choices: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] });
      expect((await t.phone())[0]).toMatchObject({ ok: true });
    } else {
      const record = t.record();
      expect(record).toMatchObject({ channel: 'none', kind: 'terminal_prompt', toolName: 'Bash', summary: expect.any(String) });
      for (const field of ['choices', 'promptFingerprint', 'question', 'form']) expect(record).not.toHaveProperty(field);
      for (const refused of await t.phone()) expect(refused).toMatchObject({ ok: false, reason: 'answer-in-terminal', answerRefusal: 'unsupported-shape' });
      expect(fake.responses('req-1')).toEqual([]);
      // The computer answers it, and the phone's card goes.
      expect(await t.desktop('req-1', 'allow')).toEqual({ ok: true });
      await until(() => t.events.some((event) => event.type === 'resolve'));
      expect(t.events.at(-1)).toMatchObject({ type: 'resolve', request: { id: record?.id, state: 'resolved', decision: 'approve', resolvedBy: 'desktop' } });
      expect(t.record()).toBeUndefined();
    }
    await until(() => fake.responses('req-1').length === 1);
    expect(fake.responses('req-1')[0]).toEqual({ behavior: 'allow', updatedInput: input });
    const saved = fs.readFileSync(getApprovalStatePath(dir), 'utf8');
    expect(saved).not.toContain('a'.repeat(202));
    // A restart keeps it in the phone's history.
    expect(coerceApprovalState(JSON.parse(saved)).requests.at(-1)?.viewOnly).toBe(viewOnly ? true : undefined);
  });

  it('takes a deny from the phone for a view-only request, once, and not while the computer answers', async () => {
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    fake.canUseTool('req-1', 'Bash', { command: 'ls', dangerouslyDisableSandbox: true }, 'toolu_1');
    await until(() => !!t.card());
    expect(await t.decline()).toMatchObject({ ok: false, reason: 'answer-too-soon' });
    t.clock.now += 2_000;
    const id = t.record()?.id ?? '';
    expect(await t.decline()).toMatchObject({ ok: true, request: { id, state: 'resolved', decision: 'deny', resolvedBy: 'device Phone (d1)' } });
    await until(() => fake.responses('req-1').length === 1);
    expect(fake.responses('req-1')[0]).toMatchObject({ behavior: 'deny' });
    await until(() => t.card()?.decided === 'deny');
    expect(await t.desktop('req-1', 'allow')).toMatchObject({ ok: false });
    expect(t.registry.nativeRequestText(id)).toBeUndefined();

    fake.canUseTool('req-2', 'Bash', { command: 'ls -a', dangerouslyDisableSandbox: true }, 'toolu_2');
    await until(() => !!t.record());
    t.clock.now += 2_000;
    const [desk, phone] = await Promise.all([t.desktop('req-2', 'allow'), t.decline()]);
    expect([desk.ok, phone.ok].filter(Boolean)).toHaveLength(1);
    await until(() => fake.responses('req-2').length === 1);
    expect(fake.responses('req-2')).toHaveLength(1);
  });

  const lines = (count: number) => 'x\n'.repeat(count);
  it.each<[string, string, Record<string, unknown>, string, boolean]>([
    ['an edit', 'Edit', { file_path: '<dir>/src/a.ts', old_string: 'a\nb', new_string: 'a\nc\nd\ne' }, 'Edit {src/a.ts}, +3 −1', false],
    ['an edit in every place', 'Edit', { file_path: '<dir>/src/a.ts', old_string: 'a', new_string: 'b', replace_all: true }, 'Edit {src/a.ts}, +1 −1, in every place', false],
    ['several edits', 'MultiEdit', { file_path: '<dir>/src/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: '' }] }, 'Edit {src/a.ts}, +1 −2', false],
    ['a write over a file', 'Write', { file_path: '<dir>/src/a.ts', content: lines(40) }, 'Write {src/a.ts}, 40 lines, replaces the file', false],
    ['a new file', 'Write', { file_path: '<dir>/new/b.ts', content: 'x' }, 'Write {new/b.ts}, 1 line, new file', false],
    ['a field the line does not tell', 'Write', { file_path: '<dir>/b.ts', content: 'x', mode: '755' }, 'Write b.ts, 1 line, new file\nmode: "755"', false],
    ['a notebook cell', 'NotebookEdit', { notebook_path: '<dir>/n.ipynb', cell_id: 'c1', new_source: 'x\ny' }, 'Edit n.ipynb, replaces cell "c1", 2 lines', false],
    ['a change of line ends', 'Edit', { file_path: '<dir>/src/a.ts', old_string: 'a\r\nb', new_string: 'a\nb' }, 'Edit {src/a.ts}, line breaks only', false],
    ['a change of the last line break', 'Edit', { file_path: '<dir>/src/a.ts', old_string: 'a\n', new_string: 'a' }, 'Edit {src/a.ts}, line breaks only', false],
    ['an edit that makes the file', 'Edit', { file_path: '<dir>/b.ts', old_string: '', new_string: 'x\ny' }, 'Edit b.ts, +2 −0, new file', false],
    ['an edit too large to count', 'Edit', { file_path: '<dir>/src/a.ts', old_string: 'a\n'.repeat(2_000), new_string: 'b\n'.repeat(2_000) }, 'Edit {src/a.ts}, up to +2000 −2000', false],
    ['a path from the home folder', 'Write', { file_path: '~/.zshrc', content: 'x' }, 'Write ~/.zshrc, 1 line, may replace a file', true],
    ['a path with a space in front', 'Write', { file_path: ' /etc/hosts', content: 'x' }, 'Write " /etc/hosts", 1 line, may replace a file', true],
    ['a path with a space at the end', 'Write', { file_path: '<dir>/b.ts ', content: 'x' }, 'Write "<dir>/b.ts ", 1 line, may replace a file', true],
    ['a path that is not absolute', 'Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }, 'Edit src/a.ts, +1 −1', true],
    ['a link to another file of the folder', 'Write', { file_path: '<dir>/notes.md', content: 'x' }, 'Write notes.md → {src/a.ts}, 1 line, replaces the file', false],
    ['a file in another folder', 'Write', { file_path: '<root>srv/other/a.ts', content: 'x' }, 'Write <root>srv/other/a.ts, 1 line, new file', true],
    ['a way out of the folder', 'Edit', { file_path: '<dir>/../a.ts', old_string: 'a', new_string: 'b' }, 'Edit <dir>/../a.ts, +1 −1', true],
    ['a link out of the folder', 'Write', { file_path: '<dir>/out/a.ts', content: 'x' }, 'Write <dir>/out/a.ts → {<tmp>/a.ts}, 1 line, new file', true],
    ['a link to a file that is not there', 'Write', { file_path: '<dir>/gone', content: 'x' }, 'Write gone → nowhere, 1 line, new file', false],
    ['such a link out of the folder', 'Write', { file_path: '<dir>/away', content: 'x' }, 'Write <dir>/away → {<root>nowhere/a}, 1 line, new file', true],
    ['a link to itself', 'Write', { file_path: '<dir>/loop', content: 'x' }, 'Write <dir>/loop, 1 line, may replace a file', true],
  ])('tells %s by file and size', async (_name, tool, input, text, viewOnly) => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'a\n');
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'out'));
    fs.symlinkSync(path.join(dir, 'src/a.ts'), path.join(dir, 'notes.md'));
    fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'gone'));
    fs.symlinkSync(path.join(path.parse(dir).root, 'nowhere/a'), path.join(dir, 'away'));
    fs.symlinkSync('loop', path.join(dir, 'loop'));
    const placed = (text: string) => text.replaceAll('<dir>', dir).replaceAll('<root>', path.parse(dir).root).replace('<tmp>', fs.realpathSync.native(os.tmpdir()));
    const real = Object.fromEntries(Object.entries(input).map(([name, value]) => [name, name.endsWith('_path') ? placed(value as string) : value]));
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    fake.canUseTool('req-1', tool, real, 'toolu_1');
    await until(() => !!t.card());
    // In braces: a path the daemon worked out, with the separators of this system. Any other is as the agent wrote it.
    expect(t.shown()).toBe(text.replace(/\{(.*?)\}/g, (_all, file: string) => path.normalize(placed(file))).replace(/<(?:dir|root)>/g, placed));
    expect(t.record()?.channel).toBe(viewOnly ? 'none' : 'native-rpc');
  });

  it('takes the card away when the computer answers a request the agent dropped', async () => {
    const driver = new RaisingDriver();
    const t = await chat(driver);
    driver.raise('b'.repeat(NATIVE_TEXT_MAX + 1));
    await until(() => !!t.card());
    t.clock.now += 2_000;
    driver.answer = async () => 'not-found';
    expect(await t.desktop('r1', 'allow')).toMatchObject({ ok: false, error: { code: 'approval-not-found' } });
    await until(() => !t.record());
  });

  it('asks again when a file edit no longer leads where the card said', async () => {
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    fake.canUseTool('req-1', 'Write', { file_path: `${dir}/a.ts`, content: 'x' }, 'toolu_1');
    await until(() => !!t.card());
    const first = t.record()?.id;
    const allow = () => t.registry.resolve({ id: t.record()?.id ?? '', resolvedBy: 'device Phone (d1)', decision: 'approve', choiceKey: '1', promptFingerprint: t.record()?.promptFingerprint, terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER });
    expect(t.shown()).toBe('Write a.ts, 1 line, new file');
    fs.writeFileSync(path.join(dir, 'a.ts'), 'mine\n');
    t.clock.now += 2_000;
    expect(await allow()).toMatchObject({ ok: false, reason: 'prompt-changed' });
    expect(fake.responses('req-1')).toEqual([]);
    await until(() => t.record()?.id !== first && !!t.record());
    expect(t.shown()).toBe('Write a.ts, 1 line, replaces the file');
    expect(t.registry.list().pending).toHaveLength(1);
    t.clock.now += 2_000;
    expect(await allow()).toMatchObject({ ok: true });
    await until(() => fake.responses('req-1').length === 1);

    fake.canUseTool('req-2', 'Write', { file_path: `${dir}/sub/b.ts`, content: 'x' }, 'toolu_2');
    await until(() => !!t.record());
    const second = t.record()?.id;
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'sub'));
    t.clock.now += 2_000;
    expect(await allow()).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await until(() => t.record()?.id !== second && !!t.record());
    expect(t.record()?.channel).toBe('none');
    t.clock.now += 2_000;
    expect(await t.desktop('req-2', 'allow')).toEqual({ ok: true });
  });

  it('gives the desktop\'s card the file a link leads to, and the card again when it leads elsewhere', async () => {
    const at = (name: string) => path.join(dir, name);
    for (const name of ['a.md', 'b.md', 'plain.md']) fs.writeFileSync(at(name), 'x');
    fs.symlinkSync(at('a.md'), at('notes.md'));
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    const asked = (index: number) => t.sessionCards()[index]?.request;
    fake.canUseTool('req-1', 'Write', { file_path: at('notes.md'), content: 'x' }, 'toolu_1');
    await until(() => !!asked(0));
    expect(asked(0)?.links).toEqual([{ path: at('notes.md'), leadsTo: fs.realpathSync.native(at('a.md')) }]);
    const first = asked(0)?.digest;
    fs.unlinkSync(at('notes.md'));
    fs.symlinkSync(at('b.md'), at('notes.md'));
    t.clock.now += 2_000;
    expect((await t.phone())[0]).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await until(() => asked(0)?.digest !== first);
    expect(t.sessionCards()).toHaveLength(1);
    expect(asked(0)?.links).toEqual([{ path: at('notes.md'), leadsTo: fs.realpathSync.native(at('b.md')) }]);
    t.clock.now += 2_000;
    expect(await t.desktop('req-1', 'allow')).toEqual({ ok: true });
    await until(() => fake.responses('req-1').length === 1);

    // No link, and a path that is not absolute: where that leads is not known.
    fake.canUseTool('req-2', 'Write', { file_path: at('plain.md'), content: 'x' }, 'toolu_2');
    fake.canUseTool('req-3', 'Write', { file_path: 'notes.md', content: 'x' }, 'toolu_3');
    await until(() => !!asked(2));
    for (const index of [1, 2]) expect(asked(index)).not.toHaveProperty('links');
  });

  it('shows a path in quotes as people write it, and leaves one that breaks the line to the desktop', async () => {
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: 'ls', cwd: 'C:\\w\\new folder' });
    await until(() => !!t.card());
    expect(t.card()?.request?.text).toBe('ls\ncwd: "C:\\w\\new folder"');
    t.clock.now += 2_000;
    expect(await t.desktop('1', 'deny')).toEqual({ ok: true });
    await until(() => !t.record());
    fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: path.join(dir, 'a\nb.txt'), kind: { type: 'delete' }, diff: 'x\n' }] } });
    fake.request(2, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => !!t.record());
    expect(t.shown()).toBe('Delete "a[U+000A]b.txt", 1 line');
    expect(t.record()?.channel).toBe('none');
  });

  it('takes a folder that is a junction for a link', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-other-'));
    try {
      fs.mkdirSync(path.join(dir, 'real'));
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'in'), 'junction');
      fs.symlinkSync(other, path.join(dir, 'out'), 'junction');
      fs.symlinkSync(path.join(dir, 'later'), path.join(dir, 'soon'), 'junction');
      const fake = new FakeClaude();
      const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
      const ask = async (id: string, file: string) => {
        fake.canUseTool(id, 'Write', { file_path: file, content: 'x' }, `toolu_${id}`);
        await until(() => !!t.record());
        t.clock.now += 2_000;
        const seen = { shown: t.shown(), channel: t.record()?.channel, links: t.sessionCards().at(-1)?.request?.links };
        await until(() => t.sessionCards().at(-1)?.requestId === id);
        seen.links = t.sessionCards().at(-1)?.request?.links;
        expect(await t.desktop(id, 'deny', t.sessionCards().at(-1)?.request?.digest)).toEqual({ ok: true });
        await until(() => !t.record());
        return seen;
      };
      const at = (...names: string[]) => path.join(dir, ...names);
      const real = (...names: string[]) => path.join(fs.realpathSync.native(dir), ...names);
      expect(await ask('1', at('in', 'a.ts'))).toEqual({ shown: `Write ${path.normalize('in/a.ts')} → ${path.normalize('real/a.ts')}, 1 line, new file`, channel: 'native-rpc', links: [{ path: at('in', 'a.ts'), leadsTo: real('real', 'a.ts') }] });
      expect(await ask('2', at('out', 'a.ts'))).toMatchObject({ channel: 'none', links: [{ path: at('out', 'a.ts'), leadsTo: path.join(fs.realpathSync.native(other), 'a.ts') }] });
      expect(await ask('3', at('soon', 'a.ts'))).toMatchObject({ channel: 'native-rpc', links: [{ path: at('soon', 'a.ts'), leadsTo: real('later', 'a.ts') }] });
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  // What only Windows does with a path: drives, shares, names it reads in two ways, and no telling by case.
  describe.runIf(process.platform === 'win32')('with the paths of win32', () => {
    const ask = async (file: string) => {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{}');
      const fake = new FakeClaude();
      const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
      fake.canUseTool('req-1', 'Write', { file_path: file, content: 'x' }, 'toolu_1');
      await until(() => !!t.card());
      return { shown: t.shown(), channel: t.record()?.channel, risk: t.record()?.risk, links: t.card()?.request?.links };
    };
    const slashes = (file: string) => file.replaceAll('\\', '/');
    const settings = (file: string) => ({ shown: `Write ${file}, 1 line, replaces the file`, channel: 'native-rpc', risk: 'critical', links: undefined });

    it('finds a file of the folder by either separator and in any case', async () => {
      expect(await ask(path.join(dir, '.claude', 'settings.json'))).toEqual(settings('.claude\\settings.json'));
    });
    it('finds it written with slashes', async () => { expect(await ask(slashes(path.join(dir, '.claude', 'settings.json')))).toEqual(settings('.claude\\settings.json')); });
    it('finds it in another case, which is no link', async () => { expect(await ask(path.join(dir.toUpperCase(), '.CLAUDE', 'Settings.JSON'))).toEqual(settings('.CLAUDE\\Settings.JSON')); });
    it('finds it with the drive in the other case', async () => { expect(await ask(dir[0].toLowerCase() + path.join(dir, '.claude', 'settings.json').slice(1))).toEqual(settings('.claude\\settings.json')); });
    it.each([
      ['another drive', () => 'Q:\\w\\a.ts'],
      ['a folder that only starts like it', () => `${dir}-other\\a.ts`],
      ['a path with no drive', () => '/c/w/a.ts'],
      ['a name that ends in a dot', () => path.join(dir, '.claude', 'settings.json.')],
      ['a stream of a file', () => `${path.join(dir, 'a.ts')}:hidden`],
    ])('leaves %s to the desktop, as it is written', async (_name, file) => {
      const { shown, channel } = await ask(file());
      expect([shown?.startsWith(`Write ${file()}, 1 line`), channel]).toEqual([true, 'none']);
    });
    it('marks a name that Windows reads as the settings', async () => { expect((await ask(path.join(dir, '.claude', 'settings.json.'))).risk).toBe('critical'); });
    it('does not look at a share before the request is answered', async () => {
      const looked = ['realpath', 'lstat', 'readlink'].map((name) => vi.spyOn(fsPromises, name as 'lstat'));
      try {
        expect(await ask('\\\\srv.invalid\\share\\a.ts')).toMatchObject({ shown: 'Write \\\\srv.invalid\\share\\a.ts, 1 line, may replace a file', channel: 'none' });
        expect(looked.flatMap((spy) => spy.mock.calls.map(([file]) => String(file))).filter((file) => file.includes('srv.invalid'))).toEqual([]);
      } finally { for (const spy of looked) spy.mockRestore(); }
    });
  });

  it.each([['inside the folder', true], ['out of it, which only the desktop may allow', false]])('asks the desktop again when a link that leads %s has changed', async (_name, inside) => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-other-'));
    try {
      const at = (name: string) => path.join(inside ? dir : other, name);
      const link = path.join(dir, 'notes.md');
      fs.writeFileSync(at('a.md'), 'x');
      fs.symlinkSync(at('a.md'), link);
      const fake = new FakeClaude();
      const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
      fake.canUseTool('req-1', 'Write', { file_path: link, content: 'x' }, 'toolu_1');
      await until(() => !!t.card());
      expect(t.record()?.channel).toBe(inside ? 'native-rpc' : 'none');
      const first = t.card()?.request?.digest;
      fs.unlinkSync(link);
      // The file it leads to now is not there yet.
      fs.symlinkSync(at('new.md'), link);
      t.clock.now += 2_000;
      expect(await t.desktop('req-1', 'allow')).toMatchObject({ ok: false, error: { code: 'approval-refused', message: 'prompt-changed' } });
      expect(fake.responses('req-1')).toEqual([]);
      await until(() => t.card()?.request?.digest !== first);
      expect(t.sessionCards()).toHaveLength(1);
      expect(t.registry.list().pending).toHaveLength(1);
      expect(t.card()?.request?.links).toEqual([{ path: link, leadsTo: path.join(fs.realpathSync.native(path.dirname(at('a.md'))), 'new.md') }]);
      // The same again, or a file made meanwhile, is no change.
      fs.writeFileSync(at('new.md'), 'x');
      t.clock.now += 2_000;
      expect(await t.desktop('req-1', 'allow')).toEqual({ ok: true });
      await until(() => fake.responses('req-1').length === 1);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  it('says when the disk does not answer in time, and does not hold a desktop allow up', async () => {
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }), 20);
    const stuck = vi.spyOn(fsPromises, 'realpath').mockImplementation(() => new Promise(() => undefined));
    try {
      fake.canUseTool('req-1', 'Write', { file_path: path.join(dir, 'a.md'), content: 'x' }, 'toolu_1');
      await until(() => !!t.card());
      expect(t.card()?.request).toMatchObject({ complete: false, incomplete: ['links-unchecked'] });
      // Where it leads is not known, so a phone may only deny it.
      expect(t.record()?.channel).toBe('none');
      t.clock.now += 2_000;
      expect(await t.desktop('req-1', 'allow')).toEqual({ ok: true });
      expect(stuck).toHaveBeenCalled();
    } finally { stuck.mockRestore(); }
  });

  it('looks each folder up once for all the files in it', async () => {
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    const looked = vi.spyOn(fsPromises, 'realpath');
    try {
      const changes = Array.from({ length: 500 }, (_, i) => ({ path: path.join(dir, 'not', 'there', `file-${i}.ts`), kind: { type: 'add' }, diff: 'x\n' }));
      fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes } });
      fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
      await until(() => !!t.card(), 60_000);
      expect(looked.mock.calls.length).toBeLessThan(10);
    } finally { looked.mockRestore(); }
  });

  // The disks of these systems do not tell case apart, so the link is made up.
  it.runIf(process.platform !== 'linux')('takes a link to a name that differs by case alone for a link', async () => {
    const [written, real] = [path.join(dir, 'notes.md'), path.join(fs.realpathSync.native(dir), 'Notes.md')];
    fs.writeFileSync(real, 'x');
    const ask = async (link: boolean) => {
      const spy = vi.spyOn(fsPromises, 'lstat').mockResolvedValue({ isSymbolicLink: () => link } as fs.Stats);
      try {
        const write = { kind: 'permission', request: { text: '' }, files: { edits: [{ kind: 'write', path: written, added: 1 }], rest: [] } };
        return (await phoneRequest(write as unknown as Parameters<typeof phoneRequest>[0], dir, 120_000)).links;
      } finally { spy.mockRestore(); }
    };
    expect(await ask(true)).toEqual([{ path: written, leadsTo: real }]);
    expect(await ask(false)).toEqual([]);
  });

  it('takes the allow away when the same line now leads out of the folder', async () => {
    fs.symlinkSync(path.join(dir, 'one'), path.join(dir, 'link'));
    fs.mkdirSync(path.join(dir, 'one'));
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: 'ls', cwd: path.join(dir, 'link') });
    await until(() => !!t.card());
    const [id, text] = [t.record()?.id, t.shown()];
    fs.unlinkSync(path.join(dir, 'link'));
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'link'));
    t.clock.now += 2_000;
    expect((await t.phone())[0]).toMatchObject({ ok: false, reason: 'prompt-changed' });
    await until(() => !!t.record() && t.record()?.id !== id);
    expect([t.record()?.channel, t.shown()]).toEqual(['none', text]);
    expect(fake.replies(1)).toEqual([]);
  });

  it('marks a file that runs by itself by its path, as written and as a link leads', async () => {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude/settings.json'), '{}');
    fs.symlinkSync(path.join(dir, '.claude/settings.json'), path.join(dir, 'notes.md'));
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    fake.canUseTool('req-1', 'Write', { file_path: `${dir}/notes.md`, content: '{}' }, 'toolu_1');
    await until(() => !!t.card());
    expect(t.shown()).toBe(`Write notes.md → ${path.normalize('.claude/settings.json')}, 1 line, replaces the file`);
    expect(t.record()).toMatchObject({ channel: 'native-rpc', risk: 'critical' });
    t.clock.now += 2_000;
    expect(await t.desktop('req-1', 'deny')).toEqual({ ok: true });
    fake.canUseTool('req-2', 'Write', { file_path: `${dir}/.git/hooks/pre-commit`, content: 'x' }, 'toolu_2');
    await until(() => !!t.record());
    expect(t.record()).toMatchObject({ channel: 'native-rpc', risk: 'critical' });
  });

  it('marks a command, a connector call and a path as destructive, not the content of a file', async () => {
    const fake = new FakeClaude();
    const t = await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }));
    const risk = async (id: string, tool: string, input: Record<string, unknown>) => {
      fake.canUseTool(id, tool, input, `toolu_${id}`);
      await until(() => t.registry.list().pending.length === 1);
      t.clock.now += 2_000;
      const found = t.record()?.risk;
      expect(await t.desktop(id, 'deny')).toEqual({ ok: true });
      await until(() => t.registry.list().pending.length === 0);
      return found;
    };
    const words = 'rm -rf build';
    expect(await risk('1', 'Bash', { command: words })).toBe('critical');
    expect(await risk('2', 'mcp__ops__run', { script: words })).toBe('critical');
    expect(await risk('3', 'Write', { file_path: `${dir}/clean.sh`, content: words })).toBeUndefined();
    expect(await risk('4', 'Edit', { file_path: `${dir}/clean.sh`, old_string: 'a', new_string: words })).toBeUndefined();
    expect(await risk('5', 'Write', { file_path: `${dir}/${words}`, content: 'x' })).toBe('critical');
    // Not the tool's own shape: judged whole.
    expect(await risk('6', 'Write', { file_path: `${dir}/a`, content: [words] })).toBe('critical');
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['in the chat\'s folder', { command: 'ls', cwd: '<dir>' }, false],
    ['in a folder inside it', { command: 'ls', cwd: '<dir>/src' }, false],
    ['in another folder', { command: 'ls', cwd: '/srv/other' }, true],
    ['through a link inside it', { command: 'ls', cwd: '<dir>/src-link' }, false],
    ['through a link out of it', { command: 'ls', cwd: '<dir>/out' }, true],
    ['in a folder that only starts like it', { command: 'ls', cwd: '<dir>-other' }, true],
    ['in a folder that leads out of it', { command: 'ls', cwd: '<dir>/../other' }, true],
    ['with no command', { reason: 'Harmless words' }, true],
    ['with no command, about a network host', { command: null, networkApprovalContext: { host: 'example.com', protocol: 'https' } }, false],
    ['with a field that could not be written out', { command: 'ls', extra: '<deep>' }, true],
    ['with more permissions', { command: 'ls', additionalPermissions: { network: { enabled: true } } }, true],
  ])('a Codex command %s: view-only is %3$s', async (_name, params, viewOnly) => {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.symlinkSync(path.join(dir, 'src'), path.join(dir, 'src-link'));
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'out'));
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    const asked = { threadId: THREAD_ID, turnId: 'turn-1', itemId: 'i1', ...params, ...(typeof params.cwd === 'string' ? { cwd: params.cwd.replace('<dir>', dir) } : {}) };
    const line = JSON.stringify({ id: 1, method: 'item/commandExecution/requestApproval', params: asked });
    fake.raw(line.replace('"<deep>"', `${'['.repeat(50_000)}${']'.repeat(50_000)}`));
    await until(() => !!t.card());
    expect(t.record()?.channel).toBe(viewOnly ? 'none' : 'native-rpc');
  });

  it('tells Codex file changes one per line, and judges their paths only', async () => {
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    const changes = [
      { path: `${dir}/a.txt`, kind: { type: 'add' }, diff: 'rm -rf build\n' },
      { path: `${dir}/old.txt`, kind: { type: 'update', move_path: `${dir}/b.txt` }, diff: '@@ -1 +1 @@\n-a\n+b\n' },
      { path: `${dir}/c.txt`, kind: { type: 'delete' }, diff: 'x\ny\n' },
    ];
    fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes } });
    fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => !!t.card());
    expect(t.shown()).toBe('Write a.txt, 1 line, new file\nMove old.txt to b.txt, +1 −1, replaces the file\nDelete c.txt, 2 lines');
    expect(t.record()).toMatchObject({ channel: 'native-rpc', summary: 'Write a.txt, 1 line, new file ↵ Move old.txt to b.txt, +1 −1, replaces the file ↵ Delete c.txt, 2 lines' });
    expect(t.record()).not.toHaveProperty('risk');
  });

  it('shows a phone a set of many files, and past its own limit leaves the allow to the desktop', async () => {
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    const ask = async (id: number, count: number) => {
      const changes = Array.from({ length: count }, (_, i) => ({ path: `${dir}/src/file-${i}.ts`, kind: { type: 'add' }, diff: 'x\n' }));
      fake.note('item/started', { item: { type: 'fileChange', id: `fc_${id}`, status: 'inProgress', changes } });
      fake.request(id, 'item/fileChange/requestApproval', { itemId: `fc_${id}` });
      await until(() => !!t.record() && t.sessionCards().length === id, 60_000);
      t.clock.now += 2_000;
    };
    await ask(1, 40);
    expect(t.shown()?.split('\n')).toEqual(Array.from({ length: 40 }, (_, i) => `Write ${path.normalize(`src/file-${i}.ts`)}, 1 line, new file`));
    expect(t.record()?.channel).toBe('native-rpc');
    expect(t.record()?.summary).toHaveLength(201);
    expect((await t.phone())[0]).toMatchObject({ ok: true });
    await until(() => !t.record());

    await ask(2, 3_000);
    expect(t.record()?.channel).toBe('none');
    expect(t.shown()?.endsWith('…')).toBe(true);
    const asked = t.sessionCards()[1];
    expect(asked?.request).toMatchObject({ complete: true });
    expect(asked?.request).not.toHaveProperty('incomplete');
    expect(asked?.request?.bytes).toBeGreaterThan(asked?.request?.text.length ?? 0);
    expect(await t.desktop('2', 'allow', asked?.request?.digest)).toEqual({ ok: true });
    await until(() => fake.replies(2).length === 1, 60_000);
    expect(fake.replies(2)[0].result).toEqual({ decision: 'accept' });
  }, 120_000);

  it.each([[null, false], ['/srv', true]])('a Codex file change with grantRoot %s: view-only is %s', async (grantRoot, viewOnly) => {
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: `${dir}/a.txt`, kind: { type: 'add' }, diff: 'x\n' }] } });
    fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1', grantRoot });
    await until(() => !!t.card());
    expect(t.record()?.channel).toBe(viewOnly ? 'none' : 'native-rpc');
  });

  it('a short Codex command stays answerable, though Codex does not say all of what it may do', async () => {
    const fake = new FakeCodex();
    const t = await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }));
    fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: 'touch a' });
    await until(() => !!t.card());
    expect(t.card()?.request).toMatchObject({ complete: false });
    expect(t.record()).toMatchObject({ channel: 'native-rpc', summary: 'touch a' });
    t.clock.now += 2_000;
    expect((await t.phone())[0]).toMatchObject({ ok: true });
    await until(() => fake.replies(1).length === 1);
    expect(fake.replies(1)[0].result).toEqual({ decision: 'accept' });
  });

  it('follows a request raised again: short, long, and short again', async () => {
    const driver = new RaisingDriver();
    const t = await chat(driver);
    const raise = async (summary: string) => {
      const before = t.record()?.id;
      const digest = t.card()?.request?.digest;
      driver.raise(summary);
      await until(() => t.record()?.id !== before && t.card()?.request?.digest !== digest);
      t.clock.now += 2_000;
      return t.record();
    };
    const first = await raise('ls');
    expect(first?.channel).toBe('native-rpc');
    expect((await raise('b'.repeat(NATIVE_TEXT_MAX + 1)))?.channel).toBe('none');
    // The card answered on the phone is the short one that is gone.
    expect(await t.registry.resolve({ id: first?.id ?? '', decision: 'approve', choiceKey: '1', promptFingerprint: first?.promptFingerprint, resolvedBy: 'device Phone (d1)', terminalPromptAnswer: TERMINAL_PROMPT_WEB_ANSWER }))
      .toMatchObject({ ok: false, reason: 'expired' });
    for (const refused of await t.phone()) expect(refused).toMatchObject({ ok: false, reason: 'answer-in-terminal' });
    expect(driver.answers).toEqual([]);
    expect((await raise('ls'))?.channel).toBe('native-rpc');
    expect((await t.phone())[0]).toMatchObject({ ok: true });
    expect(driver.answers).toHaveLength(1);
  });

  it('nativeText keeps what plain text shows, and writes out the rest', () => {
    for (const whole of ['ls', ' ls ', 'a\nb', '\tls\n', 'é → ü', '5\ufe0f\u20e3 \u2714\ufe0e', 'echo \u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u2764\ufe0f\u200d\u{1f525}', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u0915\u094d\u200d\u0937', '한글 日本語']) expect(nativeText(whole), JSON.stringify(whole)).toEqual({ text: whole, whole: true });
    for (const [raw, text] of [
      ['a\r', 'a[U+000D]'], ['a\u001b[31m', 'a[U+001B][31m'], ['a\u007f', 'a[U+007F]'], ['a\u0085b', 'a[U+0085]b'], ['a\u2029b', 'a[U+2029]b'], ['a\u202eb', 'a[U+202E]b'],
      ['a\u2066b', 'a[U+2066]b'], ['a\u200bb', 'a[U+200B]b'], ['a\ufeff', 'a[U+FEFF]'], ['a\u200db', 'a[U+200D]b'], ['x\u200c', 'x[U+200C]'], ['a\u{e0041}', 'a[U+E0041]'], ['a\u3164', 'a[U+3164]'], ['a\ufe00.txt', 'a[U+FE00].txt'], ['b\u{e0100}', 'b[U+E0100]'], ['a\ufe0f', 'a[U+FE0F]'], ['5\ufe0f', '5[U+FE0F]'], ['', ''], [' \n', ' \n'],
    ]) expect(nativeText(raw), JSON.stringify(raw)).toEqual({ text, whole: false });
    expect(nativeText(`${'a'.repeat(NATIVE_TEXT_MAX - 1)}\u{1f469}`)).toEqual({ text: `${'a'.repeat(NATIVE_TEXT_MAX - 1)}…`, whole: false });
  });
});
