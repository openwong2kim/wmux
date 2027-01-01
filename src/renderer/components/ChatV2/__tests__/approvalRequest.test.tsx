// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, Block } from '../../../../shared/chatv2/session';
import { utf8Bytes } from '../../../../shared/chatv2/limits';
import { approvalKey, PinnedApproval } from '../Cards';
import { endMatters, isDestructive, requestFields } from '../approvalRequest';
import type { BodyRead } from '../controller';
import { endOnScreen, startsOutOfView, textEndsBelow } from './seenEnd';

let host: HTMLDivElement;
let root: Root;
const onAnswer = vi.fn(async (_id: string, _decision: 'allow' | 'deny', _answers?: unknown, _digest?: string) => true);
const onReadBody = vi.fn(async (_block: string, _field: 'request', _offset: number, _digest: string): Promise<BodyRead | null> => null);
let digests = 0;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  onAnswer.mockClear();
  onReadBody.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  await act(async () => { startsOutOfView(); endOnScreen(true); });
  textEndsBelow(0);
  vi.useRealTimers();
});

const asks = (text: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest =>
  ({ tool: 'Bash', text, complete: true, bytes: utf8Bytes(text), digest: `d-${++digests}`, ...over });
/** The block holds the first part of it, as the fold leaves a long one. */
const cutOf = (text: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest => asks(text.slice(0, 20), { bytes: utf8Bytes(text), ...over });

async function show(request: ApprovalRequest | undefined, arm = true, requestId = 'r1'): Promise<void> {
  const block = { id: '1.1', role: 'tool', text: 'x', tool: { title: 'x', kind: 'execute', preview: { kind: 'shell', command: 'x' } }, approval: { requestId, requestedAt: 0, request } } as unknown as Block;
  await act(async () => root.render(
    <div className="wmux-chatv2">
      <div tabIndex={-1} className="wmux-chatv2-viewport" data-log />
      <PinnedApproval key={approvalKey(block)} block={block} cwd="/repo" active onAnswer={onAnswer} onReadBody={onReadBody} />
    </div>));
  if (arm) await act(async () => { vi.advanceTimersByTime(1_600); });
}
const q = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const deny = () => q<HTMLButtonElement>('.wmux-chatv2-card-actions button:first-child')!;
const allow = () => q<HTMLButtonElement>('.wmux-chatv2-card-actions button:last-child')!;
const text = () => q('.wmux-chatv2-card-subject')!.textContent;
const notes = () => [...host.querySelectorAll('[data-chatv2-partial]')].map((p) => p.textContent);
const key = async (init: KeyboardEventInit) => { await act(async () => { q('[data-log]')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); }); };
/** What the right button does now: reads on, allows, or waits out the press delay. */
const step = () => (allow().dataset.chatv2Step === 'read' ? 'read' : allow().disabled || allow().getAttribute('aria-disabled') ? 'wait' : 'allow');
const advance = async (ms = 1_600) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const TEXT = '.wmux-chatv2-card-subject';
const press = async (button: HTMLElement) => { await act(async () => { button.click(); }); };

describe('allowing what an approval asks', () => {
  it('reads a red request to its end first, by every way to press; Deny and Esc work all along', async () => {
    await act(async () => startsOutOfView(TEXT));
    const request = asks('sudo one\ntwo');
    await show(request);
    expect([step(), allow().textContent, allow().disabled, deny().disabled]).toEqual(['read', 'Read to the end', false, false]);
    await press(allow());
    await press(allow());
    await key({ key: 'Enter', ctrlKey: true });
    await key({ key: 'Enter', metaKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
    // The end came: the same button, and the press delay again, so a second press of a double one answers nothing.
    await act(async () => startsOutOfView());
    expect([step(), allow().textContent, allow().disabled]).toEqual(['wait', 'Allow', false]);
    await press(allow());
    await advance(1_400);
    await press(allow());
    expect(onAnswer).not.toHaveBeenCalled();
    await advance(200);
    // Read once is read: scrolling back takes nothing away. A red request has no allow key.
    await act(async () => endOnScreen(false));
    await key({ key: 'Enter', ctrlKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
    await press(allow());
    expect(onAnswer.mock.calls).toEqual([['r1', 'allow', undefined, request.digest]]);

    await show(asks('sudo three\nfour'));
    await key({ key: 'Escape' });
    expect(onAnswer).toHaveBeenLastCalledWith('r1', 'deny', undefined, expect.any(String));
    await show(asks('sudo five\nsix'));
    await press(deny());
    expect(onAnswer).toHaveBeenCalledTimes(3);
  });

  it('allows an ordinary request at once with lines still below, and says how many', async () => {
    await act(async () => startsOutOfView(TEXT));
    const sizes = { scrollHeight: 440, clientHeight: 220 };
    for (const [name, value] of Object.entries(sizes)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
    try {
      const request = asks('npm test\nnpm run build');
      await show(request);
      expect(step()).toBe('allow');
      const line = q('[data-chatv2-below]')!;
      expect(line.textContent).toBe('10 more lines below');
      await press(line);
      expect(q(TEXT)!.scrollTop).toBe(196);
      expect(document.activeElement).toBe(q(TEXT));
      await act(async () => { q(TEXT)!.dispatchEvent(new Event('scroll')); });
      expect(line.textContent).toBe('1 more line below');
      await key({ key: 'Enter', ctrlKey: true });
      expect(onAnswer.mock.calls).toEqual([['r1', 'allow', undefined, request.digest]]);
      // Where the end counts the button says it.
      await show(asks('sudo ls'));
      expect([step(), q('[data-chatv2-below]')]).toEqual(['read', null]);
    } finally { for (const name of Object.keys(sizes)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]; }
  });

  it('counts the notes and warnings under the text as something to see', async () => {
    await act(async () => endOnScreen(false));
    await show(asks('ls', { tool: 'Shell', complete: false, incomplete: ['may-carry-permissions'] }));
    // The text's own end came into view, the note's did not.
    await act(async () => endOnScreen(true, TEXT));
    expect(step()).toBe('read');
    await act(async () => endOnScreen(true));
    await advance();
    expect(step()).toBe('allow');
  });

  it('takes a press that began before the button allowed for none', async () => {
    const pointer = async (type: string) => { await act(async () => { allow().dispatchEvent(new Event(type, { bubbles: true })); }); };
    await act(async () => startsOutOfView(TEXT));
    await show(asks('sudo ls'));
    await act(async () => startsOutOfView());
    await pointer('pointerdown');
    await advance();
    await pointer('pointerup');
    expect(step()).toBe('allow');
    await press(allow());
    expect(onAnswer).not.toHaveBeenCalled();
    await pointer('pointerdown');
    await pointer('pointerup');
    await press(allow());
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('starts over when the request is raised again with another text: unread, and the press delay again', async () => {
    await show(asks('first'));
    expect(allow().disabled).toBe(false);
    await act(async () => endOnScreen(false));
    const second = asks('second');
    await show(second, false);
    await act(async () => endOnScreen(true));
    expect([deny().disabled, allow().disabled]).toEqual([true, true]);
    await act(async () => { vi.advanceTimersByTime(1_600); });
    await press(allow());
    expect(onAnswer).toHaveBeenLastCalledWith('r1', 'allow', undefined, second.digest);
  });

  it('starts over for another request with the same text and digest', async () => {
    const same = cutOf('a long request, the same twice');
    onReadBody.mockResolvedValue({ text: 'a long request, the same twice' });
    await show(same, true, 'twin-1');
    await press(allow());
    await advance();
    expect(step()).toBe('allow');
    await show(same, false, 'twin-2');
    expect(text()).toBe('a long request, the s'.slice(0, 20));
    expect([deny().disabled, allow().disabled]).toEqual([true, true]);
    await act(async () => { vi.advanceTimersByTime(1_600); });
    expect([deny().disabled, step()]).toEqual([false, 'read']);
    await press(allow());
    await advance();
    await press(allow());
    expect(onAnswer.mock.calls).toEqual([['twin-2', 'allow', undefined, same.digest]]);
  });

  it('takes the end marker for the end only where the text is laid out down to it', async () => {
    textEndsBelow(20);
    await show(asks('sudo a text the engine stopped laying out'));
    await advance();
    expect(step()).toBe('read');
    // A wider pane laid it out again.
    textEndsBelow(0);
    await advance(400);
    expect(step()).toBe('wait');
    await advance();
    expect(step()).toBe('allow');
  });

  it('does not count the notes as seen while only a part of the text is there', async () => {
    const long = `${'echo a\n'.repeat(60)}rm -rf build`;
    onReadBody.mockResolvedValueOnce({ text: long });
    await show(cutOf(long));
    await act(async () => endOnScreen(false));
    allow().focus();
    await press(allow());
    await act(async () => endOnScreen(true, TEXT));
    expect(q('.wmux-chatv2-card-warning')).not.toBeNull();
    expect(step()).toBe('read');
    await act(async () => endOnScreen(true));
    // The rest turned it red. A quick second Enter must not deny, so the focus stays until the button allows.
    expect([step(), document.activeElement === allow()]).toEqual(['wait', true]);
    await advance();
    expect([step(), document.activeElement === deny()]).toEqual(['allow', true]);
  });

  it('takes no answer from a key that is held down: not the allow key, not Esc, not Enter or Space on a button', async () => {
    await show(asks('first'));
    await key({ key: 'Enter', ctrlKey: true, repeat: true });
    await key({ key: 'Enter', metaKey: true, repeat: true });
    await key({ key: 'Escape', repeat: true });
    for (const button of [allow(), deny()]) for (const held of ['Enter', ' ']) {
      const event = new KeyboardEvent('keydown', { key: held, repeat: true, bubbles: true, cancelable: true });
      await act(async () => { button.dispatchEvent(event); });
      // The browser presses the button unless this is taken away.
      expect(event.defaultPrevented).toBe(true);
    }
    expect(onAnswer).not.toHaveBeenCalled();
    await key({ key: 'Escape' });
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it('starts over without a digest too, when what the card is written from changed', () => {
    const block = (command: string) => ({ id: '1', role: 'tool', text: '', tool: { title: 'Bash', preview: { kind: 'shell', command } }, approval: { requestId: 'r1', requestedAt: 0 } }) as unknown as Block;
    expect(approvalKey(block('ls'))).toBe(approvalKey(block('ls')));
    expect(approvalKey(block('ls'))).not.toBe(approvalKey(block('ls -a')));
  });

  it('allows nothing while the change has not arrived', async () => {
    await show(asks('The changes have not arrived yet', { tool: 'Edit', complete: false, incomplete: ['loading'] }));
    expect([allow().disabled, allow().textContent, deny().disabled]).toEqual([true, 'Loading\u2026', false]);
    await key({ key: 'Enter', ctrlKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(notes()).toEqual(['The change has not arrived yet.']);
  });
});

describe('a request the block holds a part of', () => {
  const whole = `echo start\n${'x'.repeat(40)}\necho end`;
  const load = () => press(allow());

  it('is read with one press, to its end, and then allowed with the key too', async () => {
    const request = cutOf(whole);
    onReadBody.mockResolvedValueOnce({ text: whole });
    await show(request);
    expect(text()).toBe(whole.slice(0, 20));
    // Its end is on screen, but it is the end of a part.
    expect(step()).toBe('read');
    await act(async () => startsOutOfView(TEXT));
    const scrolled = vi.fn();
    (Element.prototype as unknown as Record<string, unknown>).scrollIntoView = scrolled;
    try {
      await key({ key: 'Enter', ctrlKey: true });
      expect(onReadBody).toHaveBeenCalledWith('1.1', 'request', 0, request.digest);
      expect(text()).toBe(whole);
      // The same press went on to the end.
      expect(scrolled).toHaveBeenCalled();
    } finally { delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView; }
    expect(step()).toBe('read');
    await act(async () => startsOutOfView());
    await key({ key: 'Enter', ctrlKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
    await advance();
    await key({ key: 'Enter', ctrlKey: true });
    expect(onAnswer).toHaveBeenCalledWith('r1', 'allow', undefined, request.digest);
  });

  it('stays closed when it cannot be read, and offers it again from where it stopped', async () => {
    onReadBody
      .mockResolvedValueOnce(null) // gone, or a stale epoch
      .mockRejectedValueOnce(new Error('pipe'))
      .mockResolvedValueOnce({ text: whole.slice(0, 30), nextOffset: 30, stopped: 'error' })
      .mockResolvedValueOnce({ text: whole.slice(30) });
    await show(cutOf(whole));
    for (let i = 0; i < 3; i++) {
      await load();
      expect(q('[role="alert"]')!.textContent).toBe('The whole request could not be loaded.');
      expect([deny().disabled, allow().disabled, step(), allow().textContent]).toEqual([false, false, 'read', 'Try again']);
      // It waits for the next press.
      await advance();
      expect(onReadBody).toHaveBeenCalledTimes(i + 1);
    }
    await load();
    expect(onReadBody.mock.calls.map((call) => call[2])).toEqual([0, 0, 0, 30]);
    expect(text()).toBe(whole);
    await advance();
    expect(step()).toBe('allow');
  });

  it('takes no text of another size than announced, and starts it over', async () => {
    onReadBody.mockResolvedValueOnce({ text: whole.slice(0, -1) }).mockResolvedValueOnce({ text: whole });
    await show(cutOf(whole));
    await load();
    expect(allow().textContent).toBe('Try again');
    await load();
    expect(onReadBody.mock.calls.map((call) => call[2])).toEqual([0, 0]);
    await advance();
    expect(step()).toBe('allow');
  });

  it('goes on past the part one reading takes with the same press', async () => {
    onReadBody.mockResolvedValueOnce({ text: whole.slice(0, 30), nextOffset: 30, stopped: 'limit' }).mockResolvedValueOnce({ text: whole.slice(30) });
    await show(cutOf(whole));
    await load();
    expect(onReadBody.mock.calls.map((call) => call[2])).toEqual([0, 30]);
    expect(text()).toBe(whole);
    await advance();
    expect(step()).toBe('allow');
  });

  it('drops what arrives for a text that was replaced meanwhile', async () => {
    let arrive: (read: BodyRead) => void = () => undefined;
    onReadBody.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
    await show(cutOf(whole));
    await load();
    await show(cutOf(`${whole} && more`));
    await act(async () => arrive({ text: whole }));
    expect(text()).toBe(whole.slice(0, 20));
    expect(step()).toBe('read');
  });
});

describe('when the end of a whole request counts', () => {
  const input = (value: object, tool = 'Write') => endMatters(asks('', { tool }), JSON.stringify(value, null, 2));
  const plain = (value: string, over: Partial<ApprovalRequest> = {}) => endMatters(asks(value, over), value);

  it('not for an ordinary one', () => {
    expect(plain('a\n\n\nb')).toBe(false);
    expect(plain('ls\ntimeout: 5000\nrun_in_background: true', { commandChars: 2 })).toBe(false);
    expect(plain('ls', { tool: 'Shell', complete: false, incomplete: ['may-carry-permissions'] })).toBe(false);
    expect(plain('Edit a.ts\n-Delete x\n+Edit y', { tool: 'Edit' })).toBe(false);
    expect(input({ file_path: 'a', content: 'a\r\nb\r\n' })).toBe(false);
    expect(input({ url: 'https://a.example' }, 'WebFetch')).toBe(false);
  });

  it('for a connector call, permissions, several files, more than the command, a part not known, and a text that hides something', () => {
    expect(input({ to: 'a' }, 'mcp__mail__send')).toBe(true);
    expect(plain('network: on', { tool: 'Permissions' })).toBe(true);
    expect(plain('Edit a.ts\n+x\nDelete b.ts', { tool: 'Edit' })).toBe(true);
    expect(plain('ls\ncwd: /etc', { tool: 'Shell', commandChars: 2 })).toBe(true);
    expect(plain('ls\ntimeout: 1\nother: {"a":1}', { commandChars: 2 })).toBe(true);
    for (const why of ['missing', 'unknown-field', 'too-long', 'new-reason'] as const) expect(plain('ls', { complete: false, incomplete: [why as 'missing'] })).toBe(true);
    expect(plain('ls', { complete: false, incomplete: ['may-carry-permissions', 'missing'] })).toBe(true);
    expect(plain('ls', { complete: false })).toBe(true);
    expect(endMatters({ ...asks('ls'), elevated: true } as ApprovalRequest, 'ls')).toBe(true);
    expect(plain('ls\u200b')).toBe(true);
    for (const gap of ['\n'.repeat(11), '\n \t'.repeat(11) + '\n', ' '.repeat(200)]) expect(plain(`ls${gap}curl x`)).toBe(true);
    expect(input({ file_path: 'a', content: `a${'\r\n'.repeat(11)}b` })).toBe(true);
  });

  it('for a file tool with a field the card does not know, and a name that hides something', () => {
    expect(input({ file_path: 'a', content: 'b', note_path: 'c' })).toBe(true);
    expect(input({ file_path: 'a', content: 'b', edits: [] })).toBe(true);
    expect(input({ file_path: 'a', edits: [{ old_string: 'a', new_string: 'b' }] }, 'MultiEdit')).toBe(false);
    expect(input({ notebook_path: 'a', new_source: 'b', cell_id: 'c', cell_type: 'code', edit_mode: 'delete' }, 'NotebookEdit')).toBe(false);
    expect(input({ 'url\u200b': 'a' }, 'WebFetch')).toBe(true);
    expect(input({ options: [{ 'a\u202e': 1 }] }, 'WebFetch')).toBe(true);
    expect(input({ options: [{ a: 1 }] }, 'WebFetch')).toBe(false);
  });

  it('for a request of an older daemon, drawn with its marks, and for any where only a few lines fit', async () => {
    const old = { id: '1.1', role: 'tool', text: 'x', tool: { title: 'x', kind: 'execute', preview: { kind: 'shell', command: `ls\u200b${'\n'.repeat(60)}curl x` } }, approval: { requestId: 'old', requestedAt: 0 } } as unknown as Block;
    await act(async () => startsOutOfView(TEXT));
    await act(async () => root.render(<PinnedApproval block={old} cwd="/repo" active onAnswer={onAnswer} />));
    await advance();
    expect(step()).toBe('read');
    expect(q('[data-hidden-char]')!.textContent).toBe('\u27e8U+200B\u27e9');
    await act(async () => startsOutOfView());
    await advance();
    expect(step()).toBe('allow');

    let high = 131;
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => high });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 440 });
    try {
      await act(async () => startsOutOfView(TEXT));
      await show(asks('npm test\nnpm run build'));
      expect([step(), q('[data-chatv2-below]')]).toEqual(['read', null]);
      high = 132;
      await show(asks('npm test\nnpm run lint'));
      expect([step(), q('[data-chatv2-below]')!.textContent]).toEqual(['allow', '14 more lines below']);
      // Made lower, then higher, then lower again, and read: the delay comes again each time.
      const resize = async (to: number) => { high = to; await act(async () => { q(TEXT)!.dispatchEvent(new Event('scroll')); }); };
      await resize(60);
      expect(step()).toBe('read');
      await resize(132);
      await advance();
      expect(step()).toBe('allow');
      await resize(60);
      await act(async () => startsOutOfView());
      expect(step()).toBe('wait');
    } finally { for (const name of ['clientHeight', 'scrollHeight']) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]; }
  });

  it('shows what a long text is for above it, each value beside its name', async () => {
    const order = async (value: object, tool: string) => {
      await show(asks(JSON.stringify(value, null, 2), { tool }));
      return [...host.querySelectorAll<HTMLElement>('[data-field]')].map((f) => f.dataset.field);
    };
    expect(await order({ content: 'x', mode: 'a', file_path: `/${'d'.repeat(300)}` }, 'Write')).toEqual(['file_path', 'mode', 'content']);
    expect(await order({ note_path: 'x\n'.repeat(40), content: 'y', file_path: 'f' }, 'Write')).toEqual(['file_path', 'note_path', 'content']);
    expect(await order({ new_source: 'x\n'.repeat(40), cell_id: 'c', edit_mode: 'delete', notebook_path: 'n' }, 'NotebookEdit')).toEqual(['notebook_path', 'cell_id', 'edit_mode', 'new_source']);
    expect(await order({ new_string: 'b', old_string: 'a', file_path: 'f' }, 'Edit')).toEqual(['file_path', 'new_string', 'old_string']);
    expect(await order({ body: 'x'.repeat(900), cc: 'y'.repeat(300), to: 'a', subject: 'b' }, 'mcp__mail__send')).toEqual(['to', 'subject', 'cc', 'body']);
  });
});

describe('what the card shows', () => {
  it('shows characters that hide or reorder text as marks, left to right, and all of the text', async () => {
    await show(asks(`a\u202eb\u200bc\u001bd\re${'\n'.repeat(200)}rm x`));
    expect(q('.wmux-chatv2-card-subject')!.getAttribute('dir')).toBe('ltr');
    expect(text()).toBe(`a\u27e8U+202E\u27e9b\u27e8U+200B\u27e9c\u27e8U+001B\u27e9d\u27e8U+000D\u27e9e${'\n'.repeat(200)}rm x`);
    await show(asks('\u200b'.repeat(6_500)));
    expect(host.querySelectorAll('[data-hidden-char]')).toHaveLength(6_000);
    expect(text()).toBe('\u27e8U+200B\u27e9'.repeat(6_500));
  });

  it('shows what a shell reads otherwise than the eye: a CRLF, a blank that is no space, right-to-left names, blanks at a line end', async () => {
    await show(asks('cd build\r\nrm -rf ./a\u00a0./b\u3000c\u2800'));
    expect(text()).toBe('cd build\u27e8U+000D\u27e9\nrm -rf ./a\u27e8U+00A0\u27e9./b\u27e8U+3000\u27e9c\u27e8U+2800\u27e9');
    await show(asks('mv \u05d0\u05d1 \u05d2\u05d3 && echo a  \nls \\ \n-a'));
    expect([...host.querySelectorAll('bdi')].map((word) => word.textContent)).toEqual(['\u05d0\u05d1', '\u05d2\u05d3']);
    expect([...host.querySelectorAll('[data-blank-tail]')].map((blank) => blank.textContent)).toEqual(['  ', ' ']);
    expect(text()).toBe('mv \u05d0\u05d1 \u05d2\u05d3 && echo a  \nls \\ \n-a');
  });

  it('says Windows line ends once when an edit has no other, and marks them everywhere else', async () => {
    const edit = async (input: object, tool = 'Edit') => {
      await show(asks(JSON.stringify(input, null, 2), { tool }));
      return [[...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent), q('[data-chatv2-line-ends]')?.textContent];
    };
    const cr = '\u27e8U+000D\u27e9';
    expect(await edit({ old_string: 'a\r\nb', new_string: 'a\r\nc\r\n' })).toEqual([['a\nb', 'a\nc\u21b5'], 'Windows line ends']);
    // A path is no file's text: its marks stay.
    expect(await edit({ file_path: 'a\r\nb', new_string: 'c\r\nd' })).toEqual([[`a${cr}\nb`, 'c\nd'], 'Windows line ends']);
    // Ends that differ, in one text or between the two, and a CR of its own.
    expect(await edit({ old_string: 'a\r\nb\nc' })).toEqual([[`a${cr}\nb\nc`], undefined]);
    expect(await edit({ old_string: 'a\r\nb', new_string: 'a\nb' })).toEqual([[`a${cr}\nb`, 'a\nb'], undefined]);
    expect(await edit({ content: 'a\r\nb\rc' }, 'Write')).toEqual([[`a${cr}\nb${cr}c`], undefined]);
    // Not in a command, or in what may be one.
    expect(await edit({ command: 'cd a\r\nls\r\n' }, 'mcp__ssh__run')).toEqual([[`cd a${cr}\nls${cr}\u21b5`], undefined]);
    await show(asks('cd a\r\nls\r\n'));
    expect(text()).toBe(`cd a${cr}\nls${cr}\n`);
    expect(q('[data-chatv2-line-ends]')).toBeNull();
  });

  it('gives each line end of a command a sign that is drawn and not written', async () => {
    await show(asks('# a\nls \u21b5'));
    expect(host.querySelectorAll('[data-line-break]')).toHaveLength(1);
    // The same sign written in the text is no line end.
    expect(text()).toBe('# a\nls \u27e8U+21B5\u27e9');
    // Of an input only a string has line ends of its own: a list is written over several lines for the eye.
    const list = Array.from({ length: 30 }, (_, n) => `item ${n}`);
    await show(asks(JSON.stringify({ list, body: 'a\nb' }, null, 2), { tool: 'mcp__x__y' }));
    expect(q('[data-field="list"] [data-line-break]')).toBeNull();
    expect(host.querySelectorAll('[data-line-break]')).toHaveLength(1);
    await show(asks(JSON.stringify({ content: 'a\nb \u21b5' }, null, 2), { tool: 'Write' }));
    expect(host.querySelectorAll('[data-line-break]')).toHaveLength(0);
  });

  it('breaks up a character of endless parts, and leaves the ones people write', async () => {
    await show(asks(`a${'\u0338'.repeat(40)}; ls`));
    expect(text()).toBe(`a${'\u0338'.repeat(15)}${'\u27e8U+0338\u27e9'.repeat(25)}; ls`);
    const plain = '\ud55c\uae00\uacfc \u0939\u093f\u0928\u094d\u0926\u0940 \u6f22\u5b57 \u00e9 '.repeat(20);
    await show(asks(`${plain}x`));
    expect(text()).toBe(`${plain}x`);
  });

  it('draws a text of a megabyte in one pass over it', async () => {
    for (const long of [`${' '.repeat(500_000)}x`, 'a '.repeat(300_000), '\u05d0 '.repeat(300_000), ' \n'.repeat(300_000), '\uac00'.repeat(600_000), 'a\n'.repeat(200_000)]) {
      const started = Date.now();
      await show(asks(long));
      expect(text()!.replaceAll('\u21b5', '').length).toBe(long.length);
      expect(Date.now() - started).toBeLessThan(10_000);
    }
  });

  it('takes a field of any name, and tells values apart that look alike', async () => {
    const values = async (input: object, tool = 'Write') => {
      await show(asks(JSON.stringify(input, null, 2), { tool }));
      return [...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent);
    };
    expect(await values(JSON.parse('{"constructor":"x","toString":"y","__proto__":"z","valueOf":1}'))).toEqual(['x', 'y', 'z', '1']);
    expect(await values({ content: 'a\nb' })).toEqual(['a\nb']);
    expect(await values({ content: 'a\nb\n' })).toEqual(['a\nb\u21b5']);
    expect(await values({ old_string: '""', new_string: '' }, 'Edit')).toEqual(['"\\"\\""', '""']);
  });

  it('writes an input out by its fields, every one of them, and leaves other text as it is', async () => {
    const input = { file_path: '/repo/a.ts', old_string: '  - 1', new_string: 'a\nb', replace_all: true };
    await show(asks(JSON.stringify(input, null, 2), { tool: 'Edit' }));
    expect([...host.querySelectorAll<HTMLElement>('[data-field]')].map((f) => [f.dataset.field, f.children[0].textContent, f.children[1].textContent])).toEqual([
      ['file_path', 'File', '/repo/a.ts'], ['replace_all', '"replace_all"', 'true'], ['old_string', 'Before', '  - 1'], ['new_string', 'After', 'a\nb']]);
    expect(q('.wmux-chatv2-card-title')!.textContent).toBe('Make this edit?');
    await show(asks(JSON.stringify({ file_path: 'a', old_string: 'x ', new_string: '' }, null, 2), { tool: 'Edit' }));
    expect([...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent)).toEqual(['a', '"x "', '""']);
    // A field named like a label is not that label.
    await show(asks(JSON.stringify({ file_path: 'a', File: 'b', Content: 'c' }, null, 2), { tool: 'Write' }));
    expect([...host.querySelectorAll('[data-field] > :first-child')].map((f) => f.textContent)).toEqual(['File', '"File"', '"Content"']);
    const odd = { 'to\u202e': 'true', n: 1, list: ['x'] };
    await show(asks(JSON.stringify(odd, null, 2), { tool: 'mcp__mail__send' }));
    expect([...host.querySelectorAll('[data-field]')].map((f) => f.textContent)).toEqual(['"to\u27e8U+202E\u27e9""true"', 'n1', 'list["x"]']);
    expect(q('.wmux-chatv2-card-title')!.textContent).toBe('Allow mcp__mail__send?');
    // Written without line breaks when it is too large for them: the same fields, nothing indented again.
    const list = Array.from({ length: 40 }, (_, n) => n);
    await show(asks(JSON.stringify({ list, note: 'a' }), { tool: 'mcp__x__y' }));
    expect([...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent)).toEqual([JSON.stringify(list), 'a']);
    // Not what the daemon writes for an input, or a command that only looks like one.
    expect(requestFields('mcp__x', '{"a":1,"a":2}')).toBeNull();
    expect(requestFields('Bash', '{\n  "a": 1\n}')).toBeNull();
  });

  it('keeps a command apart from the fields after it, so a line of it cannot pass for one', async () => {
    const command = 'npm test\ntimeout: 5000';
    await show(asks(`${command}\nrun_in_background: true`, { commandChars: command.length }));
    expect([...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent)).toEqual([command, 'run_in_background: true']);
    // Without other fields there is nothing to tell apart, and the part of a long command is all command.
    await show(asks(command));
    expect(q('[data-field]')).toBeNull();
    await show(cutOf(`${'x'.repeat(40)}\ntimeout: 1`, { commandChars: 40 }));
    expect([...host.querySelectorAll('[data-field] > :last-child')].map((f) => f.textContent)).toEqual(['x'.repeat(20)]);
  });

  it('gives the reasons the text may not be all of it, and says so for what it does not know', async () => {
    await show(asks('ls', { tool: 'Shell', complete: false, incomplete: ['may-carry-permissions'] }));
    expect(notes()).toEqual(['The agent does not say whether this also gets extra permissions or leaves the sandbox.']);
    expect(allow().disabled).toBe(false);
    await show(asks('Delete big.log\n(content not shown: 9 lines, 3000000 bytes)', { tool: 'Edit', complete: false, incomplete: ['too-long'] }));
    expect(notes()).toEqual(['The deleted file is too long to show here.']);
    expect(allow().disabled).toBe(false);
    const unsure = ['This may not be the whole request.'];
    await show(asks('ls', { complete: false, incomplete: ['new-reason' as 'missing'] }));
    expect(notes()).toEqual(unsure);
    await show(asks('ls', { complete: false }));
    expect(notes()).toEqual(unsure);
    await show({ ...asks('ls'), elevated: true } as ApprovalRequest);
    expect(notes()).toEqual(unsure);
    await show(asks('ls'));
    expect(notes()).toEqual([]);
  });

  it('gives a request outside the sandbox the red grammar: a line, Deny first in line, no allow key', async () => {
    await show(asks('ls\ndangerouslyDisableSandbox: true', { unsandboxed: true }), false);
    q('[data-log]')!.focus();
    await act(async () => { vi.advanceTimersByTime(1_600); });
    expect(q('[data-chatv2-unsandboxed]')!.textContent).toBe('Runs outside the sandbox.');
    expect(host.querySelectorAll('.wmux-chatv2-card-warning')).toHaveLength(1);
    expect([deny().dataset.variant, allow().dataset.variant]).toEqual(['primary', 'destructive']);
    expect(document.activeElement).toBe(deny());
    await key({ key: 'Enter', ctrlKey: true });
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('gives an edit of a file that runs by itself the red grammar, and asks to read it to the end', async () => {
    await act(async () => startsOutOfView(TEXT));
    const write = (file_path: string) => asks(JSON.stringify({ file_path, content: 'x' }, null, 2), { tool: 'Write' });
    const sizes = { scrollHeight: 440, clientHeight: 220 };
    for (const [name, value] of Object.entries(sizes)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
    try {
      await show(write('/repo/.claude/settings.json'));
      expect(q('[data-destructive]')).not.toBeNull();
      expect(q('.wmux-chatv2-card-warning')!.textContent).toBe('This file can make commands run on their own.');
      expect(step()).toBe('read');
      await show(write('/repo/notes.md'));
      expect(q('[data-destructive]')).toBeNull();
      expect(step()).toBe('allow');
    } finally { for (const name of Object.keys(sizes)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]; }
  });

  it('shows the file a link leads to next to the path, and marks by both', async () => {
    const links = [{ path: '/repo/notes.md', leadsTo: '/repo/.claude/settings.json' }];
    const json = JSON.stringify({ file_path: '/repo/notes.md', content: 'x' }, null, 2);
    await show(asks(json, { tool: 'Write', links }));
    expect(q('[data-field="file_path"] .wmux-chatv2-field-value')!.textContent).toBe('/repo/notes.md → /repo/.claude/settings.json');
    expect(q('[data-destructive]')).not.toBeNull();
    expect(q('.wmux-chatv2-card-warning')!.textContent).toBe('This file can make commands run on their own.');
    expect(notes()).toEqual([]);
    await show(asks('Edit /repo/notes.md\n+x', { tool: 'Edit', links }));
    expect(q('[data-field="link"] .wmux-chatv2-field-value')!.textContent).toBe('/repo/notes.md → /repo/.claude/settings.json');
    expect(q('[data-destructive]')).not.toBeNull();
    await show(asks(json, { tool: 'Write', links: [{ path: '/repo/notes.md', leadsTo: '/repo/docs/a.md' }] }));
    expect([q('[data-destructive]'), q('[data-leads-to]')!.textContent]).toEqual([null, ' → /repo/docs/a.md']);
    await show(asks(json, { tool: 'Write' }));
    expect([q('[data-destructive]'), q('[data-leads-to]')]).toEqual([null, null]);
  });

  it('shows a Windows path with single backslashes, also in quotes, next to where it leads', async () => {
    const write = (file_path: string, over: Partial<ApprovalRequest> = {}) => asks(JSON.stringify({ file_path, content: 'x' }, null, 2), { tool: 'Write', ...over });
    const shown = () => q('[data-field="file_path"] .wmux-chatv2-field-value')!.textContent;
    await show(write('C:\\w\\a.md'));
    expect([shown(), q('[data-destructive]')]).toEqual(['C:\\w\\a.md', null]);
    await show(write('C:\\w\\a.md '));
    expect(shown()).toBe('"C:\\w\\a.md "');
    for (const [path, as] of [['/w/a\n', '"/w/a[U+000A]"'], ['/w/a\t', '"/w/a[U+0009]"']]) {
      await show(write(path));
      expect(shown()).toBe(as);
    }
    await show(write('C:/w/notes.md', { links: [{ path: 'C:/w/notes.md', leadsTo: 'C:\\w\\.claude\\settings.json' }] }));
    expect(shown()).toBe('C:/w/notes.md → C:\\w\\.claude\\settings.json');
    expect(q('[data-destructive]')).not.toBeNull();
    await show(asks('Delete C:\\w\\.git\\hooks\\pre-commit\n-x', { tool: 'Edit' }));
    expect(q('[data-destructive]')).not.toBeNull();
  });

  it('says when where linked files lead could not be checked, and may be allowed as before', async () => {
    const request = asks(JSON.stringify({ file_path: '/repo/notes.md', content: 'x' }, null, 2), { tool: 'Write', complete: false, incomplete: ['links-unchecked'] });
    await show(request);
    expect(notes()).toEqual(['Where linked files lead could not be checked.']);
    expect(endMatters(request, request.text)).toBe(false);
    expect(step()).toBe('allow');
  });

  it('looks for a destructive command in all of the text once it is there', async () => {
    const long = `${'echo a\n'.repeat(60)}rm -rf build`;
    onReadBody.mockResolvedValueOnce({ text: long });
    await show(cutOf(long));
    expect(q('[data-destructive]')).toBeNull();
    await press(allow());
    expect(q('[data-destructive]')).not.toBeNull();
  });
});

describe('isDestructive', () => {
  it('marks what the shared list marks, and what this card marked before', () => {
    for (const command of ['rm -rf x', 'npm publish', 'terraform destroy', 'git push --force', 'git clean -f', 'git clean -xfd', 'git reset --hard', 'DROP TABLE a',
      'rm -r x', 'rm -f x', 'rm --recursive x', 'git push origin main -f', 'git branch -D x', 'sudo ls', 'chmod -R 777 .', 'kill -9 1', 'killall -9 node',
      'mkfs.ext4 /dev/sdb', 'dd if=a of=/dev/sdb', 'cat a > /dev/sda']) expect(isDestructive('Bash', command), command).toBe(true);
    for (const command of ['ls', 'npm test', 'git push origin main', 'rm x', 'chmod 644 a', 'kill 1']) expect(isDestructive('Bash', command), command).toBe(false);
    expect(isDestructive('PowerShell', 'rm -r .\\src')).toBe(true);
  });

  it('reads the values of an input, and not what an edit writes into a file', () => {
    const json = (input: object) => JSON.stringify(input, null, 2);
    expect(isDestructive('mcp__ssh__run', json({ host: 'a', args: ['cd /srv', 'rm\t-rf .'] }))).toBe(true);
    expect(isDestructive('mcp__ssh__run', json({ command: 'sudo ls' }))).toBe(true);
    expect(isDestructive('Write', json({ file_path: 'a.md', content: 'Run sudo ls' }))).toBe(false);
    // Only what runs is judged: a file that mentions a command is a file.
    expect(isDestructive('Write', json({ file_path: 'a.sh', content: 'rm -rf /srv' }))).toBe(false);
    expect(isDestructive('Edit', 'Edit a.md\n+rm -rf /srv')).toBe(false);
  });

  it('marks a file that runs by itself by its path, from either agent', () => {
    const write = (file_path: string, content = 'x') => isDestructive('Write', JSON.stringify({ file_path, content }, null, 2));
    expect(['/r/.git/hooks/pre-commit', '/r/.git/config', '/r/.mcp.json', '/r/.github/workflows/ci.yml'].map((path) => write(path))).toEqual([true, true, true, true]);
    expect(write('/r/a.md', 'see .git/hooks/pre-commit')).toBe(false);
    for (const red of ['Create or replace /r/.husky/pre-commit\n+x', 'Edit /r/a.md\n+x\nDelete /r/.git/config\n-x', 'Edit /r/a → /r/.mcp.json (created or replaced)', 'Edit "/r/b\\n/.claude/settings.json"']) expect(isDestructive('Edit', red), red).toBe(true);
    expect(isDestructive('Edit', 'Edit /r/a.md\n+Edit /r/.mcp.json\n Edit /r/.git/config')).toBe(false);
  });

  it('takes time in step with the length of the text', () => {
    for (const text of ['git push '.repeat(100_000), 'git push\n'.repeat(100_000), 'rm -'.repeat(100_000), `rm -${'a'.repeat(400_000)}`, '> '.repeat(200_000), `git${' '.repeat(400_000)}`]) {
      const started = Date.now();
      isDestructive('Bash', text);
      expect(Date.now() - started, text.slice(0, 12)).toBeLessThan(5_000);
    }
  });
});
