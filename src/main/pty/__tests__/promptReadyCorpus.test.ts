// What every reader of an agent's "ready for a prompt" screen decides today:
// the corpus the prompt-ready patterns are moved under (#1904, screen
// detection as data). Recorded once from the patterns as they were, then
// compared byte for byte.
//
// Readers:
//   - the detector's `<slug>>` prompt lines, seeded as each agent;
//   - deliverChatPrompt's composer checks, which decide when a message is
//     typed into a pane (Claude's and Codex's empty, visible and unseen
//     composer, its rows, Codex's closing rule);
//   - the folder-trust watch's "Gemini/Qwen composer is up" check.
// Over every recorded screen (screenCorpus), the composer captures, and
// synthetic screens built to sit on each pattern's edges.

import { describe, expect, it, vi } from 'vitest';
import { AgentDetector, type AgentSlug } from '../AgentDetector';
import {
  claudeComposerEmpty, claudeComposerRows, claudeComposerUnseen, claudeComposerVisible,
  codexComposerEmpty, codexComposerVisible, isCodexClosingRule, type ChatScreenRows,
} from '../../../daemon/transcript/deliverChatPrompt';
import { watchFolderTrust } from '../../../shared/agentFirstRun';
import { generateTextSnapshot } from '../../../daemon/HeadlessSnapshot';
import { CODEX_0177_EMPTY_COMPOSER, CODEX_0177_SIZE } from '../../../daemon/__tests__/fixtures/codex0177Composer';
import { CODEX_0177_IDLE, CODEX_0177_TURN_START, CODEX_0177_TURN_SIZE } from '../../../daemon/__tests__/fixtures/codex0177Turn';
import runningTurnScreens from '../../../daemon/transcript/__tests__/fixtures/running-turn-screens.json';
import { captures } from './screenCorpus';

interface Screen { name: string; rows: readonly string[]; undimmed?: readonly string[]; unknown?: readonly string[] }

const RULE = '─'.repeat(40);

/** Screens built to sit on each prompt-ready pattern's edges. */
const SYNTHETIC: readonly Screen[] = [
  // Claude Code 2.1: the prompt row between two rules.
  { name: 'claude-empty', rows: ['  done.', RULE, '❯ ', RULE, '  ? for shortcuts'] },
  { name: 'claude-empty-bare', rows: ['  done.', RULE, '❯', RULE] },
  { name: 'claude-suggestion', rows: ['  done.', RULE, '❯ Try "write a test"', RULE] },
  { name: 'claude-suggestion-undimmed', rows: ['  done.', RULE, '❯ fix the failing build', RULE], undimmed: ['  done.', RULE, '❯', RULE] },
  { name: 'claude-typed', rows: ['  done.', RULE, '❯ hello there', RULE] },
  { name: 'claude-typed-undimmed', rows: ['  done.', RULE, '❯ hello there', RULE], undimmed: ['  done.', RULE, '❯ hello there', RULE] },
  { name: 'claude-draft-two-rows', rows: ['  done.', RULE, '❯ first line', '  second line', RULE] },
  { name: 'claude-draft-unindented', rows: ['  done.', RULE, '❯ first line', 'second line', RULE] },
  { name: 'claude-labeled-rule', rows: ['  done.', `${'─'.repeat(30)} my-session ─`, '❯ ', '─'.repeat(43)] },
  { name: 'claude-labeled-rule-wrong-width', rows: ['  done.', `${'─'.repeat(30)} my-session ─`, '❯ ', '─'.repeat(40)] },
  { name: 'claude-short-rule', rows: ['  done.', '───────', '❯ ', '───────'] },
  { name: 'claude-no-rule-below', rows: ['  done.', RULE, '❯ '] },
  { name: 'claude-prompt-in-output', rows: ['❯ an old prompt', '  its reply', RULE, '❯ ', RULE] },
  { name: 'claude-unseen-row', rows: ['  done.', RULE, '❯ ', RULE], unknown: ['', RULE, '', ''] },
  { name: 'claude-prompt-no-space', rows: ['  done.', RULE, '❯x', RULE] },
  // Codex 0.156–0.163: `›` prompt, footer, shortcut hint.
  { name: 'codex-placeholder', rows: ['› Ask Codex to do anything', '', '  GPT-6.1-Sol low · ~/work', '  ? for shortcuts'] },
  { name: 'codex-placeholder-padded', rows: ['  › Ask Codex to do anything   ', '', '  GPT-6.1-Sol low · ~/work'] },
  { name: 'codex-draft', rows: ['› fix the bug', '', '  GPT-6.1-Sol low · ~/work', '  ? for shortcuts'] },
  { name: 'codex-draft-undimmed-empty', rows: ['› Ask Codex to do anything', '', '  GPT-6.1-Sol low · ~/work'], undimmed: ['›', '', '  GPT-6.1-Sol low · ~/work'] },
  { name: 'codex-bare-prompt', rows: ['›', '', '  GPT-6.1-Sol low · /tmp/x'] },
  { name: 'codex-windows-footer', rows: ['› Ask Codex to do anything', '', '  GPT-6.1-Sol low · C:\\work'] },
  { name: 'codex-footer-blank-hint-only', rows: ['› Ask Codex to do anything', '', '', '  ← for agents · ? for shortcuts'] },
  { name: 'codex-hint-cut', rows: ['› Ask Codex to do anything', '', '  ? for shortcu'] },
  { name: 'codex-hint-warning', rows: ['› Ask Codex to do anything', '', '  ? for shortcut   ⚠ 2 warnings · f2 to view'] },
  { name: 'codex-scrolled-hint', rows: ['› Ask Codex to do anything', '', '  New activity · enter/esc latest · ? shortcuts'] },
  { name: 'codex-scrolled-hint-draft', rows: ['› draft', '', '  New activity · esc latest'] },
  { name: 'codex-two-prompts', rows: ['› an old prompt', '  reply', '› Ask Codex to do anything', '', '  GPT-6.1-Sol low · ~/work'] },
  { name: 'codex-no-footer', rows: ['› Ask Codex to do anything', '', '  just some text'] },
  { name: 'codex-closing-rule', rows: [RULE, '› Ask Codex to do anything', RULE, '  GPT-6.1-Sol low · ~/work'] },
  { name: 'codex-closing-rule-indented', rows: [RULE, '› draft', `  ${RULE}`, '  GPT-6.1-Sol low · ~/work'] },
  // Gemini CLI / Qwen Code composer (the folder-trust watch's "ready").
  { name: 'gemini-composer', rows: ['╭──────────────╮', '│ >   Type your message or @path/to/file │', '╰──────────────╯'] },
  { name: 'gemini-composer-wrapped', rows: ['│ >   Type your message or │', '│ @path/to/file │'] },
  { name: 'gemini-composer-cut', rows: ['│ >   Type your message │'] },
  // The `<slug>>` prompt lines, alone on a screen.
  ...['aider>', 'codex>', 'gemini>', 'opencode>', 'copilot>', 'codex> ', 'codex>x', ' codex>', 'codex >', '>'].map((line) => ({ name: `line:${line}`, rows: [line] })),
];

/** Agents whose detector profile has a prompt-ready line, and their neighbours. */
const LINE_SLUGS: readonly AgentSlug[] = ['aider', 'codex', 'gemini', 'opencode', 'copilot', 'claude', 'qwen'];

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
  out.push({ name: 'codex-0177/empty-composer', rows: await render(CODEX_0177_EMPTY_COMPOSER, CODEX_0177_SIZE) });
  out.push({ name: 'codex-0177/idle', rows: await render(CODEX_0177_IDLE, CODEX_0177_TURN_SIZE) });
  out.push({ name: 'codex-0177/turn-start', rows: await render(CODEX_0177_IDLE + CODEX_0177_TURN_START, CODEX_0177_TURN_SIZE) });
  out.push(...SYNTHETIC.map((s) => ({ ...s, name: `synthetic/${s.name}` })));
  return out;
}

function chatRows(screen: Screen): ChatScreenRows {
  const rows = [...screen.rows] as string[] & { undimmed?: readonly string[]; unknown?: readonly string[] };
  if (screen.undimmed) rows.undimmed = screen.undimmed;
  if (screen.unknown) rows.unknown = screen.unknown;
  return rows;
}

function promptLine(slug: AgentSlug, rows: readonly string[]) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  det.seedTrustedIdentity(slug, det.getIdentityEpoch());
  det.feed(`${rows.join('\r\n')}\r\n`);
  return events.mock.calls.map(([event]) => event);
}

async function trustWatch(rows: readonly string[]) {
  let reads = 0;
  const outcome = await watchFolderTrust('pty-1', {
    readScreen: async () => { reads++; return rows.join('\n'); },
    sendKey: async () => undefined,
  }, { sleep: async () => undefined, now: () => (reads >= 2 ? 1e12 : 0), log: () => undefined });
  return { outcome, reads };
}

async function readings(screen: Screen) {
  const rows = chatRows(screen);
  const lines: Record<string, unknown> = {};
  for (const slug of LINE_SLUGS) lines[slug] = promptLine(slug, screen.rows);
  // As its callers ask it: the row under a prompt row against the row over it.
  const closingRules = screen.rows.flatMap((_row, i) => (i > 0 && i + 1 < screen.rows.length && isCodexClosingRule(screen.rows[i + 1], screen.rows[i - 1]) ? [i] : []));
  return {
    lines,
    deliver: {
      claudeEmpty: claudeComposerEmpty(rows),
      claudeUnseen: claudeComposerUnseen(rows),
      claudeVisible: claudeComposerVisible(rows),
      claudeRows: claudeComposerRows(rows),
      codexVisible: codexComposerVisible(rows),
      codexEmpty: codexComposerEmpty(rows),
      closingRules,
    },
    trustWatch: await trustWatch(screen.rows),
  };
}

describe('prompt-ready readings over every recorded and edge screen', () => {
  it('match the recorded corpus', async () => {
    const all = await screens();
    const result: Record<string, unknown> = {};
    for (const screen of all) result[screen.name] = await readings(screen);
    // Each family must be exercised both ways, or the corpus proves nothing.
    const json = JSON.stringify(result);
    for (const fragment of ['"claudeEmpty":true', '"claudeEmpty":false', '"codexEmpty":true', '"codexEmpty":false',
      '"codexVisible":true', '"claudeVisible":true', '"message":"Waiting for input"', '"reads":1', '"reads":2']) {
      expect(json).toContain(fragment);
    }
    expect(Object.values(result).some((r) => (r as { deliver: { closingRules: number[] } }).deliver.closingRules.length > 0)).toBe(true);
    await expect(`${JSON.stringify(result, null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/promptReadyCorpus.json');
  }, 180_000);
});
