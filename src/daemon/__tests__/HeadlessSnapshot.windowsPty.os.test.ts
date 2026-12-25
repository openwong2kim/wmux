/**
 * A pane made taller on Windows: the renderer's xterm runs with `windowsPty`
 * (ConPTY), and on a height increase it adds blank rows below the screen
 * instead of pulling scrollback down into it (xterm Buffer.resize). The
 * restore snapshot must replay the history under the same rule, or the
 * restored viewport and cursor sit rows away from what the viewer showed.
 *
 * Seeded and deterministic. The rules only differ when the cursor is on the
 * bottom row with history above the screen at the moment the pane grows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/headless';
import { generateSnapshotUnqueued } from '../HeadlessSnapshot';
import { getAnsiSnapshotBackendDiagnostics } from '../AnsiSnapshotBackend';
import { RingBuffer } from '../RingBuffer';
import { serializeSession } from '../sessionSerialize';
import { snapshotTestTerminal, writeTerminal } from '../snapshotTestTerminal';
import { xtermWindowsPty, type XtermWindowsPty } from '../../shared/conptyWindows';
import { applyConptyMode } from '../../shared/terminal/conptyReflow';
import { available, modulePath } from './_rustParity';

const CONPTY = xtermWindowsPty('win32', 26200) as XtermWindowsPty;

/** A terminal configured like the renderer's (useTerminal), with or without the ConPTY mode. */
function viewer(cols: number, rows: number, windowsPty: XtermWindowsPty | undefined): Terminal {
  const t = snapshotTestTerminal(cols, rows);
  applyConptyMode(t, windowsPty);
  return t;
}

/** Deterministic PRNG (mulberry32), so a case's text is fixed by its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededLines(seed: number, count: number, width: number): string {
  const next = rng(seed);
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const len = 4 + Math.floor(next() * (width - 8));
    let s = `${i}:`;
    while (s.length < len) s += String.fromCharCode(97 + Math.floor(next() * 26));
    lines.push(s);
  }
  return lines.join('\r\n');
}

interface Case {
  name: string;
  seed: number;
  lines: number;
  cols: number;
  from: number;
  to: number;
  /** Bytes after the history, before the resize (cursor moves). */
  tail?: string;
  /** Whether the two rules give different viewports on this history. */
  rulesDiffer: boolean;
}

const CASES: Case[] = [
  { name: 'history above the screen, cursor on the bottom row', seed: 1, lines: 40, cols: 60, from: 10, to: 16, rulesDiffer: true },
  { name: 'grows by more rows than the history holds', seed: 2, lines: 13, cols: 60, from: 10, to: 20, rulesDiffer: true },
  { name: 'cursor above the bottom row', seed: 3, lines: 40, cols: 60, from: 10, to: 16, tail: '\x1b[4;1H', rulesDiffer: false },
  { name: 'no history yet', seed: 4, lines: 6, cols: 60, from: 10, to: 16, rulesDiffer: false },
];

// Absolute-positioned output after the resize lands on different rows of the
// history under the two rules, so it checks the restored scroll state too.
const AFTER = '\x1b[2;1H\x1b[2KCUP-row-2\x1b[999;1Hbottom';

interface View { baseY: number; viewportY: number; cursorX: number; cursorY: number; length: number; screen: string[] }

function view(t: Terminal): View {
  const b = t.buffer.active;
  const screen: string[] = [];
  for (let y = 0; y < t.rows; y++) screen.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? '');
  return { baseY: b.baseY, viewportY: b.viewportY, cursorX: b.cursorX, cursorY: b.cursorY, length: b.length, screen };
}

async function live(c: Case, history: string, windowsPty: XtermWindowsPty | undefined): Promise<Terminal> {
  const t = viewer(c.cols, c.from, windowsPty);
  await writeTerminal(t, history);
  t.resize(c.cols, c.to);
  return t;
}

/** The daemon's restore of the same history, replayed into a viewer configured the same way. */
async function restored(c: Case, history: string, windowsPty: XtermWindowsPty | undefined): Promise<Terminal> {
  const ring = new RingBuffer(1024 * 1024);
  ring.noteGeometry(c.cols, c.from);
  ring.write(Buffer.from(history));
  ring.noteGeometry(c.cols, c.to);
  const { data, geometry } = ring.readAllWithGeometry();
  const outcome = await generateSnapshotUnqueued({ cols: c.cols, rows: c.to, initial: data, geometry, windowsPty });
  if (!outcome.ok) throw new Error(`snapshot failed: ${outcome.reason} ${outcome.detail ?? ''}`);
  const t = viewer(c.cols, c.to, windowsPty);
  await writeTerminal(t, outcome.payload);
  return t;
}

async function compare(c: Case, windowsPty: XtermWindowsPty | undefined): Promise<void> {
  const history = seededLines(c.seed, c.lines, c.cols) + (c.tail ?? '');
  const a = await live(c, history, windowsPty);
  const b = await restored(c, history, windowsPty);
  expect(view(b)).toEqual(view(a));
  await writeTerminal(a, AFTER);
  await writeTerminal(b, AFTER);
  expect(view(b)).toEqual(view(a));
}

function suite(backend: 'xterm' | 'rust'): void {
  afterEach(() => { vi.unstubAllEnvs(); });
  const stub = () => {
    if (backend === 'xterm') { vi.stubEnv('WMUX_RUST_SNAPSHOT', 'off'); return; }
    vi.stubEnv('WMUX_RUST_SNAPSHOT', 'ansi');
    vi.stubEnv('WMUX_RUST_SNAPSHOT_MODULE', modulePath);
  };
  const delivered = () => {
    if (backend === 'rust') expect(getAnsiSnapshotBackendDiagnostics().last).toEqual({ backend: 'rust', reason: 'native' });
  };

  for (const c of CASES) {
    it(`ConPTY: ${c.name}`, async () => {
      stub();
      await compare(c, CONPTY);
      delivered();
    });
    it(`no ConPTY: ${c.name}`, async () => {
      stub();
      await compare(c, undefined);
      delivered();
    });
  }

  it('the two rules really give different viewports on the cases marked so', async () => {
    for (const c of CASES) {
      const history = seededLines(c.seed, c.lines, c.cols) + (c.tail ?? '');
      const withMode = view(await live(c, history, CONPTY));
      const without = view(await live(c, history, undefined));
      expect(JSON.stringify(withMode) !== JSON.stringify(without), c.name).toBe(c.rulesDiffer);
    }
  });
}

describe('restore snapshot after a taller pane (xterm backend)', () => suite('xterm'));
describe.skipIf(!available)('restore snapshot after a taller pane (Rust backend)', () => suite('rust'));

describe('daemon.serializeSession carries the session\'s ConPTY mode', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('restores a taller ConPTY pane as its viewer shows it', async () => {
    vi.stubEnv('WMUX_RUST_SNAPSHOT', 'off');
    const c = CASES[0];
    const history = seededLines(c.seed, c.lines, c.cols);
    const ring = new RingBuffer(1024 * 1024);
    ring.noteGeometry(c.cols, c.from);
    ring.write(Buffer.from(history));
    ring.noteGeometry(c.cols, c.to);
    const out = await serializeSession({ ringBuffer: ring, outputModes: null, cols: c.cols, rows: c.to, windowsPty: CONPTY }, 1000, () => undefined);
    if (out.mode !== 'snapshot') throw new Error(`no snapshot: ${out.reason}`);
    const b = viewer(c.cols, c.to, CONPTY);
    await writeTerminal(b, Buffer.from(out.payloadBase64, 'base64'));
    expect(view(b)).toEqual(view(await live(c, history, CONPTY)));
  });
});

describe('a prompt that wraps, in a pane that changes its width', () => {
  type Step = { data: string } | { cols: number; rows: number } | { reply: string } | { at: string; typed: string };
  const { sessions } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'conptyPromptResize.json'), 'utf8')) as {
    sessions: Array<{ name: string; cols: number; rows: number; steps: Step[] }>;
  };

  it.each(sessions)('$name: the prompt stays whole, the input stands behind it, and so does the cursor', async ({ cols, rows, steps }) => {
    const t = viewer(cols, rows, CONPTY);
    const replies: string[] = [];
    t.onData((data) => { if (data.endsWith('R')) replies.push(data); });
    for (const step of steps) {
      if ('cols' in step) t.resize(step.cols, step.rows);
      else if ('data' in step) await writeTerminal(t, step.data);
      else if ('reply' in step) expect(replies.shift(), 'the cursor ConPTY is told').toBe(step.reply);
      else {
        const b = t.buffer.active;
        const cells = (from: number, to: number): string => {
          let s = '';
          for (let y = from; y < b.length && y <= to; y++) s += b.getLine(y)?.translateToString(true, 0, y === b.baseY + b.cursorY && to === y ? b.cursorX : undefined) ?? '';
          return s.replace(/ /g, '');
        };
        const cursorRow = b.baseY + b.cursorY;
        const input = step.typed.replace(/ /g, '');
        // Up to the cursor: the folder's last letters, the prompt's end, the input.
        expect(cells(Math.max(0, cursorRow - 4), cursorRow), step.at).toMatch(new RegExp(`(one-row|that-fits|\uc774\ub984)>${input}$`));
      }
    }
  });
});
