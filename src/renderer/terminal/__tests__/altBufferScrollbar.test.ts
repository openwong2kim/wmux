// @vitest-environment jsdom
import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { ALT_BUFFER_CLASS, attachAltBufferScrollbar } from '../altBufferScrollbar';

const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));

describe('attachAltBufferScrollbar', () => {
  it('marks the container while the alternate buffer is active and clears it on exit and detach', async () => {
    const term = new Terminal({ allowProposedApi: true });
    const container = document.createElement('div');
    const detach = attachAltBufferScrollbar(term, container);
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(false);

    await write(term, '\x1b[?1049h');
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(true);

    await write(term, '\x1b[?1049l');
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(false);

    await write(term, '\x1b[?1049h');
    detach();
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(false);
    await write(term, '\x1b[?1049l\x1b[?1049h');
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(false);
    term.dispose();
  });

  it('picks up a pane that is already on the alternate buffer when it attaches', async () => {
    const term = new Terminal({ allowProposedApi: true });
    await write(term, '\x1b[?1049h');
    const container = document.createElement('div');
    const detach = attachAltBufferScrollbar(term, container);
    expect(container.classList.contains(ALT_BUFFER_CLASS)).toBe(true);
    detach();
    term.dispose();
  });
});
