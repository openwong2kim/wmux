// @vitest-environment jsdom
// An approval from the agent's request to the agent's answer: the real driver,
// daemon host, phone registry, window controller and card in a row. Only the
// agent's process is scripted. The daemon writes the request as a text and the
// card reads it back, so each row here holds the two to one reading of it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalRegistry } from '../../../../daemon/approvals/ApprovalRegistry';
import { FakeClaude, tick, until } from '../../../../daemon/chat/v2/__tests__/fakeClaude';
import { FakeCodex } from '../../../../daemon/chat/v2/__tests__/fakeCodex';
import { ClaudeDriver } from '../../../../daemon/chat/v2/claude/claudeDriver';
import { CodexDriver } from '../../../../daemon/chat/v2/codex/codexDriver';
import { createChatV2Host } from '../../../../daemon/chat/v2/host';
import type { ChatV2Driver, ChatV2Host, ChatV2HostDeps } from '../../../../daemon/chat/v2/types';
import type { ChatV2BridgeApi, ChatV2EventsPush } from '../../../../shared/chatv2/ipc';
import type { Block } from '../../../../shared/chatv2/session';
import { approvalKey, PinnedApproval } from '../Cards';
import { ChatV2Controller } from '../controller';
import { startsOutOfView } from './seenEnd';

vi.mock('../../../../shared/execEnv', () => ({ agentExecEnv: async (env: NodeJS.ProcessEnv) => ({ ...env }) }));
// The press delay has its own tests (approvalRequest.test.tsx); here nothing waits for a clock.
vi.mock('../../../../shared/chatv2/limits', async (actual) => ({ ...(await actual<typeof import('../../../../shared/chatv2/limits')>()), CHATV2_ANSWER_ARM_MS: 0 }));

const PANE = 'pty-flow-1';
const TEXT = '.wmux-chatv2-card-subject';
/** A box of ten lines with ten more below: jsdom lays nothing out. */
const SIZES = { scrollHeight: 440, clientHeight: 220 };
const LONG_MS = 10_000;

let dir: string;
let host: ChatV2Host | undefined;
let controller: ChatV2Controller | undefined;
let box: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatv2-flow-'));
  box = document.createElement('div');
  document.body.append(box);
  root = createRoot(box);
  for (const [name, value] of Object.entries(SIZES)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
});
afterEach(async () => {
  await act(async () => root.unmount());
  await act(async () => startsOutOfView());
  box.remove();
  for (const name of Object.keys(SIZES)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  controller?.dispose();
  controller = undefined;
  await host?.dispose();
  host = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const q = <T extends HTMLElement = HTMLElement>(selector: string) => box.querySelector<T>(selector);
const allowButton = () => q<HTMLButtonElement>('.wmux-chatv2-card-actions button:last-child')!;
/** What the card's right button does now. */
const step = () => allowButton().dataset.chatv2Step === 'read' ? 'read' : 'allow';
const red = () => q('[data-destructive]') !== null;
const shownText = () => q(TEXT)!.textContent ?? '';
/** Draws until `check` holds: React draws what came in when an act ends. */
async function drawn(check: () => boolean): Promise<void> {
  const deadline = Date.now() + LONG_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the card did not get there: ${box.textContent}`);
    await act(async () => tick(5));
  }
}
const press = async () => { await act(async () => { allowButton().click(); }); };

/** One chat: the agent's side is `driver`, the owner's are a phone's list and this window. */
async function chat(driver: ChatV2Driver) {
  const clock = { now: 100_000 };
  const ref: { host?: ChatV2Host } = {};
  const listeners = new Set<(push: ChatV2EventsPush) => void>();
  const registry = new ApprovalRegistry({
    wmuxDir: dir, now: () => clock.now, readScreenTail: async () => null,
    writeToSession: () => { throw new Error('typed into the pane'); },
    answerNative: async (native, reply, sessionId) => ref.host?.answerNative(native, reply, sessionId) ?? 'unavailable',
    phoneDecisions: () => ({ native: true, stepwise: true }),
  });
  const pane = { meta: { spawnCwd: dir, incarnationId: 'inc-1', env: { PATH: '/usr/bin' }, cmd: '/bin/zsh' } };
  const made = createChatV2Host({
    wmuxDir: dir, log: () => undefined, now: () => clock.now, pathCheckMs: 120_000,
    sessionManager: { getSession: ((id: string) => (id === PANE ? pane : undefined)) as unknown as ChatV2HostDeps['sessionManager']['getSession'] },
    approvals: () => registry, paneFree: async () => true, writeToPane: () => true,
    sendTo: (_client, event) => { for (const listener of listeners) listener(event.data as ChatV2EventsPush); return true; },
    processIdentity: async () => null, killTree: async () => undefined, drivers: () => driver,
  });
  host = ref.host = made;
  const bridge = {
    call: (method: never, params: never) => made.call(method, params, 'main'),
    onEvents: (listener: (push: ChatV2EventsPush) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onResync: () => () => undefined,
  } as unknown as ChatV2BridgeApi;
  const created = await made.call('create', { paneId: PANE, agent: driver.agent === 'claude' ? 'claude' : 'codex', mode: 'default' }, 'main');
  if (!created.ok) throw new Error(created.error.code);
  const window = controller = new ChatV2Controller(bridge, PANE);
  await window.start();
  const { chatSessionId, epoch } = created.binding;
  await made.call('send', { paneId: PANE, chatSessionId, epoch, clientMessageId: 'msg-00001', text: 'go' }, 'main');
  /** The requests this window holds as waiting, from the events it folded itself. */
  const waiting = (): Block[] => (window.current.view?.session.blocks ?? []).filter((b) => b.approval && !b.approval.decided);
  /** Draws the card of `block`, its text longer than its box. */
  const draw = async (block: Block | undefined) => {
    if (!block) throw new Error('no request waits');
    await act(async () => startsOutOfView(TEXT));
    await act(async () => root.render(
      <div className="wmux-chatv2">
        <PinnedApproval key={approvalKey(block)} block={block} cwd={dir} active
          onAnswer={(id, decision, answers, digest) => window.answer(id, decision, answers, digest)}
          onReadBody={(blockId, field, offset, digest) => window.body(blockId, field, offset, undefined, digest)} />
      </div>));
    await drawn(() => !allowButton().disabled);
    clock.now += 2_000;
  };
  /** Reads to the end where the card asks for it, then allows. */
  const allow = async () => {
    if (step() === 'read') {
      await press();
      await act(async () => startsOutOfView());
      await drawn(() => step() === 'allow' && !allowButton().getAttribute('aria-disabled'));
    }
    await press();
  };
  const phone = () => registry.list().pending.filter((r) => r.sessionId === PANE);
  return { registry, clock, window, waiting, draw, allow, phone };
}

const claude = async () => {
  const fake = new FakeClaude();
  return { fake, ...(await chat(new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() }))) };
};
const codex = async () => {
  const fake = new FakeCodex();
  return { fake, ...(await chat(new CodexDriver({ command: 'codex', backend: fake.backend() }))) };
};

describe('an answer is for the text it was given for', () => {
  it('a request longer than one event is read whole from the daemon, then allowed as the agent sent it', async () => {
    const t = await claude();
    const command = `${'echo one line of many\n'.repeat(1_000)}echo THE-LAST-LINE`;
    t.fake.canUseTool('req-1', 'Bash', { command }, 'toolu_1');
    await until(() => t.waiting().length === 1, LONG_MS);
    await t.draw(t.waiting()[0]);
    expect(shownText()).not.toContain('THE-LAST-LINE');
    // A phone cannot hold it either: there it can only be denied.
    expect(t.phone()).toMatchObject([{ channel: 'none' }]);
    expect(step()).toBe('read');
    await press();
    await drawn(() => shownText().includes('THE-LAST-LINE'));
    expect(shownText()).toContain(command);
    // All of it is here, but its end was not on the screen.
    expect(step()).toBe('read');
    expect(t.fake.responses('req-1')).toEqual([]);
    await t.allow();
    await drawn(() => t.fake.responses('req-1').length === 1);
    expect(t.fake.responses('req-1')).toEqual([{ behavior: 'allow', updatedInput: { command } }]);
  });

  it('a press on a card whose text was replaced allows nothing; the new card does', async () => {
    const t = await codex();
    const files = (...names: string[]) => names.map((name) => ({ path: path.join(dir, name), kind: { type: 'add' }, diff: `${name}\n` }));
    const started = (...names: string[]) => t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: files(...names) } });
    started('a.txt');
    t.fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.waiting().length === 1, LONG_MS);
    const first = t.waiting()[0];
    await t.draw(first);
    expect(shownText()).toContain('a.txt');
    started('a.txt', 'b.txt');
    await drawn(() => t.waiting()[0]?.approval?.request?.digest !== first.approval?.request?.digest);
    t.clock.now += 2_000;
    // The window still draws the card the owner read.
    await t.allow();
    await drawn(() => t.window.current.error !== null);
    expect(t.window.current.error).toMatchObject({ code: 'approval-refused', message: 'prompt-changed' });
    expect(t.fake.replies(1)).toEqual([]);
    expect(t.waiting()).toHaveLength(1);
    await t.draw(t.waiting()[0]);
    expect(shownText()).toContain('b.txt');
    await t.allow();
    await drawn(() => t.fake.replies(1).length === 1);
    expect(t.fake.replies(1)[0].result).toEqual({ decision: 'accept' });
  });

  it('two requests of one tool call are two rows, and each answer goes to its own', async () => {
    const t = await claude();
    t.fake.toolUse('toolu_1', 'Bash', { command: 'make build && make push' });
    t.fake.canUseTool('req-1', 'Bash', { command: 'make build' }, 'toolu_1');
    await until(() => t.waiting().length === 1, LONG_MS);
    t.fake.canUseTool('req-2', 'Bash', { command: 'make push' }, 'toolu_1');
    await until(() => t.waiting().length === 2, LONG_MS);
    expect(t.waiting().map((b) => b.approval?.requestId)).toEqual(['req-1', 'req-2']);
    expect(t.phone()).toHaveLength(2);
    // The second one is answered first.
    await t.draw(t.waiting()[1]);
    expect(shownText()).toContain('make push');
    await t.allow();
    await drawn(() => t.fake.responses('req-2').length === 1);
    expect(t.fake.responses('req-2')).toEqual([{ behavior: 'allow', updatedInput: { command: 'make push' } }]);
    expect(t.fake.responses('req-1')).toEqual([]);
    await drawn(() => t.waiting().length === 1);
    await t.draw(t.waiting()[0]);
    expect(shownText()).toContain('make build');
    await act(async () => { q<HTMLButtonElement>('.wmux-chatv2-card-actions button:first-child')!.click(); });
    await drawn(() => t.fake.responses('req-1').length === 1);
    expect(t.fake.responses('req-1')[0]).toMatchObject({ behavior: 'deny' });
    await drawn(() => t.waiting().length === 0 && t.phone().length === 0);
  });
});

/** What one request looks like to the owner. */
interface Looks {
  /** Deny is the default on the card, and the phone's record is critical. */
  red: boolean;
  /** Whether the card asks for its end before it allows. */
  step: 'read' | 'allow';
  /** Whether a phone may allow it. */
  phoneAllows: boolean;
  /** Each in the card's text. */
  shows: string[];
}
const LOOKS = {
  plain: { red: false, step: 'allow', phoneAllows: true },
  destroys: { red: true, step: 'read', phoneAllows: true },
} as const;
const at = (...names: string[]) => path.join(dir, ...names);

describe('the phone and the card judge one request alike, and the agent gets its own input back', () => {
  it.each<[string, string, () => Record<string, unknown>, Looks | (() => Looks)]>([
    ['an ordinary command', 'Bash', () => ({ command: 'npm test' }), { ...LOOKS.plain, shows: ['npm test'] }],
    ['a forced push, the flag last', 'Bash', () => ({ command: 'git push origin main -f' }), { ...LOOKS.destroys, shows: ['git push origin main -f'] }],
    ['a clean that only tells', 'Bash', () => ({ command: 'git clean -nfd' }), { ...LOOKS.plain, shows: ['git clean -nfd'] }],
    ['a cloud delete over two lines', 'Bash', () => ({ command: 'aws s3 sync . s3://b \\\n  --delete' }), { ...LOOKS.destroys, shows: ['--delete'] }],
    ['a delete behind other options', 'Bash', () => ({ command: 'rclone purge remote:b', timeout: 1_000 }), { ...LOOKS.destroys, shows: ['rclone purge remote:b', 'timeout: 1000'] }],
    ['a delete in a connector call, after a line break', 'mcp__ops__run', () => ({ host: 'a', script: 'cd /srv\ngit branch -D old' }), { ...LOOKS.destroys, shows: ['git branch -D old'] }],
    ['a file that mentions a delete', 'Write', () => ({ file_path: at('notes.md'), content: 'rm -rf build' }), () => ({ ...LOOKS.plain, shows: [at('notes.md')] })],
    ['a link that leads to the agent\'s own settings', 'Write', () => ({ file_path: at('link.md'), content: '{}' }),
      () => ({ ...LOOKS.destroys, shows: [`${at('link.md')} → ${path.join(fs.realpathSync.native(dir), '.claude', 'settings.json')}`] })],
    ['a link to another file of the folder', 'Write', () => ({ file_path: at('plain.md'), content: 'x' }),
      () => ({ ...LOOKS.plain, shows: [`${at('plain.md')} → ${path.join(fs.realpathSync.native(dir), 'docs', 'a.md')}`] })],
    ['a Windows path to a git hook', 'Write', () => ({ file_path: 'C:\\w\\.git\\hooks\\pre-commit', content: 'x' }), { ...LOOKS.destroys, phoneAllows: false, shows: ['C:\\w\\.git\\hooks\\pre-commit'] }],
    ['a Windows path to a document', 'Write', () => ({ file_path: 'C:\\w\\my notes\\a.md', content: 'x' }), { ...LOOKS.plain, phoneAllows: false, shows: ['C:\\w\\my notes\\a.md'] }],
  ])('Claude: %s', async (_name, tool, input, looks) => {
    fs.mkdirSync(at('.claude'));
    fs.mkdirSync(at('docs'));
    fs.writeFileSync(at('.claude', 'settings.json'), '{}');
    fs.writeFileSync(at('docs', 'a.md'), 'a');
    fs.symlinkSync(at('.claude', 'settings.json'), at('link.md'));
    fs.symlinkSync(at('docs', 'a.md'), at('plain.md'));
    const want = typeof looks === 'function' ? looks() : looks;
    const sent = input();
    const t = await claude();
    t.fake.canUseTool('req-1', tool, sent, 'toolu_1');
    await until(() => t.waiting().length === 1 && t.phone().length === 1, LONG_MS);
    await t.draw(t.waiting()[0]);
    expect({ phoneRed: t.phone()[0].risk === 'critical', red: red(), step: step(), phoneAllows: t.phone()[0].channel === 'native-rpc' })
      .toEqual({ phoneRed: want.red, red: want.red, step: want.step, phoneAllows: want.phoneAllows });
    for (const text of want.shows) expect(shownText()).toContain(text);
    await t.allow();
    await drawn(() => t.fake.responses('req-1').length === 1);
    expect(t.fake.responses('req-1')).toEqual([{ behavior: 'allow', updatedInput: sent }]);
  });

  const many = (count: number) => Array.from({ length: count }, (_, i) => ({ path: at('src', `file-${i}.ts`), kind: { type: 'add' }, diff: 'x\n' }));
  it.each<[string, () => unknown[], () => Looks]>([
    ['one new file', () => many(1), () => ({ ...LOOKS.plain, shows: [at('src', 'file-0.ts')] })],
    ['thirty files', () => many(30), () => ({ ...LOOKS.plain, step: 'read', shows: [at('src', 'file-0.ts'), at('src', 'file-29.ts')] })],
    ['a git hook among thirty files', () => [...many(30), { path: at('.git', 'hooks', 'pre-commit'), kind: { type: 'add' }, diff: 'x\n' }],
      () => ({ ...LOOKS.destroys, shows: [at('.git', 'hooks', 'pre-commit')] })],
    ['a deleted hook by its Windows path', () => [{ path: 'C:\\w\\.husky\\pre-commit', kind: { type: 'delete' }, diff: 'x\n' }],
      // Elsewhere such a path is a name in the chat's own folder.
      () => ({ ...LOOKS.destroys, phoneAllows: process.platform !== 'win32', shows: ['C:\\w\\.husky\\pre-commit'] })],
    ['a file whose text mentions a hook', () => [{ path: at('a.md'), kind: { type: 'add' }, diff: 'Edit .git/hooks/pre-commit\nrm -rf build\n' }], () => ({ ...LOOKS.plain, shows: [at('a.md')] })],
  ])('Codex: %s', async (_name, changes, looks) => {
    const want = looks();
    const t = await codex();
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: changes() } });
    t.fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.waiting().length === 1 && t.phone().length === 1, LONG_MS);
    await t.draw(t.waiting()[0]);
    expect({ phoneRed: t.phone()[0].risk === 'critical', red: red(), step: step(), phoneAllows: t.phone()[0].channel === 'native-rpc' })
      .toEqual({ phoneRed: want.red, red: want.red, step: want.step, phoneAllows: want.phoneAllows });
    for (const text of want.shows) expect(shownText()).toContain(text);
    await t.allow();
    await drawn(() => t.fake.replies(1).length === 1);
    expect(t.fake.replies(1)[0].result).toEqual({ decision: 'accept' });
  });
});
