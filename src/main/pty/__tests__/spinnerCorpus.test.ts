// What every reader of an agent's "turn is running" screen row decides today:
// the corpus the spinner/working patterns are moved under (#1904, screen
// detection as data). Recorded once from the patterns as they were, then
// compared byte for byte.
//
// Readers:
//   - chatScreenGate's running-turn row (Claude's spinner row, Codex's status
//     row) and Claude's Stop-hook row, which gate a chat send and a Stop;
//   - the Codex provider-wait scanner's "a live status row ends the wait";
//   - the detector's running lines for Qwen Code and agy, seeded as each.
// Over every recorded screen (screenCorpus), the running-turn screens, the
// Codex 0.177 turn captures, the usage-limit screens and idle screens as
// negatives, and synthetic screens on each pattern's edges.

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AgentDetector, type AgentSlug } from '../AgentDetector';
import { screenShowsRunningTurn, screenShowsTurnEnding } from '../../../daemon/transcript/chatScreenGate';
import { CodexProviderWaitScanner } from '../../../shared/providerWait';
import { generateTextSnapshot } from '../../../daemon/HeadlessSnapshot';
import { CODEX_0177_IDLE, CODEX_0177_TURN_START, CODEX_0177_TURN_SIZE } from '../../../daemon/__tests__/fixtures/codex0177Turn';
import runningTurnScreens from '../../../daemon/transcript/__tests__/fixtures/running-turn-screens.json';
import { captures } from './screenCorpus';

interface Screen { name: string; rows: readonly string[] }

const LIMIT_FIXTURES = path.resolve(__dirname, '..', '..', '..', 'daemon', 'usageLimit', '__tests__', 'fixtures');

/** Screens built to sit on each running-row pattern's edges. */
const SYNTHETIC: readonly Screen[] = [
  // Claude Code: glyph, gerund ending in `…`, a counter of time or tokens.
  ...[
    '✻ Embellishing… (1s · ↓ 25 tokens · thinking with medium effort)',
    '✢ Ruminating… (8s · ↓ 238 tokens)',
    '✢ Onioning… (running UserPromptSubmit hook · 0s)',
    '✶ Pondering… (2m 3s)',
    '✳Thinking…(1h)',
    '✽ Working… (1.2k tokens)',
    '✻ Worked for 12s',
    '✻ Brewed for 0s · done 1:31 PM',
    '✻ Embellishing (1s)',
    '* Embellishing… (1s)',
    '✢ Musing… (running Stop hooks… 0/2 · 2s)',
    '  running Stop hook',
    'running stop hooks',
  ].map((row) => ({ name: `claude:${row}`, rows: ['', row, ''] })),
  // Codex: `• Working (1s • esc to interrupt)`, and the provider-wait form.
  ...[
    '• Working (1s • esc to interrupt)',
    '• Working (1s • ESC TO INTERRUPT)   ',
    '• Thinking about it (12s • esc to interrupt)',
    'Working (0s • esc to interrupt)',
    '◦ Working (3m 2s • esc to interrupt)',
    '• Exploring (1h 2m 3s • 12k tokens • esc to interrupt)',
    '• Working (1s • esc to interrupt) trailing',
    '• Working (1s)',
    'Reconnecting... 2/5 (4s • esc to interrupt)',
    '■ stream error: retries exhausted',
    '  • Working (1s • esc to interrupt)',
  ].map((row) => ({ name: `codex:${row}`, rows: ['', row, ''] })),
  // Qwen Code spinner and agy's working row.
  ...[
    '⠸ Thinking... (1s · ↓ 8 tokens · esc to cancel)',
    '⠸ Thinking... (2m · esc to cancel)',
    '⠸ Waiting for user confirmation...',
    '(esc to cancel)',
    'esc to cancel',
    '  esc to cancel the request',
    'press esc to cancel',
  ].map((row) => ({ name: `qwen-agy:${row}`, rows: [row] })),
  // Idle screens: no running row anywhere.
  { name: 'idle:claude', rows: ['  done.', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'] },
  { name: 'idle:codex', rows: ['› Ask Codex to do anything', '', '  GPT-6.1-Sol low · ~/work', '  ? for shortcuts'] },
];

/** Agents whose detector profile has a running line, and a neighbour. */
const LINE_SLUGS: readonly AgentSlug[] = ['qwen', 'agy', 'gemini'];

async function render(raw: string, size: { cols: number; rows: number }): Promise<string[]> {
  const out = await generateTextSnapshot({ cols: size.cols, rows: size.rows, scrollback: 0, initial: Buffer.from(raw) });
  if (!out.ok) throw new Error('the capture did not render');
  return out.rows.map((row) => row.text);
}

async function screens(): Promise<Screen[]> {
  const out: Screen[] = (await captures()).map(({ name, rows }) => ({ name, rows }));
  for (const [key, value] of Object.entries(runningTurnScreens as Record<string, unknown>)) {
    const rows = (value as { rows?: string[] }).rows;
    if (rows) out.push({ name: `running-turn/${key}`, rows });
  }
  for (const file of fs.readdirSync(LIMIT_FIXTURES).filter((f) => f.endsWith('.json')).sort()) {
    out.push({ name: `usage-limit/${file}`, rows: JSON.parse(fs.readFileSync(path.join(LIMIT_FIXTURES, file), 'utf8')).screen });
  }
  out.push({ name: 'codex-0177/idle', rows: await render(CODEX_0177_IDLE, CODEX_0177_TURN_SIZE) });
  out.push({ name: 'codex-0177/turn-start', rows: await render(CODEX_0177_IDLE + CODEX_0177_TURN_START, CODEX_0177_TURN_SIZE) });
  out.push(...SYNTHETIC.map((s) => ({ ...s, name: `synthetic/${s.name}` })));
  return out;
}

function runningLines(slug: AgentSlug, rows: readonly string[]) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  det.seedTrustedIdentity(slug, det.getIdentityEpoch());
  det.feed(`${rows.join('\r\n')}\r\n`);
  return events.mock.calls.map(([event]) => event);
}

/** The rows (trimmed, as the scanner is fed) that end a running provider wait. */
function waitEnders(rows: readonly string[]): number[] {
  return rows.flatMap((row, i) => {
    const scanner = new CodexProviderWaitScanner();
    scanner.feed('Reconnecting... 2/5 (4s • esc to interrupt)');
    scanner.feed('└ high demand');
    const next = scanner.feed(row.trim());
    return next && next.wait === null ? [i] : [];
  });
}

function readings(screen: Screen) {
  const lines: Record<string, unknown> = {};
  for (const slug of LINE_SLUGS) lines[slug] = runningLines(slug, screen.rows);
  return {
    gate: {
      claudeRunning: screenShowsRunningTurn(screen.rows, 'claude'),
      codexRunning: screenShowsRunningTurn(screen.rows, 'codex'),
      claudeEnding: screenShowsTurnEnding(screen.rows, 'claude'),
    },
    waitEnders: waitEnders(screen.rows),
    lines,
  };
}

describe('running-turn readings over every recorded and edge screen', () => {
  it('match the recorded corpus', async () => {
    const all = await screens();
    const result: Record<string, unknown> = {};
    for (const screen of all) result[screen.name] = readings(screen);
    // Each reader must be exercised both ways, or the corpus proves nothing.
    const json = JSON.stringify(result);
    for (const fragment of ['"claudeRunning":true', '"claudeRunning":false', '"codexRunning":true', '"codexRunning":false',
      '"claudeEnding":true', '"claudeEnding":false', '"message":"Working"']) {
      expect(json).toContain(fragment);
    }
    expect(Object.values(result).some((r) => (r as { waitEnders: number[] }).waitEnders.length > 0)).toBe(true);
    await expect(`${JSON.stringify(result, null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/spinnerCorpus.json');
  }, 180_000);
});
