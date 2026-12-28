// Text wmux pasted and did not submit is taken back from the box, all of it,
// or the pane stays held. The box here is drawn as Claude Code draws it: text
// wrapped between two rules, and Ctrl+U deletes one visual row (#1699).
import { beforeEach, describe, expect, it } from 'vitest';
import { UnsentBoxWatch } from '../unsentBoxWatch';
import { UnsentPasteHolds, deliverUnderHold } from '../unsentPasteHold';
import { frameShowsPaste, type DeliveryFrame } from '../deliveryComposer';
import { shownOf, type DeliveryCheck, type DeliveryPresence } from '../../shared/deliveryPresence';

const NUDGE = '[wmux] new A2A task 7d617dd6 from wmux.w243-16_claude_ — title: "Next_ text wmux could not send stays in the input box" — a2a_task_query task_id:task-7d617dd6-dd1c-4019-8916-f30a7e8ade7f';

/** A pane with Claude's input box at `cols` columns. */
class Box {
  text = '';
  keys = 0;
  hidden = false;
  overlay: string[] | null = null;
  /** The collapsed form Claude draws for a long paste. */
  collapsed: string | null = null;
  maxRows = 99;
  /** Drawn right above the top rule. */
  above: string[] = [];
  constructor(readonly cols: number) {}
  private lines(): string[] {
    const width = this.cols - 4;
    const shown = this.collapsed ?? this.text;
    if (!shown) return [];
    return shown.split('\n').flatMap((line) => Array.from({ length: Math.max(1, Math.ceil(line.length / width)) }, (_, i) => line.slice(i * width, (i + 1) * width)));
  }
  rows(): number { return this.lines().length; }
  /** Stands for the bytes it printed: they move whenever what it draws changes. */
  private drawn = '';
  private printed = 0;
  output(): number {
    const now = JSON.stringify(this.frame());
    if (now !== this.drawn) { this.drawn = now; this.printed++; }
    return this.printed;
  }
  frame(): DeliveryFrame | null {
    if (this.hidden) return null;
    if (this.overlay) return { rows: this.overlay, cursorRow: this.overlay.length - 1 };
    const rule = '─'.repeat(this.cols);
    // A box with little room scrolls to its end.
    const lines = this.lines().slice(-this.maxRows);
    const rows = ['⏺ Done.', '', ...this.above, rule, `❯\u00a0${lines[0] ?? ''}`, ...lines.slice(1).map((l) => `  ${l}`), rule, '  ? for shortcuts'];
    return { rows, cursorRow: 3 + this.above.length + Math.max(0, lines.length - 1) };
  }
  paste(text: string): void { this.text += text; this.keys++; }
  type(text: string): void { this.text += text; this.keys++; }
  ctrlU(): boolean {
    // One visual row; on an empty line, the line break before it.
    const shown = this.collapsed ?? this.text;
    const last = this.lines().at(-1) ?? '';
    const kept = last ? shown.slice(0, -last.length) : shown.slice(0, -1);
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
    const result = await holds.takeBack('p', 'main delivery', shownOf(NUDGE));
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
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE))).toBe('left');
    expect(clock - from).toBeLessThan(10_000);
    expect(holds.held('p')).toBe(true);
  });
});

describe('main\'s report after a take-back whose answer it did not get', () => {
  const pasted = (): { box: Box; holds: UnsentPasteHolds } => {
    const box = new Box(60);
    const holds = holdsFor(box);
    box.paste(NUDGE);
    holds.wrote('p');
    return { box, holds };
  };
  const report = (holds: UnsentPasteHolds, token: string): boolean => holds.report('p', 'main delivery', token, shownOf(NUDGE));

  it('the box was erased whole: the pane is free, with no turn needed', async () => {
    const { box, holds } = pasted();
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 'tok-1' })).toBe('gone');
    expect(report(holds, 'tok-1')).toBe(true);
    expect({ left: box.text, held: holds.held('p') }).toEqual({ left: '', held: false });
    // A later delivery's own paste, under its own lock, is recorded.
    box.paste(NUDGE);
    holds.wrote('p');
    expect(report(holds, 'tok-2')).toBe(true);
    expect(holds.held('p')).toBe(true);
  });

  it('a key stopped the erase: that key still counts', async () => {
    const { box, holds } = pasted();
    const erase = box.ctrlU.bind(box);
    box.ctrlU = () => { erase(); queueMicrotask(() => box.type('my words')); return true; };
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 'tok-1' })).toBe('left');
    expect(report(holds, 'tok-1')).toBe(true);
    expect(holds.held('p')).toBe(false);
  });

  it('some of it was left: still held, and still not known whole', async () => {
    const { box, holds } = pasted();
    const erase = box.ctrlU.bind(box);
    box.ctrlU = () => { erase(); box.hidden = true; return true; };
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 'tok-1' })).toBe('left');
    box.hidden = false;
    expect(report(holds, 'tok-1')).toBe(true);
    expect(holds.held('p')).toBe(true);
    const { keys } = box;
    expect(await holds.free('p')).toBe(false);
    expect(box.keys).toBe(keys);
  });

  it('the request never arrived, or found a shell line and typed nothing: recorded', async () => {
    const never = pasted();
    expect(report(never.holds, 'tok-1')).toBe(true);
    expect(never.holds.held('p')).toBe(true);
    const shell = pasted();
    shell.box.overlay = [`$ ${NUDGE}`];
    expect(await shell.holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 'tok-1' })).toBe('no-box');
    expect(report(shell.holds, 'tok-1')).toBe(true);
    expect(shell.holds.held('p')).toBe(true);
  });
});

describe('a delivery that meets the hold', () => {
  /** wmux's nudge left in the box, then a second later whatever the test does. */
  const left = (cols = 120, text = NUDGE): { box: Box; holds: UnsentPasteHolds } => {
    const box = new Box(cols);
    const holds = holdsFor(box);
    box.paste(text);
    holds.wrote('p');
    holds.record('p', 'main delivery', shownOf(text));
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

  it('erases several lines with a blank one between: joining a line is progress too', async () => {
    const { box, holds } = left(120, 'first line\n\n\nsecond line');
    expect(await holds.free('p')).toBe(true);
    expect(box.text).toBe('');
  });

  it('erases a placeholder whose start had scrolled out of a narrow box', async () => {
    const { box, holds } = left(14, Array.from({ length: 11 }, (_, i) => `line ${i}`).join('\n'));
    box.collapsed = '[Pasted text #1 +10 lines]';
    box.maxRows = 2;
    expect(await holds.free('p')).toBe(true);
    expect(box.collapsed).toBeNull();
  });

  it('erases a text that itself quotes a dialog', async () => {
    const quoting = '[wmux] new A2A task 1 — title: "Do you want to proceed? Esc to cancel" — a2a_task_query';
    const { box, holds } = left(60, quoting);
    expect(await holds.free('p')).toBe(true);
    expect(box.text).toBe('');
  });

  it('a paste too long to be sent along is known by its placeholder alone', async () => {
    const long = `${'x'.repeat(99)}\n`.repeat(900);
    expect(shownOf(long).shownText).toBeUndefined();
    const { box, holds } = left(120, long);
    box.collapsed = '[Pasted text #1 +900 lines]';
    expect(await holds.free('p')).toBe(true);
    // Drawn in full instead, only its start can be checked: not erased.
    const plain = left(120, long);
    await untouched(plain.box, plain.holds);
  });

  it('the only copy of a text is never erased by a later delivery', async () => {
    const box = new Box(120);
    const holds = holdsFor(box);
    box.paste('nightly report prompt');
    holds.wrote('p');
    holds.record('p', 'scheduled prompt', shownOf('nightly report prompt'), true);
    await untouched(box, holds);
    expect(holds.held('p')).toBe(true);
  });

  it('a daemon delivery waits out the take-back\'s own keys, which would refuse it as a pane in use', async () => {
    const box = new Box(60);
    let lastKey = 0;
    const holds = new UnsentPasteHolds({
      keyRevision: () => box.keys, promptSubmittedAt: () => undefined, agentPid: () => 1, now: () => clock,
      box: {
        frame: async () => box.frame(), presence: (_id, check) => box.presence(check),
        eraseLine: () => { lastKey = clock; return box.ctrlU(); }, quiet: () => clock - lastKey >= 3_000, sleep: async (ms) => { clock += ms; },
      },
    });
    box.paste(NUDGE);
    holds.wrote('p');
    holds.record('p', 'main delivery', shownOf(NUDGE));
    expect(await holds.freeAndSettle('p')).toBe(true);
    expect(clock - lastKey).toBeGreaterThanOrEqual(3_000);
    expect(clock - lastKey).toBeLessThan(4_000);
    // Nothing held: no wait.
    const from = clock;
    expect(await holds.freeAndSettle('p')).toBe(true);
    expect(clock).toBe(from);
  });

  it('a paused pane gets no key, and the paste is taken back once it runs again', async () => {
    const { box, holds } = left(60);
    const erase = box.ctrlU.bind(box);
    box.ctrlU = () => false;
    await untouched(box, holds);
    box.ctrlU = erase;
    expect(await holds.free('p')).toBe(true);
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

describe('which of main\'s pastes were erased, by their ids', () => {
  let pid: number | undefined;
  const pane = (): { box: Box; holds: UnsentPasteHolds; leave: (text: string, pasteId?: string, onlyCopy?: boolean) => void } => {
    pid = 1;
    const box = new Box(60);
    const holds = new UnsentPasteHolds({
      keyRevision: () => box.keys, promptSubmittedAt: () => turnAt, agentPid: () => pid, now: () => clock,
      box: { frame: async () => box.frame(), presence: (_id, check) => box.presence(check), eraseLine: () => box.ctrlU(), sleep: async (ms) => { clock += ms; } },
    });
    let lock = 0;
    const leave = (text: string, pasteId?: string, onlyCopy = false): void => {
      box.paste(text);
      holds.wrote('p');
      holds.report('p', 'main delivery', `tok-${++lock}`, shownOf(text), onlyCopy, pasteId);
      clock += 1_000;
    };
    return { box, holds, leave };
  };

  it('names the paste the box holds, then as erased once any delivery took it back; two of them stay apart', async () => {
    const { holds, leave } = pane();
    leave('message A', 'id-a');
    expect(holds.pasteIds('p')).toEqual({ held: 'id-a', erased: [] });
    expect(await holds.freeAndSettle('p')).toBe(true);
    leave('message B', 'id-b');
    expect(holds.pasteIds('p')).toEqual({ held: 'id-b', erased: ['id-a'] });
    expect(await holds.free('p')).toBe(true);
    expect(holds.pasteIds('p')).toEqual({ erased: ['id-a', 'id-b'] });
  });

  it('main\'s take-back of its own paste, erased whole or not', async () => {
    const { box, holds } = pane();
    box.paste(NUDGE);
    holds.wrote('p');
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 't', pasteId: 'id-a' })).toBe('gone');
    expect(holds.pasteIds('p')).toEqual({ erased: ['id-a'] });
    box.paste(NUDGE);
    holds.wrote('p');
    box.hidden = true;
    expect(await holds.takeBack('p', 'main delivery', shownOf(NUDGE), { token: 'u', pasteId: 'id-b' })).toBe('left');
    expect(holds.pasteIds('p')).toEqual({ held: 'id-b', erased: ['id-a'] });
  });

  it('A cleared by a person, then B erased: only B is named', async () => {
    const { box, holds, leave } = pane();
    leave('message A', 'id-a');
    box.ctrlU();
    expect(holds.pasteIds('p')).toEqual({ erased: [] });
    leave('message B', 'id-b');
    expect(await holds.free('p')).toBe(true);
    expect(holds.pasteIds('p')).toEqual({ erased: ['id-b'] });
  });

  it('an empty box after a turn frees the pane but names nothing: the text may have been submitted', async () => {
    const { box, holds, leave } = pane();
    leave('message A', 'id-a');
    box.text = '';
    turnAt = clock;
    expect(await holds.free('p')).toBe(true);
    expect(holds.pasteIds('p')).toEqual({ erased: [] });
  });

  it('forgets them when the agent exits, another process starts or the session ends; the same process keeps them', async () => {
    for (const [name, change, kept] of [
      ['exit', (h: UnsentPasteHolds) => h.agentState('p', false), false],
      ['another process', (h: UnsentPasteHolds) => { pid = 2; h.agentState('p', true); }, false],
      ['the same process', (h: UnsentPasteHolds) => h.agentState('p', true), true],
      ['session end', (h: UnsentPasteHolds) => h.sessionEnded('p'), false],
    ] as const) {
      const { holds, leave } = pane();
      leave('message A', 'id-a');
      expect(await holds.free('p')).toBe(true);
      change(holds);
      expect(holds.pasteIds('p').erased, name).toEqual(kept ? ['id-a'] : []);
    }
  });

  it('a paste that may be the only copy is never erased', async () => {
    const { box, holds, leave } = pane();
    leave('message A', 'id-a', true);
    expect(await holds.free('p')).toBe(false);
    expect(box.text).toBe('message A');
  });
});

describe('what the pane\'s chip is told', () => {
  const pane = (text = NUDGE) => {
    const box = new Box(60);
    const told: boolean[] = [];
    let ended = false;
    let ticking = false;
    let reads = 0;
    /** Whether the agent takes an Enter, and whether the pane's mark tells. */
    const ready = { on: true, marked: '', pid: 1 };
    const frame = async () => { reads++; return box.frame(); };
    const watch = new UnsentBoxWatch({
      frame, takesEnter: async () => ready.on, mark: () => (ended ? undefined : `${box.output()} ${ready.marked}`),
      onChange: (_id, inBox) => told.push(inBox), now: () => clock, every: () => { ticking = true; return () => { ticking = false; }; },
    });
    const holds = new UnsentPasteHolds({
      keyRevision: () => box.keys, promptSubmittedAt: () => turnAt, agentPid: () => ready.pid, now: () => clock, watch,
      box: { frame: async () => box.frame(), presence: (_id, check) => box.presence(check), eraseLine: () => box.ctrlU(), sleep: async (ms) => { clock += ms; } },
    });
    const ticks = async (n = 3) => { for (let i = 0; i < n; i++) { clock += 1_000; await watch.tick(); } };
    const leave = () => { box.paste(text); holds.wrote('p'); holds.record('p', 'main delivery', shownOf(text), false, 'id-a'); };
    return { box, holds, watch, told, ready, ticks, leave, ticking: () => ticking, reads: () => reads, end: () => { ended = true; } };
  };
  const DIALOG = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'];

  it('the text in the box, then sent: both, once; a quiet pane is not read again, and the timer ends', async () => {
    const p = pane();
    p.leave();
    await p.ticks();
    expect(p.told).toEqual([true]);
    const { length } = p.told;
    const before = p.reads();
    await p.ticks(10);
    expect(p.reads()).toBe(before);
    expect(p.told).toHaveLength(length);
    p.box.text = '';
    await p.ticks();
    expect(p.told).toEqual([true, false]);
    expect(p.ticking()).toBe(false);
  });

  it('a click ends the hold, not the chip: the text is still there', async () => {
    const p = pane();
    p.leave();
    p.box.keys++;
    expect(p.holds.held('p')).toBe(false);
    await p.ticks();
    expect(p.watch.inBox('p')).toBe(true);
  });

  it('under a dialog an Enter would answer that: not said, and said again once it is gone', async () => {
    const p = pane();
    p.box.overlay = DIALOG;
    p.leave();
    await p.ticks();
    expect(p.told).toEqual([]);
    p.box.overlay = null;
    await p.ticks();
    p.box.overlay = DIALOG;
    await p.ticks();
    p.box.overlay = null;
    await p.ticks();
    expect(p.told).toEqual([true, false, true]);
  });

  it('half of the text, the person\'s own words after it, or a shell line: not said', async () => {
    for (const [name, change] of [
      ['half', (b: Box) => { b.ctrlU(); }],
      ['own words', (b: Box) => { b.type(' and mine'); }],
      ['a shell', (b: Box) => { b.overlay = [`$ ${NUDGE}`]; }],
    ] as const) {
      const p = pane();
      p.leave();
      change(p.box);
      await p.ticks();
      expect(p.told, name).toEqual([]);
    }
  });

  it('an agent slow to draw it: said once it shows; one that never does is given up', async () => {
    const slow = pane();
    slow.leave();
    slow.box.text = '';
    await slow.ticks(6);
    slow.box.text = NUDGE;
    await slow.ticks();
    expect(slow.told).toEqual([true]);
    const never = pane();
    never.leave();
    never.box.text = '';
    await never.ticks(62);
    expect(never.ticking()).toBe(false);
  });

  it('a dialog that stays open for minutes does not end it', async () => {
    const p = pane();
    p.box.overlay = DIALOG;
    p.leave();
    await p.ticks(200);
    p.box.overlay = null;
    await p.ticks();
    expect(p.told).toEqual([true]);
  });

  it('the person adds a word and takes it out again: said again', async () => {
    const p = pane();
    p.leave();
    await p.ticks();
    p.box.type(' and');
    await p.ticks(5);
    p.box.text = NUDGE;
    await p.ticks();
    expect(p.told).toEqual([true, false, true]);
  });

  it('an agent that does not take the Enter (a paused pane, a Codex turn): not said until it does; a refusal nothing tells of is asked again, seldom', async () => {
    const p = pane();
    p.leave();
    await p.ticks();
    p.ready.on = false;
    p.ready.marked = 'paused';
    await p.ticks();
    expect(p.told).toEqual([true, false]);
    const before = p.reads();
    await p.ticks(30);
    expect(p.reads() - before).toBeLessThanOrEqual(3);
    p.ready.on = true;
    await p.ticks(11);
    expect(p.told).toEqual([true, false, true]);
  });

  it('taken back by wmux, the agent\'s exit or the session\'s end: gone at once', async () => {
    for (const [name, act] of [
      ['taken back', async (p: ReturnType<typeof pane>) => { expect(await p.holds.free('p')).toBe(true); }],
      ['exit', async (p: ReturnType<typeof pane>) => { p.holds.agentState('p', false); }],
      ['session end', async (p: ReturnType<typeof pane>) => { p.holds.sessionEnded('p'); }],
    ] as const) {
      const p = pane();
      p.leave();
      await p.ticks();
      await act(p);
      expect(p.told, name).toEqual([true, false]);
      expect(p.ticking(), name).toBe(false);
    }
  });

  it('seen whole and then the box empty: handled by the person; until both reads agree it is only watched', async () => {
    const p = pane();
    p.leave();
    expect(p.watch.pasteIds('p')).toEqual({ handled: [] });
    await p.ticks();
    expect(p.watch.pasteIds('p')).toEqual({ watched: 'id-a', handled: [] });
    p.box.text = '';
    await p.ticks(1);
    expect(p.watch.pasteIds('p')).toEqual({ watched: 'id-a', handled: [] });
    await p.ticks(1);
    expect(p.watch.pasteIds('p')).toEqual({ handled: ['id-a'] });
  });

  it('not handled: never seen, erased by wmux whole or in part, a dialog over it, or its agent gone', async () => {
    for (const [name, act] of [
      ['never seen', async (p: ReturnType<typeof pane>) => { p.box.text = ''; await p.ticks(62); }],
      ['erased', async (p: ReturnType<typeof pane>) => { await p.ticks(); await p.holds.free('p'); await p.ticks(); }],
      ['erased, the box not readable after it', async (p: ReturnType<typeof pane>) => {
        await p.ticks();
        const erase = p.box.ctrlU.bind(p.box);
        p.box.ctrlU = () => { erase(); p.box.hidden = true; return true; };
        expect(await p.holds.free('p')).toBe(false);
        p.box.hidden = false;
        p.box.text = '';
        await p.ticks();
      }],
      ['dialog', async (p: ReturnType<typeof pane>) => { await p.ticks(); p.box.overlay = DIALOG; await p.ticks(30); }],
      ['exit', async (p: ReturnType<typeof pane>) => { await p.ticks(); p.holds.agentState('p', false); p.box.text = ''; await p.ticks(); }],
      ['another process', async (p: ReturnType<typeof pane>) => { await p.ticks(); p.ready.pid = 2; p.holds.agentState('p', true); p.box.text = ''; await p.ticks(); }],
      ['handled, then another process', async (p: ReturnType<typeof pane>) => { await p.ticks(); p.box.text = ''; await p.ticks(); p.ready.pid = 2; p.holds.agentState('p', true); }],
      ['handled, then the session ended', async (p: ReturnType<typeof pane>) => { await p.ticks(); p.box.text = ''; await p.ticks(); p.holds.sessionEnded('p'); }],
    ] as const) {
      const p = pane();
      p.leave();
      await act(p);
      expect(p.watch.pasteIds('p').handled, name).toEqual([]);
    }
  });

  it('a paste taken back at once is never shown as left', async () => {
    const p = pane();
    p.box.paste(NUDGE);
    p.holds.wrote('p');
    expect(await p.holds.takeBack('p', 'main delivery', shownOf(NUDGE))).toBe('gone');
    await p.ticks();
    expect(p.told).toEqual([]);
  });
});
