// @vitest-environment jsdom
// The window the owner reads a skill in: the button waits until each file was
// opened and a bot is ticked, and sends the text and the bots shown.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillWindowDecideResult, SkillWindowView } from '../../../../shared/botSkill';
import { SkillWindow, type SkillWindowPort } from '../SkillWindow';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key);
const A = 'bot-0000000a';
const B = 'bot-0000000b';
const WIN: SkillWindowView = {
  token: 'skw-1', kind: 'proposal', botId: A, name: 'guide', version: '1.1.0', description: 'How to', hash: 'h1', reason: 'Learned it.',
  files: [{ name: 'SKILL.md', content: '# <b>Guide</b>', bytes: 15_000 }, { name: 'steps.md', content: 'One.', bytes: 4 }],
  diff: '- old\n+ new', bots: [{ botId: A, name: 'Ada', has: '1.0.0' }, { botId: B, name: 'Bea', same: true }, { botId: 'bot-0000000c', name: 'Cy' }],
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const q = <E extends HTMLElement = HTMLButtonElement>(s: string) => document.querySelector(s) as E;
const id = (s: string) => q(`[data-testid="${s}"]`);
async function mount(win: SkillWindowView, answer: SkillWindowDecideResult = { ok: true, results: [{ botId: A, ok: true }] }) {
  const port = { windowOpen: vi.fn(async () => ({ ok: true as const, window: win })), windowDecide: vi.fn(async () => answer) } satisfies SkillWindowPort;
  const onClose = vi.fn();
  await act(async () => root.render(<SkillWindow req={{ kind: 'review', id: 'skr-1' }} port={port} t={t} onClose={onClose} />));
  return { port, onClose };
}

describe('SkillWindow', () => {
  it('shows what changes first, one file at a time as plain text, and approves once all were opened', async () => {
    const { port, onClose } = await mount(WIN);
    expect(id('skill-window-text').textContent).toBe('- old\n+ new');
    expect(id('skill-window-approve').disabled).toBe(true);
    act(() => q('[data-skill-window-file="SKILL.md"]').click());
    expect(id('skill-window-text').textContent).toBe('# <b>Guide</b>');
    expect(id('skill-window-left').textContent).toContain('leftOne');
    expect(id('skill-window-approve').disabled).toBe(true);
    act(() => q('[data-skill-window-file="steps.md"]').click());
    expect(id('skill-window-left')).toBeNull();
    // Only its own bot starts ticked, and one that has it cannot be.
    expect(id(`skill-window-bot-${B}`).disabled).toBe(true);
    act(() => id('skill-window-bot-bot-0000000c').click());
    act(() => id(`skill-window-bot-${A}`).click());
    act(() => id('skill-window-bot-bot-0000000c').click());
    expect(id('skill-window-approve').disabled).toBe(true);
    act(() => id(`skill-window-bot-${A}`).click());
    await act(async () => { id('skill-window-approve').click(); id('skill-window-approve').click(); });
    expect(port.windowDecide).toHaveBeenCalledTimes(1);
    expect(port.windowDecide).toHaveBeenCalledWith({ token: 'skw-1', hash: 'h1', botIds: [A] });
    expect(onClose).toHaveBeenCalled();
  });

  it('stays open until the answer is there, and says which waiting proposal a press drops', async () => {
    let answer: (r: SkillWindowDecideResult) => void = () => undefined;
    const { port, onClose } = await mount({ ...WIN, bots: [{ botId: A, name: 'Ada', waits: '1.0.5' }] });
    port.windowDecide.mockImplementation(() => new Promise((r) => { answer = r; }));
    expect(id('skill-window').textContent).toContain('dropsWaiting(1.0.5)');
    act(() => id('skill-window-deny').click());
    expect(id('skill-window-close').disabled).toBe(true);
    act(() => { id('skill-window').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => answer({ ok: true, results: [] }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a text from outside: its lines first, each leading to its place, and approve once every file was read to its end', async () => {
    const heights = { scrollHeight: 900, clientHeight: 300 };
    for (const [k, v] of Object.entries(heights)) Object.defineProperty(HTMLPreElement.prototype, k, { configurable: true, get: () => v });
    const into = vi.fn(() => { id('skill-window-text').scrollTop = 600; });
    HTMLElement.prototype.scrollIntoView = into;
    try {
      const { reason: _reason, diff: _diff, ...rest } = WIN;
      await mount({ ...rest, origin: 'outside', asked: 'Learn this page.', files: [{ name: 'SKILL.md', content: 'One.\nTwo.', bytes: 9 }, { name: 'steps.md', content: 'A.\nB.\nC.', bytes: 8 }], lines: [{ file: 'steps.md', line: 2, kind: 'steers' }], moreLines: 3 });
      expect(id('skill-window-more-lines').textContent).toContain('(3)');
      expect(id('skill-window-asked').textContent).toContain('Learn this page.');
      const toEnd = () => act(() => { const el = id('skill-window-text'); el.scrollTop = 600; el.dispatchEvent(new Event('scroll', { bubbles: true })); });
      // Opened is not read.
      expect(id('skill-window-left').textContent).toContain('leftToRead(2)');
      act(() => q('[data-skill-window-line="steps.md:2"]').click());
      expect(q('[data-line-shown]').textContent).toBe('B.\n');
      expect(into).toHaveBeenCalled();
      expect(document.activeElement).toBe(id('skill-window-text'));
      expect(id('skill-window-left').textContent).toContain('leftToRead(2)');
      // At the end by a jump: not read, until it is read from its start.
      toEnd();
      expect(id('skill-window-left').textContent).toContain('leftToRead(2)');
      act(() => q('[data-skill-window-file="steps.md"]').click());
      toEnd();
      expect(id('skill-window-left').textContent).toContain('leftToRead(1)');
      expect(id('skill-window-approve').disabled).toBe(true);
      act(() => q('[data-skill-window-file="SKILL.md"]').click());
      expect(id('skill-window-approve').disabled).toBe(true);
      toEnd();
      expect(id('skill-window-approve').disabled).toBe(false);
    } finally {
      for (const k of Object.keys(heights)) delete (HTMLPreElement.prototype as unknown as Record<string, unknown>)[k];
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
    }
  });

  it('turns a proposal down unread, and says which bots did not get a skill', async () => {
    const { port } = await mount(WIN);
    await act(async () => id('skill-window-deny').click());
    expect(port.windowDecide).toHaveBeenCalledWith({ token: 'skw-1', hash: 'h1', botIds: [], deny: true });
    act(() => root.render(null));
    const { diff: _diff, reason: _reason, ...rest } = WIN;
    const give = await mount({ ...rest, kind: 'give', origin: 'outside', files: [WIN.files[0]], bots: WIN.bots.slice(1) }, { ok: true, results: [{ botId: 'bot-0000000c', ok: false, error: 'changed' }] });
    expect(id('skill-window-deny')).toBeNull();
    // The bot's words are marked as such, and where the text came from.
    expect(id('skill-window-origin').textContent).toContain('origin.outside');
    expect(id('skill-window').textContent).toContain('says(How to)');
    expect(id('skill-window-approve').disabled).toBe(true);
    act(() => id('skill-window-bot-bot-0000000c').click());
    await act(async () => id('skill-window-approve').click());
    expect(give.onClose).not.toHaveBeenCalled();
    expect(id('skill-window-results').textContent).toContain('notGiven(Cy,changed)');
    expect(id('skill-window-approve')).toBeNull();
  });
});
