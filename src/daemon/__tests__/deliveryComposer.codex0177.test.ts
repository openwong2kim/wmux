// Codex CLI 0.177 draws its composer between two rules, the placeholder dim.
// The delivery frame is that output replayed into a headless terminal, as
// the daemon reads it before typing a message (deliveryPresence.ts).
import { describe, expect, it } from 'vitest';
import { deliveryFrameOf, frameShowsPaste, readComposer, type DeliveryPhase } from '../deliveryComposer';
import { RingBuffer } from '../RingBuffer';
import { OutputModeTracker } from '../util/outputModeTracker';
import { queuedScreenText } from '../queuedSessionText';
import { chatScreenRowsOf, codexComposerEmpty } from '../transcript/deliverChatPrompt';
import { CODEX_0177_EMPTY_COMPOSER, CODEX_0177_SIZE } from './fixtures/codex0177Composer';

async function screen(bytes: string) {
  const ring = new RingBuffer(1 << 20, 'node');
  const modes = new OutputModeTracker();
  ring.write(Buffer.from(bytes));
  modes.feed(bytes, ring.totalBytesWritten);
  const session = { meta: { ...CODEX_0177_SIZE }, ringBuffer: ring, bridge: { outputModes: modes } };
  const outcome = await queuedScreenText({ getSession: () => session }, 'pane', true, { keepUnknown: true });
  if (!outcome?.ok) throw new Error('screen read failed');
  return outcome;
}

async function read(bytes: string, phase: DeliveryPhase = 'paste') {
  const outcome = await screen(bytes);
  return readComposer(deliveryFrameOf(outcome.rows, outcome.rowsBelowCursor), 'codex', phase);
}

describe('Codex 0.177 composer, from a recorded frame', () => {
  it('reads the empty composer, its dim placeholder and the rule under it, as plain', async () => {
    expect((await read(CODEX_0177_EMPTY_COMPOSER)).verdict).toBe('plain');
    expect((await read(CODEX_0177_EMPTY_COMPOSER, 'enter')).verdict).toBe('plain');
  });

  it('reads text typed over the placeholder as a draft', async () => {
    // Codex replaces the placeholder with the typed text, undimmed.
    const typed = `${CODEX_0177_EMPTY_COMPOSER}\x1b[28;3H\x1b[0m\x1b[Kfix the build`;
    expect((await read(typed)).verdict).toBe('busy');
  });

  it('reads a second draft line between the prompt and the rule as a draft', async () => {
    // The composer one row taller: an empty prompt row, a draft's second line,
    // the rule, the hint where it was. Only the second line holds text.
    const rule = `\x1b[38;5;244m${'─'.repeat(100)}\x1b[0m`;
    const twoLines = `${CODEX_0177_EMPTY_COMPOSER}\x1b[0m`
      + `\x1b[26;1H\x1b[K${rule}\x1b[27;1H\x1b[K\x1b[1m›\x1b[22m`
      + `\x1b[28;1H\x1b[K  second line\x1b[29;1H\x1b[K${rule}`;
    expect((await read(twoLines)).verdict).toBe('busy');
  });

  it('sees a paste in the box at the Enter, the rule under it not counted as input', async () => {
    const pasted = `${CODEX_0177_EMPTY_COMPOSER}\x1b[28;3H\x1b[0m\x1b[Khello`;
    const outcome = await screen(pasted);
    const frame = deliveryFrameOf(outcome.rows, outcome.rowsBelowCursor);
    expect(frameShowsPaste(frame, { probe: 'hello', text: 'hello' })).toBe(true);
    expect(frameShowsPaste(frame, { probe: 'other', text: 'other' })).toBe(false);
  });

  it('the Chat view send reads the same empty composer as empty, and a draft as not', async () => {
    expect(codexComposerEmpty(chatScreenRowsOf((await screen(CODEX_0177_EMPTY_COMPOSER)).rows))).toBe(true);
    const typed = `${CODEX_0177_EMPTY_COMPOSER}\x1b[28;3H\x1b[0m\x1b[Kfix the build`;
    expect(codexComposerEmpty(chatScreenRowsOf((await screen(typed)).rows))).toBe(false);
  });

  it('on Codex 0.156–0.163, which draws no rule, a paste or draft line of ─ is still the box\'s text', () => {
    const footer = '  gpt-5 medium · ~/project';
    const hint = '  ? for shortcuts';
    const dashes = '─'.repeat(20);
    const pasted = deliveryFrameOf([{ text: '› hello' }, { text: `  ${dashes}` }, { text: footer }, { text: hint }], 0);
    expect(frameShowsPaste(pasted, { probe: 'hello', text: `hello\n${dashes}` })).toBe(true);
    const draft = deliveryFrameOf([{ text: '›' }, { text: `  ${dashes}` }, { text: footer }, { text: hint }], 0);
    expect(readComposer(draft, 'codex', 'paste').verdict).toBe('busy');
  });
});
