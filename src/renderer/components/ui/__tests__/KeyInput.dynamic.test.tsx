// @vitest-environment jsdom
//
// KeyInput: a key of several lines is held exactly as pasted, hidden, and
// never edited in part.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import KeyInput, { keyLines } from '../KeyInput';
import { BOT_SECRET_LIMITS } from '../../../../shared/botSecret';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINES = ['-----BEGIN MADE UP-----', 'd2FsbnV0LWdhcmRlbi01OA', '-----END MADE UP-----'];
const t = (k: string, v?: Record<string, string | number>) => (v ? `${k}:${JSON.stringify(v)}` : k);
let host: HTMLDivElement;
let root: Root;
let held = '';
const enter = vi.fn();

function Host({ start }: { start: string }) {
  const [value, setValue] = useState(start);
  held = value;
  return <KeyInput t={t} value={value} onValueChange={setValue} onKeyDown={(e) => { if (e.key === 'Enter') enter(); }} />;
}

beforeEach(() => {
  enter.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const field = () => host.querySelector('input') as HTMLInputElement;
const mount = (start = '') => act(() => root.render(<Host start={start} />));
/** Whether the component took the text itself. */
const give = (type: 'paste' | 'drop', text: string): boolean => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, { [type === 'paste' ? 'clipboardData' : 'dataTransfer']: { getData: () => text } });
  act(() => { field().dispatchEvent(e); });
  return e.defaultPrevented;
};
const press = (key: string) => act(() => { field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });

describe('KeyInput', () => {
  it.each(['paste', 'drop'] as const)('holds a key of several lines exactly as it came by %s, and shows none of it', (way) => {
    for (const text of [LINES.join('\n'), `${LINES.join('\n')}\n`, `${LINES.join('\r\n')}\r\n`]) {
      mount();
      expect(give(way, text)).toBe(true);
      expect(held).toBe(text);
      expect(field().type).toBe('password');
      expect(field().readOnly).toBe(true);
      expect(host.querySelector('[data-key-lines]')?.textContent).toBe('botSecret.keyLines:{"lines":3}');
      for (const line of LINES) expect(host.textContent).not.toContain(line);
      act(() => (host.querySelector('[data-key-clear]') as HTMLButtonElement).click());
      expect([held, field().readOnly, document.activeElement === field()]).toEqual(['', false, true]);
    }
  });

  it('leaves one line to the field, also with a break at its end', () => {
    mount();
    expect([give('paste', 'walnut-garden-58'), give('paste', 'walnut-garden-58\n'), held]).toEqual([false, false, '']);
    expect(['', 'a', 'a\n', '\na\r\n'].map(keyLines)).toEqual([0, 0, 0, 0]);
    expect(['a\nb', 'a\r\nb\r\n', 'a\n\nb\n\n'].map(keyLines)).toEqual([2, 2, 4]);
  });

  it('a held key is replaced whole by a paste and emptied whole by Backspace; Enter still reaches the dialog', () => {
    mount(LINES.join('\n'));
    press('Enter');
    expect(enter).toHaveBeenCalledTimes(1);
    expect(give('paste', 'walnut-garden-58\n')).toBe(true);
    expect([held, field().readOnly]).toEqual(['walnut-garden-58', false]);
    give('paste', 'a\nb');
    expect(held).toBe('walnut-garden-58a\nb');
    press('Backspace');
    expect(held).toBe('');
  });

  it('takes no part of a key that is too long, and says so', () => {
    mount();
    expect(give('paste', `a\n${'b'.repeat(BOT_SECRET_LIMITS.VALUE_MAX)}`)).toBe(true);
    expect(held).toBe('');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('botSecret.keyTooLong');
    give('paste', 'a\nb');
    expect([held, host.querySelector('[role="alert"]')]).toEqual(['a\nb', null]);
  });
});
