// The native interpreter reads a PTY chunk's own bytes (feedChunk) exactly as
// it reads the chunk's text (feed), and both as the JS tracker does: the same
// modes, mode offsets (preamble) and OSC events, wherever the stream is cut.
// The bridge feeds the bytes; the text path stays for PTYs without native
// chunks and for recovered history.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OutputInterpreter } from '../OutputInterpreter';
import { loadNativeTerminalCore, nativeCorePath, type NativeOutputChunk } from '../../shared/nativeTerminalCore';

const available = fs.existsSync(nativeCorePath());
// As in src/test-utils/requireRustEngine.ts: on CI a missing module fails, it never skips.
const promised = process.env.WMUX_REQUIRE_RUST_CORE === '1'
  || (Boolean(process.env.CI) && process.env.WMUX_TERMINAL_CORE_NOT_NEEDED !== '1');

const MODES = [1, 7, 25, 47, 1047, 1049, 1000, 1002, 1003, 1005, 1006, 1015, 1004, 2004];
const ESC = '\x1b';
const BEL = '\x07';
const ST = `${ESC}\\`;
// Over the 256-unit mode carry, with surrogate pairs (🙂) and Hangul in it.
const FILLER = '한글 🙂 output '.repeat(24);

/** Each mode sequence, OSC terminator and reset the trackers read, with text around them. */
const STREAM = [
  'boot 🙂\r\n', `${ESC}[?1049h${ESC}[?2004h`, FILLER, `${ESC}[?1000;1006h`,
  `${ESC}]133;A${BEL}prompt 🙂> `, `${ESC}]133;B${ST}`, `${ESC}]7;file://host/한글/dir${BEL}`,
  FILLER, `${ESC}]0;title 🙂${ST}`, `${ESC}[?25l${ESC}[?1h`, `${ESC}[!p`, `${ESC}[?1004h`,
  FILLER, `${ESC}]133;D;0${BEL}`, `${ESC}[?1049l`, `${ESC}c`, `${ESC}[?47h${ESC}[?7l`, '🙂 tail',
].join('');

function chunkOf(text: string): NativeOutputChunk {
  const Decoder = loadNativeTerminalCore('pty-v1').NativeOutputDecoder;
  if (!Decoder) throw new Error('The terminal core has no output decoder');
  return new Decoder().feed(Buffer.from(text), true);
}

type Lane = { name: string; interpreter: OutputInterpreter; events: string[]; end: number; feed(piece: string): void };

function lanes(): Lane[] {
  const make = (name: string, backend: 'node' | 'rust', feed: (p: OutputInterpreter, piece: string, end: number) => void): Lane => {
    const lane: Lane = {
      name, interpreter: new OutputInterpreter(backend), events: [], end: 0,
      feed(piece) { lane.end += Buffer.byteLength(piece); feed(lane.interpreter, piece, lane.end); },
    };
    lane.interpreter.onOsc((e) => lane.events.push(`${e.code}:${e.data}`));
    return lane;
  };
  return [
    make('js tracker', 'node', (p, piece, end) => p.feed(piece, end)),
    make('native text', 'rust', (p, piece, end) => p.feed(piece, end)),
    make('native bytes', 'rust', (p, piece, end) => {
      const chunk = chunkOf(piece);
      try { p.feed(piece, end, chunk); } finally { chunk.dispose(); }
    }),
  ];
}

/** What a reader of the interpreter sees: every tracked mode, the alternate screen, preambles and events. */
function state(lane: Lane, starts: number[]) {
  const m = lane.interpreter.modes;
  return {
    modes: MODES.map((mode) => m.isSet(mode)),
    alt: m.altScreen,
    preambles: starts.map((start) => m.preamble(start)),
    events: [...lane.events],
  };
}

function run(pieces: string[]) {
  const all = lanes();
  const [js, text, bytes] = all;
  expect(text.interpreter.backend).toBe('rust');
  expect(bytes.interpreter.backend).toBe('rust');
  for (const piece of pieces) {
    for (const lane of all) lane.feed(piece);
    const starts = [0, Math.floor(js.end / 2), js.end];
    const expected = state(js, starts);
    expect(state(text, starts), `native text after ${JSON.stringify(piece.slice(0, 24))}`).toEqual(expected);
    expect(state(bytes, starts), `native bytes after ${JSON.stringify(piece.slice(0, 24))}`).toEqual(expected);
  }
  for (const lane of all) lane.interpreter.dispose();
  return js.events;
}

/** A cut never splits a surrogate pair: a decoded chunk always holds whole characters. */
const cuttable = (text: string, at: number) => !(text.charCodeAt(at - 1) >= 0xd800 && text.charCodeAt(at - 1) <= 0xdbff);

describe.runIf(available || promised)('native output interpreter: chunk bytes = chunk text = JS tracker', () => {
  it('reads the whole stream in one chunk the same way', () => {
    const events = run([STREAM]);
    // The stream does carry events, so the comparison is not vacuous.
    expect(events).toEqual(['133:A', '133:B', '7:file://host/한글/dir', '0:title 🙂', '133:D;0']);
  });

  it('agrees at every two-chunk cut, including an ESC, an OSC introducer or ST split across chunks', () => {
    for (let at = 1; at < STREAM.length; at++) {
      if (!cuttable(STREAM, at)) continue;
      run([STREAM.slice(0, at), STREAM.slice(at)]);
    }
  });

  it('agrees on many chunks cut at random', () => {
    let seed = 0x3606;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    for (let round = 0; round < 200; round++) {
      const pieces: string[] = [];
      let from = 0;
      while (from < STREAM.length) {
        let to = Math.min(STREAM.length, from + 1 + (next() % 40));
        while (to < STREAM.length && !cuttable(STREAM, to)) to++;
        pieces.push(STREAM.slice(from, to));
        from = to;
      }
      run(pieces);
    }
  });
});
