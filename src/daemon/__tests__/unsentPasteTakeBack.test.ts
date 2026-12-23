// Text wmux pasted and did not submit is taken back from the box, all of it,
// or the pane stays held. The box here is drawn as Claude Code draws it: text
// wrapped between two rules, and Ctrl+U deletes one visual row (#1699).
import { beforeEach, describe, expect, it } from 'vitest';
import { UnsentPasteHolds, deliverUnderHold } from '../unsentPasteHold';
import { frameShowsPaste, type DeliveryFrame } from '../deliveryComposer';
import type { DeliveryCheck, DeliveryPresence } from '../../shared/deliveryPresence';

const NUDGE = '[wmux] new A2A task 7d617dd6 from wmux.w243-16_claude_ — title: "Next_ text wmux could not send stays in the input box" — a2a_task_query task_id:task-7d617dd6-dd1c-4019-8916-f30a7e8ade7f';

/** A pane with Claude's input box at `cols` columns. */
class Box {
  text = '';
  keys = 0;
  hidden = false;
  overlay: string[] | null = null;
  /** The collapsed form Claude draws for a long paste. */
  collapsed: string | null = null;
  constructor(readonly cols: number) {}
  private lines(): string[] {
    const width = this.cols - 4;
    const shown = this.collapsed ?? this.text;
    const out: string[] = [];
    for (let at = 0; at < shown.length; at += width) out.push(shown.slice(at, at + width));
    return out;
  }
  rows(): number { return this.lines().length; }
  frame(): DeliveryFrame | null {
    if (this.hidden) return null;
    if (this.overlay) return { rows: this.overlay, cursorRow: this.overlay.length - 1 };
    const rule = '─'.repeat(this.cols);
    const lines = this.lines();
    const rows = ['⏺ Done.', '', rule, `❯\u00a0${lines[0] ?? ''}`, ...lines.slice(1).map((l) => `  ${l}`), rule, '  ? for shortcuts'];
    return { rows, cursorRow: 3 + Math.max(0, lines.length - 1) };
  }
  paste(text: string): void { this.text += text; this.keys++; }
  type(text: string): void { this.text += text; this.keys++; }
  ctrlU(): boolean {
    const kept = this.lines().slice(0, -1).join('');
    if (this.collapsed !== null) { this.collapsed = kept || null; if (!kept) this.text = ''; } else this.text = kept;
    this.keys++;
    return true;
  }
  presence = async (check: DeliveryCheck): Promise<DeliveryPresence> => {
    const pasteShown = check.phase === 'enter' && check.shownProbe
      ? frameShowsPaste(this.frame(), { probe: check.shownProbe, lines: check.shownLines, chars: check.shownChars, text: check.shownText }) : undefined;
    return pasteShown === false || this.overlay || this.hidden
      ? { tier: 'none', reason: 'composer-busy', pasteShown: pasteShown ?? false }
      : { tier: 'process', slug: 'claude', input: 'full', bracketedPaste: true, ...(pasteShown !== undefined ? { pasteShown } : {}) };
  };
}

let turnAt: number | undefined;
let clock: number;
let logs: string[];
beforeEach(() => { turnAt = undefined; clock = 1_000_000; logs = []; });
const holdsFor = (box: Box): UnsentPasteHolds => new UnsentPasteHolds({
  keyRevision: () => box.keys, promptSubmittedAt: () => turnAt, agentPid: () => 1, now: () => clock, log: (l) => logs.push(l),
  box: { frame: async () => box.frame(), presence: (_id, check) => box.presence(check), eraseLine: () => box.ctrlU(), sleep: async (ms) => { clock += ms; } },
});

describe('a paste taken back right after its refused Enter', () => {
  it('a nudge drawn on 4 rows leaves nothing behind when it counts as taken back', async () => {
    const box = new Box(60);
    const holds = holdsFor(box);
    const result = await deliverUnderHold({
      holds, sessionId: 'p', writer: 'caller nudge', text: NUDGE,
      deliver: async (onWrite) => { box.paste(NUDGE); holds.wrote('p'); onWrite('paste'); expect(box.rows()).toBe(4); return 'error' as const; },
      presence: box.presence, eraseLine: () => box.ctrlU(), log: () => undefined,
    });
    expect(result).toBe('busy');
    expect({ left: box.text, held: holds.held('p') }).toEqual({ left: '', held: false });
  });
});

describe('takeBack: the screen by the time it is asked', () => {
  const asked = async (set: (box: Box) => void) => {
    const box = new Box(60);
    const holds = holdsFor(box);
    box.paste(NUDGE);
    holds.wrote('p');
    set(box);
    const keys = box.keys;
    const result = await holds.takeBack('p', 'main delivery', NUDGE);
    return { result, typed: box.keys - keys, held: holds.held('p') };
  };

  it('unreadable, or under a dialog: held, nothing typed', async () => {
    expect(await asked((box) => { box.hidden = true; })).toEqual({ result: 'left', typed: 0, held: true });
    expect(await asked((box) => { box.overlay = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel']; })).toEqual({ result: 'left', typed: 0, held: true });
  });

  it('on a shell line: not its to erase, and nothing is held', async () => {
    expect(await asked((box) => { box.overlay = [`$ ${NUDGE}`]; })).toEqual({ result: 'no-box', typed: 0, held: false });
  });

  it('an agent that draws slowly does not keep the caller waiting for long', async () => {
    const box = new Box(12);
    const holds = holdsFor(box);
    box.paste(NUDGE);
    holds.wrote('p');
    const frame = box.frame.bind(box);
    box.frame = () => { clock += 1_000; return frame(); };
    const from = clock;
    expect(await holds.takeBack('p', 'main delivery', NUDGE)).toBe('left');
    expect(clock - from).toBeLessThan(10_000);
    expect(holds.held('p')).toBe(true);
  });
});

describe('a delivery that meets the hold', () => {
  /** wmux's nudge left in the box, then a second later whatever the test does. */
  const left = (cols = 120, text = NUDGE): { box: Box; holds: UnsentPasteHolds } => {
    const box = new Box(cols);
    const holds = holdsFor(box);
    box.paste(text);
    holds.wrote('p');
    holds.record('p', 'main delivery', text);
    clock += 1_000;
    return { box, holds };
  };
  /** What the pane holds after `free`, which must have typed nothing. */
  const untouched = async (box: Box, holds: UnsentPasteHolds): Promise<void> => {
    const before = { text: box.text, collapsed: box.collapsed, keys: box.keys };
    expect(await holds.free('p')).toBe(false);
    expect({ text: box.text, collapsed: box.collapsed, keys: box.keys }).toEqual(before);
  };

  it('a turn a background event started does not clear it while the box still shows the text', () => {
    const { holds } = left();
    turnAt = clock;
    expect(holds.held('p')).toBe(true);
  });

  it('takes the text back when the box shows exactly it, and the delivery then goes in', async () => {
    const { box, holds } = left();
    turnAt = clock;
    const typed: string[] = [];
    const result = await deliverUnderHold({
      holds, sessionId: 'p', writer: 'scheduled prompt', text: 'second',
      deliver: async (onWrite) => { typed.push(`${box.text}|second`); onWrite('paste'); onWrite('submit'); return 'sent' as const; },
      presence: box.presence, eraseLine: () => box.ctrlU(), log: () => undefined,
    });
    expect(result).toBe('sent');
    expect(typed).toEqual(['|second']);
    expect(holds.held('p')).toBe(false);
    // The text itself is never logged.
    expect(logs.join('\n')).not.toContain('7d617dd6');
  });

  it.each([60, 30, 12])('erases every row of a box %i columns wide', async (cols) => {
    const { box, holds } = left(cols);
    expect(box.rows()).toBeGreaterThan(3);
    expect(await holds.free('p')).toBe(true);
    expect(box.text).toBe('');
  });

  it('erases a collapsed paste, of more than one line too, on one row or wrapped', async () => {
    const envelope = Array.from({ length: 11 }, (_, i) => `line ${i}`).join('\n');
    for (const cols of [120, 24]) {
      const { box, holds } = left(cols, envelope);
      box.collapsed = '[Pasted text #1 +10 lines]';
      expect(await holds.free('p')).toBe(true);
      expect(box.collapsed).toBeNull();
    }
  });

  it('types nothing when the box is not provably only its own text', async () => {
    // One character more, with no key counted for it.
    const extra = left();
    extra.box.text += 'x';
    await untouched(extra.box, extra.holds);
    // A dialog or picker on top.
    const dialog = left();
    dialog.box.overlay = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'];
    turnAt = clock;
    await untouched(dialog.box, dialog.holds);
    // A paste that says it is another one.
    const other = left();
    other.box.collapsed = '[Pasted text #1 +400 lines]';
    await untouched(other.box, other.holds);
    expect([extra, dialog, other].every(({ holds }) => holds.held('p'))).toBe(true);
  });

  it('a key since: the box is the person\'s, never erased', async () => {
    const { box, holds } = left();
    box.type('!');
    expect(await holds.free('p')).toBe(true); // no hold any more; the delivery's own checks refuse the draft
    expect(box.text).toBe(`${NUDGE}!`);
  });

  it('a key typed while it erases stops it at once', async () => {
    const { box, holds } = left(60);
    const erase = box.ctrlU.bind(box);
    let erased = 0;
    box.ctrlU = () => { erase(); if (++erased === 1) queueMicrotask(() => box.type('my words')); return true; };
    expect(await holds.free('p')).toBe(false);
    expect(erased).toBe(1);
    expect(box.text.endsWith('my words')).toBe(true);
  });

  it('left while the pane is hidden: the hold outlasts the unreadable time and a turn, and the take-back works after', async () => {
    const { box, holds } = left(60);
    box.hidden = true;
    turnAt = clock;
    await untouched(box, holds);
    clock += 3_600_000;
    await untouched(box, holds);
    expect(holds.held('p')).toBe(true);
    box.hidden = false;
    expect(await holds.free('p')).toBe(true);
    expect(box.text).toBe('');
  });

  it('an erase cut short stays held, and is not tried again on text it no longer knows whole', async () => {
    const { box, holds } = left(60);
    const erase = box.ctrlU.bind(box);
    box.ctrlU = () => { erase(); box.hidden = true; return true; };
    expect(await holds.free('p')).toBe(false);
    box.hidden = false;
    turnAt = clock + 1_000;
    clock += 2_000;
    await untouched(box, holds);
    expect(holds.held('p')).toBe(true);
    // A key, as always, ends it.
    box.type('x');
    expect(holds.held('p')).toBe(false);
  });

  it('an agent that ignores Ctrl+U is not typed at for long', async () => {
    const { box, holds } = left();
    box.ctrlU = () => { box.keys++; return true; };
    const keys = box.keys;
    expect(await holds.free('p')).toBe(false);
    expect(box.keys - keys).toBeLessThanOrEqual(2);
    expect(holds.held('p')).toBe(true);
  });

  it('an empty box clears it only after a turn started, and only when two reads agree', async () => {
    for (const text of [NUDGE, undefined]) {
      turnAt = undefined;
      const { box, holds } = left();
      if (text === undefined) holds.record('p', 'chat send');
      box.text = '';
      await untouched(box, holds);
      turnAt = clock + 1_000;
      clock += 2_000;
      // A frame caught mid-redraw: the text is back in the second read.
      const frame = box.frame.bind(box);
      let reads = 0;
      box.frame = () => { reads++; box.text = reads === 1 ? '' : NUDGE; return frame(); };
      expect(await holds.free('p')).toBe(false);
      expect(holds.held('p')).toBe(true);
      box.frame = frame;
      box.text = '';
      expect(await holds.free('p')).toBe(true);
    }
  });

  it('a record without its text is never erased', async () => {
    const { box, holds } = left();
    holds.record('p', 'chat send');
    turnAt = clock + 1_000;
    clock += 2_000;
    await untouched(box, holds);
    expect(holds.held('p')).toBe(true);
  });
});
