// @vitest-environment jsdom
import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { HAS_SCROLLBACK_CLASS, attachScrollbarVisibility } from '../scrollbarVisibility';

const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\r\n') + '\r\n';

describe('attachScrollbarVisibility', () => {
  it('marks the container only while the active buffer has scrollback', async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 10, cols: 40 });
    const container = document.createElement('div');
    const detach = attachScrollbarVisibility(term, container);
    const marked = () => container.classList.contains(HAS_SCROLLBACK_CLASS);
    expect(marked()).toBe(false);

    await write(term, lines(20));
    expect(marked()).toBe(true);

    // A full-screen program: the alternate buffer has no scrollback.
    await write(term, '\x1b[?1049h');
    expect(marked()).toBe(false);
    await write(term, '\x1b[?1049l');
    expect(marked()).toBe(true);

    // Clearing the scrollback (what `clear` sends).
    await write(term, '\x1b[H\x1b[2J\x1b[3J');
    expect(marked()).toBe(false);

    // A pane made tall enough to hold every row has nothing to scroll.
    await write(term, lines(8));
    expect(marked()).toBe(false);
    term.resize(40, 6);
    expect(marked()).toBe(true);
    term.resize(40, 40);
    expect(marked()).toBe(false);

    term.resize(40, 10);
    await write(term, lines(20));
    expect(marked()).toBe(true);
    detach();
    expect(marked()).toBe(false);
    await write(term, lines(20));
    expect(marked()).toBe(false);
    term.dispose();
  });

  it('picks up a pane that already has scrollback when it attaches', async () => {
    const term = new Terminal({ allowProposedApi: true, rows: 10, cols: 40 });
    await write(term, lines(20));
    const container = document.createElement('div');
    const detach = attachScrollbarVisibility(term, container);
    expect(container.classList.contains(HAS_SCROLLBACK_CLASS)).toBe(true);
    detach();
    term.dispose();
  });
});
