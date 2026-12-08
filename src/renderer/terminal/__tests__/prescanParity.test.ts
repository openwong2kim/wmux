// The output pre-scans (escape splitter, keyboard fold, mention gate, DEC 2026
// resolve, screen switch) against copies of the scans they replaced, run side
// by side on the recorded PTY output cut at random points and on seeded runs
// of the sequences each one looks for.
// @wmux-lane unit — string scans only: `win32` here is the keyboard fold's
// win32-input-mode flag, and no OS can change what these functions return.
import { describe, expect, it } from 'vitest';
import { loadPtyChunkFixture, ptyChunkFixtureNames } from '../../../daemon/__fixtures__/pty-chunks/load';
import { IncompleteEscapeSplitter, splitIncompleteEscape } from '../../../shared/incompleteEscape';
import {
  foldRemoteKeyboardState, INITIAL_REMOTE_KEYBOARD_STATE, type RemoteKeyboardState,
} from '../../components/Remote/keyboardProtocol';
import { createPasteGateState, notePtyOutput } from '../../hooks/channelMentionPasteGate';
import { screenAfter } from '../../../main/ipc/handlers/replayResetGate';
import { resolveSyncOpen } from '../terminalOutputScheduler';

// ---- The scans as they were (copied verbatim where they were inline) -------

const enum S { Ground, Esc, EscIntermediate, Csi, String, StringEsc }

function advance(state: S, c: number): S {
  switch (state) {
    case S.Ground:
      return c === 0x1b ? S.Esc : S.Ground;
    case S.Esc:
      if (c === 0x5b) return S.Csi;
      if (c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) return S.String;
      if (c >= 0x20 && c <= 0x2f) return S.EscIntermediate;
      return S.Ground;
    case S.EscIntermediate:
      if (c >= 0x20 && c <= 0x2f) return S.EscIntermediate;
      if (c === 0x1b) return S.Esc;
      return S.Ground;
    case S.Csi:
      if ((c >= 0x30 && c <= 0x3f) || (c >= 0x20 && c <= 0x2f)) return S.Csi;
      if (c >= 0x40 && c <= 0x7e) return S.Ground;
      if (c === 0x1b) return S.Esc;
      if (c === 0x18 || c === 0x1a) return S.Ground;
      return S.Csi;
    case S.String:
      if (c === 0x07) return S.Ground;
      if (c === 0x1b) return S.StringEsc;
      if (c === 0x18 || c === 0x1a) return S.Ground;
      return S.String;
    case S.StringEsc:
      if (c === 0x5c) return S.Ground;
      return advance(S.Esc, c);
  }
}

function oldSplit(data: string): { complete: string; pending: string } {
  if (!data) return { complete: '', pending: '' };
  let state = S.Ground;
  let lastGround = -1;
  for (let i = 0; i < data.length; i++) {
    state = advance(state, data.charCodeAt(i));
    if (state === S.Ground) lastGround = i;
  }
  if (state === S.Ground) return { complete: data, pending: '' };
  return { complete: data.slice(0, lastGround + 1), pending: data.slice(lastGround + 1) };
}

class OldSplitter {
  private state = S.Ground;
  private held = '';
  constructor(private readonly maxHeld = Infinity) {}
  push(data: string): string {
    let state = this.state;
    let lastGround = -1;
    for (let i = 0; i < data.length; i++) {
      state = advance(state, data.charCodeAt(i));
      if (state === S.Ground) lastGround = i;
    }
    this.state = state;
    if (lastGround === -1) {
      this.held += data;
      if (this.held.length > this.maxHeld) this.held = '';
      return '';
    }
    const out = this.held + data.slice(0, lastGround + 1);
    this.held = data.slice(lastGround + 1);
    if (this.held.length > this.maxHeld) this.held = '';
    return out;
  }
}

/* eslint-disable no-control-regex */
const KITTY_PUSH_OR_SET = /\x1b\[[>=](\d*)(?:;\d+)?u/g;
const KITTY_POP = /\x1b\[<\d*u/g;
const MODIFY_OTHER_KEYS = /\x1b\[>4;([0-2])m/g;
const DECSET_PRIVATE = /\x1b\[\?([\d;]+)([hl])/g;
const PROMPT_START = /\x1b\]133;A/g;
const CPR_SEQ_RE = /\x1b\[[0-9;?]*[Rn]/g;
const SCREEN_SWITCH = /\x1bc|\x1b\[\?([\d;]*)([hl])/g;
/* eslint-enable no-control-regex */

function oldFold(prev: RemoteKeyboardState, chunk: string, trustWin32Input: boolean): RemoteKeyboardState {
  if (!chunk.includes('\x1b')) return prev;
  let { kitty, modifyOtherKeys, win32Input } = prev;
  const events: Array<{ index: number; apply: () => void }> = [];
  for (const m of chunk.matchAll(KITTY_PUSH_OR_SET)) {
    const flags = m[1] === '' ? 0 : Number(m[1]);
    events.push({ index: m.index, apply: () => { kitty = flags > 0; } });
  }
  for (const m of chunk.matchAll(KITTY_POP)) events.push({ index: m.index, apply: () => { kitty = false; } });
  for (const m of chunk.matchAll(MODIFY_OTHER_KEYS)) {
    const level = Number(m[1]) as 0 | 1 | 2;
    events.push({ index: m.index, apply: () => { modifyOtherKeys = level; } });
  }
  for (const m of chunk.matchAll(DECSET_PRIVATE)) {
    if (!m[1].split(';').includes('9001')) continue;
    const enable = m[2] === 'h';
    if (enable && !trustWin32Input) continue;
    events.push({ index: m.index, apply: () => { win32Input = enable; } });
  }
  for (const m of chunk.matchAll(PROMPT_START)) {
    events.push({
      index: m.index,
      apply: () => ({ kitty, modifyOtherKeys, win32Input } = INITIAL_REMOTE_KEYBOARD_STATE),
    });
  }
  if (events.length === 0) return prev;
  events.sort((a, b) => a.index - b.index);
  for (const e of events) e.apply();
  const changed = kitty !== prev.kitty || modifyOtherKeys !== prev.modifyOtherKeys || win32Input !== prev.win32Input;
  return changed ? { kitty, modifyOtherKeys, win32Input } : prev;
}

/** Whether the old mention gate stamped `data` as activity. */
function oldStamps(data: string): boolean {
  if (data.indexOf('\x1b') === -1) return data.length !== 0;
  return data.replace(CPR_SEQ_RE, '').length !== 0;
}

function oldResolveSyncOpen(prevOpen: boolean, data: string): boolean {
  const lastBegin = data.lastIndexOf('\x1b[?2026h');
  const lastEnd = data.lastIndexOf('\x1b[?2026l');
  if (lastBegin === -1 && lastEnd === -1) return prevOpen;
  return lastBegin > lastEnd;
}

function oldScreenAfter(text: string, alt: boolean): boolean {
  for (const m of text.matchAll(SCREEN_SWITCH)) {
    if (m[0] === '\x1bc') alt = false;
    else if (m[1].split(';').some((p) => p === '1049' || p === '1047' || p === '47')) alt = m[2] === 'h';
  }
  return alt;
}

// ---- Inputs ----------------------------------------------------------------

/** mulberry32: seeded, so a failure replays. */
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

// The pieces the scans look for, and the ones that end or abort them.
const TOKENS = [
  '\x1b', '[', ']', '?', '>', '<', '=', ';', 'u', 'm', 'h', 'l', 'c', 'R', 'n', 'A', 'P', 'X', '_', '^', '\\', ' ', '(',
  '0', '1', '2', '4', '9001', '1049', '1047', '47', '2026', '25', '133;', '\x07', '\x18', '\x1a', 'text ', '😀', '\r\n',
  '\x1b[>1u', '\x1b[=5;1u', '\x1b[<u', '\x1b[>4;2m', '\x1b[?1;9001h', '\x1b[?9001l', '\x1b]133;A\x07', '\x1b[?1049h',
  '\x1b[?47l', '\x1bc', '\x1b[6n', '\x1b[24;80R', '\x1b[?2026h', '\x1b[?2026l', '\x1b]0;title', '\x1bP1$r', '\x1b\\',
];

function soup(next: () => number, length: number): string {
  let s = '';
  while (s.length < length) s += TOKENS[Math.floor(next() * TOKENS.length)];
  return s;
}

/** `text` cut at random points into pieces of 1 to `max` units. */
function cuts(text: string, next: () => number, max: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length;) {
    const n = 1 + Math.floor(next() * max);
    out.push(text.slice(at, at + n));
    at += n;
  }
  return out;
}

const RECORDED = ptyChunkFixtureNames().map((name) => loadPtyChunkFixture(name).chunks.map((c) => c.bytes.toString('utf8')).join(''));

/** Chunk streams: each recording cut three ways, and seeded soups. */
function streams(): string[][] {
  const out: string[][] = [];
  RECORDED.forEach((text, i) => {
    const next = rng(0xa3 + i);
    out.push(cuts(text, next, 8), cuts(text, next, 700), cuts(text, next, 16384));
  });
  for (let seed = 0; seed < 60; seed++) {
    const next = rng(0x3a0 + seed);
    out.push(cuts(soup(next, 3000), next, seed % 2 ? 6 : 120));
  }
  return out;
}

// ---- Parity ----------------------------------------------------------------

describe('the output pre-scans, against the scans they replaced', () => {
  const all = streams();

  it('runs the recordings (the skips) and soups holding every sequence the scans act on', () => {
    // The recordings (ConPTY takes) hold cursor modes and titles, no DEC 2026,
    // kitty or screen switch: they test what the scans pass over. The soups
    // test what they act on.
    expect(RECORDED.length).toBeGreaterThanOrEqual(4);
    expect(RECORDED.join('')).toContain('\x1b[?25');
    const soups = all.slice(RECORDED.length * 3).flat().join('');
    for (const piece of ['\x1b[?2026h', '\x1b[?2026l', '\x1b[>1u', '\x1b[<u', '\x1b[>4;2m', '\x1b[?1;9001h', '\x1b]133;A', '\x1b[?1049h', '\x1bc', '\x1b[24;80R']) {
      expect(soups).toContain(piece);
    }
  });

  it('splits each chunk where the old splitter did, and holds the same tail', () => {
    for (const chunks of all) {
      const [fresh, old] = [new IncompleteEscapeSplitter(), new OldSplitter()];
      const [capped, oldCapped] = [new IncompleteEscapeSplitter(64), new OldSplitter(64)];
      for (const chunk of chunks) {
        expect(splitIncompleteEscape(chunk)).toEqual(oldSplit(chunk));
        expect(fresh.push(chunk)).toBe(old.push(chunk));
        expect(capped.push(chunk)).toBe(oldCapped.push(chunk));
      }
    }
  });

  it('folds the keyboard state the old fold did, chunk by chunk', () => {
    for (const chunks of all) {
      for (const trust of [true, false]) {
        let [fresh, old] = [INITIAL_REMOTE_KEYBOARD_STATE, INITIAL_REMOTE_KEYBOARD_STATE];
        for (const chunk of chunks) {
          const nextFresh = foldRemoteKeyboardState(fresh, chunk, { trustWin32Input: trust });
          const nextOld = oldFold(old, chunk, trust);
          expect(nextFresh).toEqual(nextOld);
          // A chunk that changes nothing hands back the same object, as before.
          expect(nextFresh === fresh).toBe(nextOld === old);
          [fresh, old] = [nextFresh, nextOld];
        }
      }
    }
  });

  it('stamps activity where the old mention gate did', () => {
    for (const chunks of all) {
      for (const chunk of [...chunks, '', '\x1b[6n', '\x1b[6n\x1b[24;80R', '\x1b[6nx', 'x\x1b[6n', '\x1b[24;80R ']) {
        const state = createPasteGateState();
        notePtyOutput(state, 'p', 1, chunk);
        expect(state.lastOutputAt.has('p'), JSON.stringify(chunk)).toBe(oldStamps(chunk));
      }
    }
  });

  it('resolves DEC 2026 and the screen as the old scans did', () => {
    for (const chunks of all) {
      for (const chunk of chunks) {
        for (const prev of [true, false]) {
          expect(resolveSyncOpen(prev, chunk)).toBe(oldResolveSyncOpen(prev, chunk));
          expect(screenAfter(chunk, prev)).toBe(oldScreenAfter(chunk, prev));
        }
      }
    }
  });
});
