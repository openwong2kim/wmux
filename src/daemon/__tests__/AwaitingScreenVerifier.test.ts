// The awaiting-state screen verifier: a pane stuck at awaiting_input is
// released once its dialog is gone from the screen on two reads in a row, and
// never otherwise.
import { resetScreenReadCounters, screenParseCounters } from '../screenReadCache';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import {
  AWAITING_NARROW_DIALOG_COLS,
  AWAITING_VERIFY_RENDER_RETRIES,
  AwaitingScreenVerifier,
  questionInFlight,
  renderPaneScreen,
  type AwaitingFrame,
  type AwaitingScreenVerifierDeps,
  type RenderablePane,
} from '../AwaitingScreenVerifier';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { generateTextSnapshot } from '../HeadlessSnapshot';
import { screenShowsActiveDialog, screenShowsAgentDialog } from '../transcript/chatScreenGate';
import { askPickerOnScreen, parseAskPicker } from '../approvals/askPicker';
import type { ApprovalRequest } from '../approvals/types';
import { deliberateSleep } from '../../test-utils/waitFor';

// ── Replay fixtures ──────────────────────────────────────────────────────────
// Built from the text of a real Claude Code permission dialog raised by a user
// `permissions.ask` rule in a bypassPermissions session, and the frame the pane
// drew once the dialog was answered. Paths and names are placeholders.

const DIALOG_FRAME = [
  // Mouse reporting was on in the pane the dialog was observed in.
  '\x1b[?1003h\x1b[?1006h',
  '\x1b[H\x1b[2J',
  '● Bash(rm -rf build/cache)\r\n',
  '\r\n',
  ' Bash command\r\n',
  '\r\n',
  '   rm -rf build/cache\r\n',
  '   Remove the build cache\r\n',
  '\r\n',
  ' Permission rule Bash(rm -rf *) requires confirmation for this command.\r\n',
  '\r\n',
  ' Do you want to proceed?\r\n',
  ' ❯ 1. Yes\r\n',
  '   2. No\r\n',
  '\r\n',
  ' Esc to cancel · Tab to amend',
].join('');

const RUNNING_FRAME = [
  '\x1b[H\x1b[2J',
  '● Bash(rm -rf build/cache)\r\n',
  '  ⎿  (No content)\r\n',
  '\r\n',
  '✻ Working… (3s · esc to interrupt)\r\n',
  '\r\n',
  '> \r\n',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
].join('');

async function renderBytes(bytes: string): Promise<string[]> {
  const outcome = await generateTextSnapshot({ cols: 100, rows: 30, scrollback: 0, initial: Buffer.from(bytes) });
  if (!outcome.ok) throw new Error('snapshot failed');
  return outcome.rows.map((r) => r.text);
}

describe('screenShowsAgentDialog on replayed frames', () => {
  it('sees the permission dialog', async () => {
    expect(screenShowsAgentDialog(await renderBytes(DIALOG_FRAME))).toBe(true);
  });

  it('sees no dialog on the frame drawn after the answer', async () => {
    const rows = await renderBytes(DIALOG_FRAME + RUNNING_FRAME);
    expect(rows.some((r) => r.trim())).toBe(true);
    expect(screenShowsAgentDialog(rows)).toBe(false);
  });

  it.each([
    ['the question alone', ['', ' Do you want to proceed?']],
    ['a cursor option row alone', [' ❯ 2. No']],
    ['the footer alone', [' Esc to cancel · Tab to amend']],
  ])('any one dialog row is enough: %s', (_label, rows) => {
    expect(screenShowsAgentDialog(rows)).toBe(true);
  });
});

// ── Verifier state machine (fake render) ─────────────────────────────────────

const DIALOG_ROWS = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend'];
const CLEAR_ROWS = ['● Bash(rm -rf build/cache)', '  ⎿  (No content)', '✻ Working… (esc to interrupt)'];

interface FakePane {
  awaiting: boolean;
  eligible: boolean;
  mark: number;
  rows: readonly string[] | null;
  /** Grid width the fake render reports; absent means unknown (treated as wide). */
  cols?: number;
}

function makeVerifier(pane: FakePane, overrides: Partial<AwaitingScreenVerifierDeps> = {}) {
  const renders: string[] = [];
  const cleared: string[] = [];
  const deps: AwaitingScreenVerifierDeps = {
    isAwaiting: () => pane.awaiting,
    eligible: () => pane.eligible,
    outputMark: () => pane.mark,
    render: async (id) => {
      renders.push(id);
      if (pane.rows === null) return null;
      return { rows: pane.rows, mark: pane.mark, ...(pane.cols !== undefined ? { cols: pane.cols } : {}) };
    },
    clear: (id) => {
      cleared.push(id);
      pane.awaiting = false;
    },
    ...overrides,
  };
  return { verifier: new AwaitingScreenVerifier(deps), renders, cleared };
}

/** New output on the pane, then the trigger the daemon fires for it. */
function output(v: AwaitingScreenVerifier, pane: FakePane, rows?: readonly string[] | null): void {
  pane.mark += 10;
  if (rows !== undefined) pane.rows = rows;
  v.trigger('p1', 'output');
}

describe('AwaitingScreenVerifier', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps the pane awaiting while the dialog stays on screen', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: DIALOG_ROWS };
    const { verifier, renders, cleared } = makeVerifier(pane);
    for (let i = 0; i < 20; i++) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(renders.length).toBeGreaterThan(0);
    expect(cleared).toEqual([]);
  });

  it('keeps the pane awaiting at claude\'s first question in a narrow pane, whatever is drawn later, and releases it once answered', async () => {
    const question = ['  \u276f No, exit', '    Yes, I', '    accept', '', '  enter to confirm · esc to', '  cancel'];
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: question };
    const { verifier, renders, cleared } = makeVerifier(pane);
    for (let i = 0; i < 20; i++) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(renders.length).toBeGreaterThan(1);
    expect(cleared).toEqual([]);
    output(verifier, pane, CLEAR_ROWS);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleared).toEqual(['p1']);
  });

  it.each([
    ['unreadable', null],
    ['blank', ['', '   ', '']],
  ])('keeps the pane awaiting on a %s screen', async (_label, rows) => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows };
    const { verifier, cleared } = makeVerifier(pane);
    for (let i = 0; i < 10; i++) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(cleared).toEqual([]);
  });

  it('a single dialog-free read is not enough: the dialog coming back keeps awaiting', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: CLEAR_ROWS };
    const { verifier, renders, cleared } = makeVerifier(pane);
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(0);
    expect(renders).toHaveLength(1);
    // The dialog is redrawn before the settle confirmation reads again.
    pane.rows = DIALOG_ROWS;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(renders).toHaveLength(2);
    expect(cleared).toEqual([]);
  });

  it('two dialog-free reads in a row release the pane', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: DIALOG_ROWS };
    const { verifier, cleared } = makeVerifier(pane);
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(0);
    output(verifier, pane, CLEAR_ROWS);
    await vi.advanceTimersByTimeAsync(300);
    expect(cleared).toEqual([]);
    // No further output: the settle confirmation re-reads the same frame.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
    expect(verifier.trackedCount()).toBe(0);
  });

  it('never renders a pane whose agent is not Claude-family', async () => {
    const pane: FakePane = { awaiting: true, eligible: false, mark: 0, rows: CLEAR_ROWS };
    const { verifier, renders, cleared } = makeVerifier(pane);
    for (let i = 0; i < 5; i++) {
      output(verifier, pane);
      verifier.trigger('p1', 'input');
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(renders).toEqual([]);
    expect(cleared).toEqual([]);
    expect(verifier.trackedCount()).toBe(0);
  });

  it('never renders a pane that is not awaiting', async () => {
    const pane: FakePane = { awaiting: false, eligible: true, mark: 0, rows: CLEAR_ROWS };
    const { verifier, renders } = makeVerifier(pane);
    for (let i = 0; i < 5; i++) {
      output(verifier, pane);
      verifier.trigger('p1', 'input');
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(renders).toEqual([]);
    expect(verifier.trackedCount()).toBe(0);
  });

  it('holds one render in flight per pane and coalesces triggers into one follow-up', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: DIALOG_ROWS };
    let release: ((frame: AwaitingFrame | null) => void) | null = null;
    let calls = 0;
    const { verifier } = makeVerifier(pane, {
      render: () => {
        calls += 1;
        return new Promise<AwaitingFrame | null>((resolve) => {
          const mark = pane.mark;
          release = (f) => resolve(f ?? { rows: DIALOG_ROWS, mark });
        });
      },
    });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    for (let i = 0; i < 25; i++) {
      output(verifier, pane);
      verifier.trigger('p1', 'input');
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(calls).toBe(1);
    release!(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
  });

  it('backs off while a dialog stays up under constant output, and input resets it', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: DIALOG_ROWS };
    const { verifier, renders } = makeVerifier(pane);
    // A subagent painting behind the dialog: output every 100 ms for a minute.
    for (let t = 0; t < 60_000; t += 100) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(100);
    }
    const steady = renders.length;
    expect(steady).toBeLessThan(30);
    // A human types: the next check comes quickly again.
    verifier.trigger('p1', 'input');
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(300);
    expect(renders.length).toBeGreaterThan(steady);
  });

  it('new output after the second dialog-free frame restarts verification instead of releasing', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: CLEAR_ROWS };
    let renders = 0;
    const { verifier, cleared } = makeVerifier(pane, {
      render: async () => {
        renders += 1;
        const frame = { rows: pane.rows!, mark: pane.mark };
        // Output lands right after the second read, before the release.
        if (renders === 2) pane.mark += 1;
        return frame;
      },
    });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(900);
    expect(renders).toBe(2);
    expect(cleared).toEqual([]);
    // Verification restarts on its own and needs two fresh reads.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(renders).toBe(4);
    expect(cleared).toEqual(['p1']);
  });

  it('a failed render records nothing and is retried a bounded number of times', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: null };
    const { verifier, renders, cleared } = makeVerifier(pane);
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(60_000);
    // First read plus the bounded retries, with no new output in between.
    expect(renders).toHaveLength(1 + AWAITING_VERIFY_RENDER_RETRIES);
    // Once the grid reads again, the retries' same bytes are verified normally.
    pane.rows = CLEAR_ROWS;
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleared).toEqual(['p1']);
  });

  it('dialog text left in the output above does not hold the pane', async () => {
    const pane: FakePane = {
      awaiting: true, eligible: true, mark: 0,
      rows: [...DIALOG_ROWS, '', '● Bash(ls)', '  ⎿  a b c', '', '✻ Working… (esc to interrupt)', '> ', '  ⏵⏵ bypass permissions on'],
    };
    const { verifier, cleared } = makeVerifier(pane);
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });

  it('a render that throws is not an unhandled rejection, and the pane stays awaiting', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: CLEAR_ROWS };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { verifier, cleared } = makeVerifier(pane, {
        render: async () => { throw new Error('parse exploded'); },
        outputMark: () => { if (pane.mark > 30) throw new Error('ring gone'); return pane.mark; },
      });
      for (let i = 0; i < 5; i++) {
        output(verifier, pane);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(cleared).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not re-render when no output arrived since the last verified frame', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: DIALOG_ROWS };
    const { verifier, renders } = makeVerifier(pane);
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) {
      verifier.trigger('p1', 'input');
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(renders).toHaveLength(1);
  });
});

// ── renderPaneScreen geometry ────────────────────────────────────────────────

function renderablePane(overrides: Partial<RenderablePane> = {}): RenderablePane {
  const ring = new RingBuffer(4096);
  ring.write(Buffer.from('hello'));
  return {
    meta: { cols: 80, rows: 24 },
    ptyProcess: {},
    ringBuffer: ring,
    bridge: { isMuted: false },
    ...overrides,
  };
}

// A permission dialog that is still up, on a pane narrow enough that its footer
// wrapped onto a second row, with the cursor on the first of three options.
// The structural "dialog owns the bottom" test does not see it: the last row is
// the footer's tail, and the cursor row is not among the last four.
const WRAPPED_FOOTER_DIALOG = [
  '────────────────────────────────────────',
  ' Bash command',
  '',
  '   rm -rf build/cache',
  '   Remove the build cache',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for rm commands",
  '   3. No, and tell Claude what to do differently',
  '',
  ' Esc to cancel · Tab to amend · ctrl+e to',
  ' explain',
];

describe('AwaitingScreenVerifier with a terminal_prompt record held on the pane', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the fixture is a dialog the structural check alone misses', () => {
    expect(screenShowsActiveDialog(WRAPPED_FOOTER_DIALOG)).toBe(false);
  });

  it('does not release while the permission dialog stays on screen across the verifier window', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: WRAPPED_FOOTER_DIALOG };
    const { verifier, renders, cleared } = makeVerifier(pane, { holdsPrompt: () => true });
    for (let i = 0; i < 10; i++) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(renders.length).toBeGreaterThan(1);
    expect(cleared).toEqual([]);
  });

  it('releases once the dialog is gone from the screen', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: WRAPPED_FOOTER_DIALOG };
    const { verifier, cleared } = makeVerifier(pane, { holdsPrompt: () => true });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual([]);
    output(verifier, pane, CLEAR_ROWS);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });

  it('an answered dialog left above the agent\'s next output does not hold the record', async () => {
    const pane: FakePane = {
      awaiting: true, eligible: true, mark: 0,
      rows: [...WRAPPED_FOOTER_DIALOG, '', '⏺ Bash(rm -rf build/cache)', '  ⎿  (No content)', '', '❯ '],
    };
    const { verifier, cleared } = makeVerifier(pane, { holdsPrompt: () => true });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });

  it('a dialog scrolled far above the bottom rows does not hold the record', async () => {
    const pane: FakePane = {
      awaiting: true, eligible: true, mark: 0,
      rows: [...WRAPPED_FOOTER_DIALOG, ...Array.from({ length: 12 }, (_, i) => `  line ${i}`)],
    };
    const { verifier, cleared } = makeVerifier(pane, { holdsPrompt: () => true });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });

  it('without a record, the structural rule alone decides (dialog text left above still releases)', async () => {
    const pane: FakePane = {
      awaiting: true, eligible: true, mark: 0,
      rows: [...DIALOG_ROWS, '', '● Bash(ls)', '  ⎿  a b c', '', '✻ Working… (esc to interrupt)', '> ', '  ⏵⏵ bypass permissions on'],
    };
    const { verifier, cleared } = makeVerifier(pane, { holdsPrompt: () => false });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });
});

// #1901 — the bottom of an AskUserQuestion drawn into a 10x6 PTY (a fan-out
// task whose workspace was never shown), the text captured from a real pane:
// Claude Code wraps the footer one or two words per row.
const NARROW_QUESTION_BYTES = [
  '\x1b[?1049h\x1b[2J\x1b[H',
  'Enter to \r\n',
  'select · \r\n',
  '↑/↓ to \r\n',
  'navigate ·\r\n',
  'Esc to \r\n',
  'cancel',
].join('');

describe('AwaitingScreenVerifier with an AskUserQuestion still in flight (#1901)', () => {
  let narrowRows: string[] = [];
  beforeEach(async () => {
    const outcome = await generateTextSnapshot({ cols: 10, rows: 6, scrollback: 0, initial: Buffer.from(NARROW_QUESTION_BYTES) });
    if (!outcome.ok) throw new Error('snapshot failed');
    narrowRows = outcome.rows.map((r) => r.text);
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('the wrapped footer is a dialog no screen test sees', () => {
    expect(narrowRows.map((r) => r.trim())).toEqual(['Enter to', 'select ·', '↑/↓ to', 'navigate ·', 'Esc to', 'cancel']);
    expect(screenShowsActiveDialog(narrowRows)).toBe(false);
  });

  it('holds the pane while the question is in flight and releases once the tool returns', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: narrowRows, cols: 10 };
    let inFlight = true;
    const { verifier, renders, cleared } = makeVerifier(pane, { holdsQuestion: () => inFlight });
    for (let i = 0; i < 10; i++) {
      output(verifier, pane);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(renders.length).toBeGreaterThan(1);
    expect(cleared).toEqual([]);

    // The tool returned (its record expired); the agent draws its next frame.
    inFlight = false;
    output(verifier, pane, CLEAR_ROWS);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleared).toEqual(['p1']);
  });

  it('releases on the record ending alone, without waiting for new output', async () => {
    // The dialog-free frame is already on screen and verified; nothing more is drawn.
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: ['', '❯ '], cols: 10 };
    let inFlight = true;
    const { verifier, cleared } = makeVerifier(pane, { holdsQuestion: () => inFlight });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleared).toEqual([]);

    inFlight = false;
    verifier.trigger('p1', 'signal');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });

  it('at a normal width the screen alone decides: a pending record does not hold a dialog-free frame', async () => {
    const pane: FakePane = { awaiting: true, eligible: true, mark: 0, rows: CLEAR_ROWS, cols: AWAITING_NARROW_DIALOG_COLS };
    const { verifier, cleared } = makeVerifier(pane, { holdsQuestion: () => true });
    output(verifier, pane);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleared).toEqual(['p1']);
  });
});

describe('questionInFlight', () => {
  const question = {
    id: 'r1', sessionId: 'p1', agent: 'claude', kind: 'awaiting_input', state: 'pending', createdAt: 0,
    question: 'Which color do you prefer?',
  } as unknown as ApprovalRequest;
  const base = { sessionId: 'p1', pending: [question], agentAlive: true, commandRunning: true } as const;

  it('holds for a pending question whose agent is alive (or not known to be gone)', () => {
    expect(questionInFlight(base)).toBe(true);
    expect(questionInFlight({ ...base, agentAlive: undefined, commandRunning: undefined })).toBe(true);
  });

  it('releases when the agent is not running, though the record is still pending', () => {
    expect(questionInFlight({ ...base, agentAlive: false })).toBe(false);
    expect(questionInFlight({ ...base, commandRunning: false })).toBe(false);
  });

  it('a question-less card, or another pane\'s card, does not hold', () => {
    const informational = { ...question, question: undefined } as unknown as ApprovalRequest;
    expect(questionInFlight({ ...base, pending: [informational] })).toBe(false);
    expect(questionInFlight({ ...base, sessionId: 'p2' })).toBe(false);
  });
});

describe('renderPaneScreen', () => {
  it('renders at the PTY size when node-pty reports one, else at the recorded size', async () => {
    const seen: Array<{ cols: number; rows: number }> = [];
    const snapshot = async (req: { cols: number; rows: number }) => {
      seen.push({ cols: req.cols, rows: req.rows });
      return { ok: true as const, rows: [{ text: 'x' }] };
    };
    const live = renderablePane({ meta: { cols: 80, rows: 24 }, ptyProcess: { cols: 120, rows: 40 } });
    const recorded = renderablePane();
    expect(await renderPaneScreen(() => live, snapshot)).toMatchObject({ rows: ['x'], mark: 5, cols: 120 });
    await renderPaneScreen(() => recorded, snapshot);
    expect(seen).toEqual([{ cols: 120, rows: 40 }, { cols: 80, rows: 24 }]);
  });

  it('counts each parse of the ring, a reused frame not at all', async () => {
    resetScreenReadCounters();
    const pane = renderablePane();
    const snapshot = async () => ({ ok: true as const, rows: [{ text: 'x' }] });
    await renderPaneScreen(() => pane, snapshot);
    expect(screenParseCounters().pane.parses).toBe(1);
    await renderPaneScreen(() => pane, snapshot, { reuse: true, tail: false });
    await renderPaneScreen(() => pane, snapshot, { reuse: true, tail: false });
    expect(screenParseCounters().pane.parses).toBe(2);
  });

  it('is unreadable when the pane was resized while the render waited', async () => {
    const pane = renderablePane({ ptyProcess: { cols: 100, rows: 30 } });
    const snapshot = async () => {
      pane.ptyProcess.cols = 60;
      return { ok: true as const, rows: [{ text: 'x' }] };
    };
    expect(await renderPaneScreen(() => pane, snapshot)).toBeNull();
  });

  it('is unreadable for a muted pane, a gone pane, or a failed parse', async () => {
    const ok = async () => ({ ok: true as const, rows: [{ text: 'x' }] });
    expect(await renderPaneScreen(() => renderablePane({ bridge: { isMuted: true } }), ok)).toBeNull();
    expect(await renderPaneScreen(() => undefined, ok)).toBeNull();
    expect(await renderPaneScreen(() => renderablePane(), async () => ({ ok: false as const }))).toBeNull();
  });

  it('replays each stretch of the ring at the size it was written at', async () => {
    const ring = new RingBuffer(4096);
    ring.noteGeometry(132, 43);
    ring.write(Buffer.from('wide'));
    ring.noteGeometry(86, 59);
    ring.write(Buffer.from('narrow'));
    const seen: unknown[] = [];
    const snapshot = async (req: { geometry?: unknown }) => {
      seen.push(req.geometry);
      return { ok: true as const, rows: [{ text: 'x' }] };
    };
    const pane = renderablePane({ ringBuffer: ring, ptyProcess: { cols: 86, rows: 59 } });
    expect(await renderPaneScreen(() => pane, snapshot)).toMatchObject({ mark: 10, cols: 86 });
    expect(seen).toEqual([{ start: { cols: 132, rows: 43 }, changes: [{ offset: 4, cols: 86, rows: 59 }] }]);
  });

  // Claude Code's fullscreen renderer repaints by cell diff: a cell that
  // already holds the right character is skipped with a cursor jump. A picker
  // drawn once and then redrawn after a long stretch of other output skips the
  // cells that did not change. Measured on 2.1.296: the hint row was redrawn as
  // `Esc to ` + CHA + `ancel`, its `c` left from the first paint.
  describe('a picker redrawn by cell diff long after its first paint', () => {
    const cols = 86;
    const rows = 30;
    const rule = '─'.repeat(cols);
    const picker = [
      rule,
      ' ☐ Color',
      '',
      'Which color should the button be?',
      '',
      '❯ 1. Red',
      '     warm',
      '  2. Green',
      '     calm',
      '  3. Type something.',
      rule,
      '  4. Chat about this',
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ];
    const top = rows - picker.length + 1; // 1-based row of the top rule
    const hintRow = top + picker.length - 1;
    const paint = (lines: readonly string[]): string =>
      lines.map((line, i) => `\x1b[${top + i};1H${line}\x1b[K`).join('');
    // The redraw: every row again, but the hint's `c` of `cancel` is skipped.
    const diffRedraw = paint(picker.slice(0, -1))
      + `\x1b[${hintRow};1HEnter to select · ↑/↓ to navigate · Esc to \x1b[45Gancel\x1b[K`;
    // More than the old 256 KB tail of status-line repaints on row 1, between the two.
    let filler = '';
    for (let i = 0; filler.length < 300 * 1024; i++) filler += `\x1b[1;1H✻ Working ${i}\x1b[K`;

    const paneWith = (stream: string): RenderablePane => {
      const ring = new RingBuffer(1024 * 1024);
      ring.noteGeometry(cols, rows);
      ring.write(Buffer.from(stream));
      return { meta: { cols, rows }, ptyProcess: { cols, rows }, ringBuffer: ring, bridge: { isMuted: false } };
    };

    it('reads the whole picker, the skipped cell included', async () => {
      const pane = paneWith(`\x1b[2J\x1b[H${paint(picker)}${filler}${diffRedraw}`);
      const frame = await renderPaneScreen(() => pane, generateTextSnapshot);
      expect(frame?.rows[hintRow - 1]).toBe('Enter to select · ↑/↓ to navigate · Esc to cancel');
      expect(parseAskPicker(frame!.rows)).toMatchObject({ view: 'question', question: 'Which color should the button be?' });
    });

    it('still reads no picker once a later frame replaced it', async () => {
      const replaced = picker.map((_, i) => (i === 0 ? 'Do you want to proceed?' : i === 1 ? '❯ 1. Yes' : i === 2 ? '  2. No' : ''));
      const pane = paneWith(`\x1b[2J\x1b[H${paint(picker)}${filler}${diffRedraw}${paint(replaced)}`);
      const frame = await renderPaneScreen(() => pane, generateTextSnapshot);
      expect(parseAskPicker(frame!.rows)).toBeNull();
      expect(askPickerOnScreen(frame!.rows)).toBe(false);
    });
  });
});

// ── End to end: real bridge, real ring, real headless parse ─────────────────

describe('AwaitingScreenVerifier end to end', () => {
  it('a dialog answered by a mouse click is released once the running frame is on screen', async () => {
    let dataHandler: ((data: string) => void) | null = null;
    const pty = {
      onData: (cb: (data: string) => void) => {
        dataHandler = cb;
        return { dispose: () => { dataHandler = null; } };
      },
      onExit: () => ({ dispose: () => undefined }),
    } as unknown as IPty;
    const ring = new RingBuffer(256 * 1024);
    const bridge = new DaemonPTYBridge();
    bridge.setupDataForwarding(pty, ring, 'p1');
    const answered: Array<{ sessionId: string; reason: string }> = [];
    bridge.on('answered', (e: { sessionId: string; reason: string }) => answered.push(e));
    const pane: RenderablePane = { meta: { cols: 100, rows: 30 }, ptyProcess: {}, ringBuffer: ring, bridge };
    const verifier = new AwaitingScreenVerifier({
      isAwaiting: () => bridge.isAwaitingHuman(),
      eligible: () => true,
      outputMark: () => ring.totalBytesWritten,
      render: () => renderPaneScreen(() => pane, generateTextSnapshot),
      clear: () => { bridge.clearAwaiting('screen-cleared'); },
      settleMs: 20,
      minGapMs: 5,
    });
    bridge.on('awaitingActivity', (e: { cause: 'input' | 'output'; answered?: boolean }) => {
      if (e.answered !== true) verifier.trigger('p1', e.cause);
    });

    try {
      dataHandler!(DIALOG_FRAME);
      bridge.noteAgentStatus('awaiting_input', true);
      // A click on "1. Yes": press and release, SGR encoded. Not a key.
      bridge.noteInput('\x1b[<0;6;13M\x1b[<0;6;13m');
      await deliberateSleep(60, 'negative: a mouse click must not clear awaiting-human');
      expect(bridge.isAwaitingHuman()).toBe(true);

      dataHandler!(RUNNING_FRAME);
      await vi.waitFor(() => expect(answered).toEqual([{ sessionId: 'p1', reason: 'screen-cleared' }]), { timeout: 3_000 });
      expect(bridge.getAgentStatus()).not.toBe('awaiting_input');
    } finally {
      verifier.dispose();
      bridge.cleanup();
    }
  });
});

// The approval reader polls a pane every 100 ms while an answer lands, and on
// every keystroke at a prompt: while the ring and size have not moved, the
// frame read from the whole ring stands, with no ring copy and no parse.
describe('renderPaneScreen reuse', () => {
  function countingPane() {
    const ring = new RingBuffer(4096);
    ring.write(Buffer.from('prompt'));
    let copies = 0;
    const readAllWithGeometry = ring.readAllWithGeometry.bind(ring);
    const ringBuffer = Object.assign(Object.create(ring) as RingBuffer, {
      readAllWithGeometry: () => { copies++; return readAllWithGeometry(); },
    });
    const pane = renderablePane({ ringBuffer, ptyProcess: { cols: 80, rows: 24 } });
    return { ring, pane, copies: () => copies };
  }

  it('reuses the whole-ring frame until bytes arrive or the pane is resized', async () => {
    const { ring, pane, copies } = countingPane();
    let parses = 0;
    const snapshot = async () => { parses++; return { ok: true as const, rows: [{ text: `frame ${parses}` }] }; };
    const first = await renderPaneScreen(() => pane, snapshot, { reuse: true });
    expect(await renderPaneScreen(() => pane, snapshot, { reuse: true })).toBe(first);
    expect([copies(), parses]).toEqual([1, 1]);

    ring.write(Buffer.from('!'));
    expect((await renderPaneScreen(() => pane, snapshot, { reuse: true }))?.rows).toEqual(['frame 2']);
    pane.ptyProcess.cols = 100;
    expect((await renderPaneScreen(() => pane, snapshot, { reuse: true }))?.rows).toEqual(['frame 3']);
    expect([copies(), parses]).toEqual([3, 3]);
  });

  it('replays a resize away and back even when the terminal wrote nothing', async () => {
    const ring = new RingBuffer(4096);
    const pane = renderablePane({ ringBuffer: ring, ptyProcess: { cols: 80, rows: 6 } });
    const read = () => renderPaneScreen(() => pane, generateTextSnapshot, { reuse: true });
    ring.noteGeometry(80, 6);
    ring.write(Buffer.from('\x1b[?1049h\x1b[Htop\x1b[6;1Hbottom'));
    const first = await read();
    expect(first?.rows).toContain('top');

    // The alternate screen has no scrollback. Growing it again cannot
    // bring back a row the shorter screen scrolled off.
    ring.noteGeometry(80, 4);
    ring.noteGeometry(80, 6);
    const fresh = await renderPaneScreen(() => pane, req => generateTextSnapshot(req));
    expect(fresh?.rows).toContain('bottom');
    expect(fresh?.rows).not.toContain('top');
    expect(fresh?.mark).toBe(first?.mark);
    const resized = await read();
    expect(resized).toEqual(fresh);
    expect(await read()).toBe(resized);
  });

  it('does not reuse the old frame after the ring was cleared at the same byte count', async () => {
    const ring = new RingBuffer(4096);
    ring.write(Buffer.from('prompt'));
    const pane = renderablePane({ ringBuffer: ring });
    const read = () => renderPaneScreen(() => pane, generateTextSnapshot, { reuse: true });
    const before = await read();
    expect(before?.rows).toContain('prompt');
    ring.clear();
    const after = await read();
    expect(after?.mark).toBe(before?.mark);
    expect(after?.rows).not.toContain('prompt');
  });

  it('discards a frame cleared mid-parse even when reuse is off', async () => {
    const ring = new RingBuffer(4096);
    ring.write(Buffer.from('prompt'));
    const pane = renderablePane({ ringBuffer: ring });
    const pending = renderPaneScreen(() => pane, async () => ({ ok: true, rows: [{ text: 'prompt' }] }));
    ring.clear();
    expect(await pending).toBeNull();
  });

  it('does not join a parse from before a resize round trip or let it replace the new frame', async () => {
    const ring = new RingBuffer(4096);
    const pane = renderablePane({ ringBuffer: ring });
    ring.noteGeometry(80, 24);
    ring.write(Buffer.from('prompt'));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let parses = 0;
    const snapshot = async () => {
      const n = ++parses;
      if (n === 1) await held;
      return { ok: true as const, rows: [{ text: `frame ${n}` }] };
    };
    const read = () => renderPaneScreen(() => pane, snapshot, { reuse: true });
    const pending = read();
    ring.noteGeometry(80, 16);
    ring.noteGeometry(80, 24);
    const next = read();
    release();
    expect(await pending).toBeNull();
    expect((await next)?.rows).toEqual(['frame 2']);
    expect(await read()).toBe(await next);
    expect(parses).toBe(2);
  });

  it('parses every time for a caller that does not opt in (a fresh snapshot closure per call)', async () => {
    const { pane, copies } = countingPane();
    for (let i = 0; i < 3; i++) await renderPaneScreen(() => pane, async () => ({ ok: true as const, rows: [{ text: 'x' }] }));
    expect(copies()).toBe(3);
  });

  it('does not reuse a frame read while the ring failed to wake (only its pending bytes)', async () => {
    const { pane, copies } = countingPane();
    Object.defineProperty(pane.ringBuffer, 'isHibernated', { get: () => true });
    const snapshot = async () => ({ ok: true as const, rows: [{ text: 'partial' }] });
    await renderPaneScreen(() => pane, snapshot, { reuse: true });
    await renderPaneScreen(() => pane, snapshot, { reuse: true });
    expect(copies()).toBe(2);
  });

  it('does not reuse a frame read from the tail after the whole ring ran out of budget', async () => {
    const { pane } = countingPane();
    let calls = 0;
    const snapshot = async () => (++calls % 2 === 1
      ? { ok: false as const, reason: 'budget' }
      : { ok: true as const, rows: [{ text: 'tail' }] });
    expect((await renderPaneScreen(() => pane, snapshot, { reuse: true }))?.rows).toEqual(['tail']);
    await renderPaneScreen(() => pane, snapshot, { reuse: true });
    expect(calls).toBe(4);
  });
});
