// What every approval reader decides today, down to the key it would press and
// the bytes it would write: the corpus the approval patterns are moved under
// (#1904, screen detection as data). Recorded once from the patterns as they
// were, then compared byte for byte.
//
// A false positive here means a keystroke lands where it should not, so every
// screen is read by the parser, the answerability and press decisions, the
// on-screen checks, the per-agent ScreenApproval readers, the chat send gate,
// the question picker, the headless answer path and the detector, and each
// moved pattern's hits and rejects are counted (approvalOriginals.ts).

import { describe, expect, it, vi } from 'vitest';
import { AgentDetector, type AgentSlug } from '../AgentDetector';
import { openLineScanner } from '../agentDetectorNative';
import {
  agyScreenApproval, claudeScreenApproval, codexScreenApproval, folderTrustScreenApproval,
  openCodeScreenApproval, piScreenApproval, qwenScreenApproval,
} from '../approvalScreen';
import {
  decisionForChoiceLabel, dialogMatchesToolCall, parsePlanPrompt, parseTerminalPrompt,
  terminalPromptAnswerability, titleSaysUnsandboxed, toolOfDialog, type ParsedTerminalPrompt,
} from '../../../daemon/approvals/terminalPromptParse';
import {
  decideApprovalPress, encodeAnswerKey, keystrokesForAgent, looksLikeApprovalPrompt,
  looksLikeChoiceOnScreen, questionOnScreen, readFolderTrustScreen,
} from '../../../daemon/approvals/approvalKeystrokes';
import { approvalOnScreen } from '../../../daemon/approvals/approvalOnScreen';
import { screenReaderKeyRow, showsOpenScreenReaderKeyRow, showsScreenReaderKeyRow } from '../../../daemon/approvals/screenReaderKeyRow';
import {
  screenBlocksChatSend, screenShowsActiveDialog, screenShowsAgentDialog, screenShowsPermissionDialog,
} from '../../../daemon/transcript/chatScreenGate';
import { askPickerOnScreen, parseAskPicker } from '../../../daemon/approvals/askPicker';
import { screenPicker } from '../../../daemon/a2aRemote/headlessAnswer';
import { APPROVAL_ORIGINALS } from './approvalOriginals';
import { captures } from './screenCorpus';

interface Screen { name: string; rows: readonly string[] }
interface Stream { name: string; chunks: readonly string[]; seed?: AgentSlug }

const RULE = '─'.repeat(60);
const CLAUDE_OPTIONS = ['❯ 1. Yes', '  2. Yes, and don\'t ask again for this command', '  3. No, and tell Claude what to do differently (esc)'];
const CLAUDE_BASH = [RULE, ' Bash command', '', '   rm -rf build', '   Remove the build folder', '', ' Do you want to proceed?', ...CLAUDE_OPTIONS, '', ' Esc to cancel · Tab to amend'];
const COMPOSER = [RULE, '❯ ', RULE, '  ? for shortcuts'];

/** Screens that must read as a live approval. */
const POSITIVE_SCREENS: readonly Screen[] = [
  { name: 'claude-bash', rows: CLAUDE_BASH },
  { name: 'claude-no-spaces', rows: [RULE, ' Bash command', '', '   ls', '', ' Doyouwanttoproceed?', ...CLAUDE_OPTIONS] },
  { name: 'claude-edit-wrapped', rows: [RULE, ' Edit file', '', ' Do you want to overwrite', ' calculator.html?', ...CLAUDE_OPTIONS] },
  { name: 'claude-edit-dashed', rows: ['╌'.repeat(40), ' Do you want to make this edit to a.ts?', '╌'.repeat(40), ...CLAUDE_OPTIONS] },
  { name: 'claude-mcp-tool', rows: [RULE, ' Allow tool use for mcp__a-b__c_d?', ...CLAUDE_OPTIONS] },
  { name: 'codex-run', rows: ['', '  Would you like to run the following command?', '', '  $ npm test', '', '› 1. Yes, proceed (y)', '  2. No, and tell Codex what to do differently (esc)', '', '  Press enter to confirm or esc to cancel'] },
  { name: 'codex-edits', rows: ['', '  Would you like to make the following edits?', '', '› 1. Yes, proceed (y)', '  2. No, and tell Codex what to do differently (esc)', '', '  Press enter to confirm or esc to cancel'] },
  { name: 'qwen-exec', rows: ['Allow execution of: npm test?', '› 1. Yes, allow once', '  2. No, suggest changes (esc)', '⠸ Waiting for user confirmation...'] },
  { name: 'qwen-apply', rows: ['Apply this change?', '› 1. Yes, allow once', '  2. No, suggest changes (esc)', '⠼ Waiting for user confirmation...'] },
  { name: 'opencode-footer', rows: ['△ Permission required', '  $ npm test', '', 'Allow once   Allow always   Reject   ctrl+f fullscreen   ⇆ select   enter confirm'] },
  { name: 'screen-reader-yes-no', rows: ['claude: I will run it.', 'Do you want to proceed?', 'Enter y/n:', 'Esc to cancel'] },
];

/** Screens that look like an approval prompt but are not one. */
const NEGATIVE_SCREENS: readonly Screen[] = [
  { name: 'prose', rows: ['⏺ Claude Code asks "Do you want to proceed?" before each Bash call.', ...COMPOSER] },
  { name: 'source-line', rows: ["  det.feed('Do you want to proceed?\\n');", "  const re = /Allow\\s*tool\\s*use\\s*for/;", ...COMPOSER] },
  { name: 'quoted-in-chat', rows: ['⏺ The dialog reads:', '  `Do you want to proceed?`', '  `❯ 1. Yes`', ...COMPOSER] },
  { name: 'grep-echo', rows: ['$ echo "Do you want to proceed?"', 'Do you want to proceed?', '$ grep -r "Allow tool use for" src', '$ '] },
  { name: 'options-only', rows: ['  2. Yes, and don\'t ask again for this command', '  3. No, and tell Claude what to do differently (esc)', ...COMPOSER] },
  { name: 'question-only', rows: [RULE, ' Bash command', '   ls', ' Do you want to proceed?'] },
  { name: 'cut-option', rows: [RULE, ' Bash command', '   ls', ' Do you want to proceed?', '❯ 1. Ye'] },
  { name: 'markdown-list', rows: ['⏺ Options:', '  1. Yes', '  2. No', ...COMPOSER] },
  { name: 'stale-answered', rows: [...CLAUDE_BASH, '⏺ Bash(rm -rf build)', '  ⎿  (no output)', ...COMPOSER] },
  { name: 'dashed-proceed', rows: ['╌╍ Do you want to proceed? ╌╍'] },
  { name: 'mcp-single-underscore', rows: [' Allow tool use for mcp__x_y'] },
  { name: 'codex-mid-sentence', rows: ['I asked: Would you like to run the following command? and it ran.', '› '] },
  { name: 'qwen-no-spinner', rows: ['Waiting for user confirmation...', '> '] },
  { name: 'opencode-footer-prose', rows: ['The footer says Allow once   Allow always   Reject   ctrl+f fullscreen   ⇆ select   enter confirm'] },
  { name: 'screen-reader-transcript', rows: ['you: what does Enter y/n: mean?', 'claude: it asks for a yes or no.'] },
];

/** Raw streams for the detector, with or without a seeded identity. */
const BANNER = 'Claude Code v2.1.172\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n';
const POSITIVE_STREAMS: readonly Stream[] = [
  { name: 'openclaude-gate', chunks: ['OpenClaude\r\n', '│ Do you want to proceed? │\r\n'] },
  { name: 'openclaude-edit-wrap', chunks: ['OpenClaude\r\n', 'Do you want to overwrite\r\ncalculator.html?\r\n'] },
  { name: 'claude-gate-question-then-options', chunks: [BANNER, `${CLAUDE_BASH.join('\r\n')}\r\n`] },
  { name: 'claude-csi-split', chunks: [BANNER, 'Do\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gproceed?\r\n❯ 1. Yes\r\n  2. No\r\n'] },
  { name: 'claude-no-spaces', chunks: [BANNER, 'Doyouwanttoproceed?\r\n❯ 1. Yes\r\n  2. No\r\n'] },
  { name: 'openclaude-no-spaces', chunks: ['OpenClaude\r\n', 'Doyouwanttoproceed?\r\n'] },
  { name: 'openclaude-edit-file', chunks: ['OpenClaude\r\n', '│ Do you want to create notes/a.ts? │\r\n'] },
  { name: 'claude-mcp-tool', chunks: [BANNER, 'Allow tool use for mcp__a-b__c_d?\r\n'] },
  { name: 'claude-chunk-split', chunks: [BANNER, 'Do you want to pro', 'ceed?\r\n❯ 1. Yes\r\n  2. No\r\n'] },
  { name: 'openclaude-chunk-split', chunks: ['OpenClaude\r\n', 'Allow tool use for B', 'ash?\r\n'] },
  { name: 'codex-seeded', seed: 'codex', chunks: ['  Would you like to run the following command?\r\n'] },
  { name: 'codex-seeded-edits', seed: 'codex', chunks: ['  Would you like to make the following edits?\r\n'] },
  { name: 'qwen-seeded', seed: 'qwen', chunks: ['\u001b[?2026h⠸ Waiting for user confirmation...\r\n\u001b[?2026l'] },
];
/** Recorded only: a Claude gate that another agent's banner took over before the question. */
const OBSERVED_STREAMS: readonly Stream[] = [
  { name: 'claude-gate-then-aider', chunks: [BANNER, 'aider v0.86.1\r\n', 'Do you want to proceed?\r\n'] },
];
const NEGATIVE_STREAMS: readonly Stream[] = [
  { name: 'claude-on-gemini', seed: 'gemini', chunks: ['Do you want to proceed?\r\n❯ 1. Yes\r\n'] },
  { name: 'claude-on-opencode', seed: 'opencode', chunks: ['Do you want to proceed?\r\nAllow tool use for Bash?\r\n'] },
  { name: 'claude-on-codex', seed: 'codex', chunks: ['Do you want to proceed?\r\n'] },
  { name: 'openclaude-dashed-proceed', chunks: ['OpenClaude\r\n', '╌╍ Do you want to proceed? ╌╍\r\n'] },
  { name: 'openclaude-single-underscore', chunks: ['OpenClaude\r\n', 'Allow tool use for mcp__x_y\r\n'] },
  { name: 'no-gate', chunks: ['Do you want to proceed?\r\nAllow tool use for Bash?\r\n'] },
  { name: 'claude-prose', chunks: [BANNER, '⏺ It asks "Do you want to proceed?" first.\r\n'] },
];

/** Per moved pattern: rows close to it that it must reject. */
const NEAR_MISSES: Record<(typeof APPROVAL_ORIGINALS)[number]['id'], readonly string[]> = {
  'claude.line.proceed': ['╌╍ Do you want to proceed? ╌╍', 'Do you want to proceed? (y/n) yes'],
  'claude.line.allowTool': ['Allow tool use for mcp__x_y', 'Allow tool use for bash'],
  'claude.line.editQuestion': ['I said: Do you want to create a.ts?', 'Do you want to delete a.ts?'],
  'claude.line.editVerb': ['Do you want to createX', 'Do you want to proceed?'],
  'codex.line.runCommand': ['Would you like to run the following command? sure'],
  'codex.line.makeEdits': ['Would you like to make the following edit?'],
  'qwen.line.waiting': ['Waiting for user confirmation...', '⠸ Waiting for user confirmation... done'],
  'qwen.screen.end': ['Waiting for user confirmation...'],
  'qwen.screen.question': ['Allow execution of: npm test', 'Apply this change'],
  'codex.screen.question': ['  Would you like to run the following command?'],
  'codex.screen.end': ['Press enter to confirm'],
  'opencode.screen.footer': ['Allow once Allow always Reject'],
  'claude.onScreen.boxRule': ['───────', '  ────────────'],
  'claude.onScreen.boxPrompt': ['❯x', ' ❯ '],
  'claude.onScreen.choiceRow': ['1.Yes', '123. Yes'],
  'claude.screenReader.keyStart': ['Please Select with numbers', ' Enter y/n:'],
  'claude.screenReader.yesNoRow': ['Enter y/n: yes', 'Enter y/n'],
  'claude.screenReader.keyHint': ['Esc to cancel now', 'Enter to confirm'],
  'claude.screenReader.transcriptRow': ['you:no space', 'assistant: hi'],
};

/** A near miss fed through the production reader its pattern serves, so a
 *  loosened pattern changes a recorded reading (the hit counts above read the
 *  frozen originals, not the readers). */
function nearMissStream(id: string, row: string): Stream | null {
  if (id.startsWith('claude.line.')) return { name: `near-miss/${id}/${row}`, chunks: ['OpenClaude\r\n', `${row}\r\n`] };
  if (id.startsWith('codex.line.')) return { name: `near-miss/${id}/${row}`, seed: 'codex', chunks: [`${row}\r\n`] };
  if (id.startsWith('qwen.line.')) return { name: `near-miss/${id}/${row}`, seed: 'qwen', chunks: [`\u001b[?2026h${row}\r\n\u001b[?2026l`] };
  return null;
}

const DETECTOR_SEEDS: readonly AgentSlug[] = ['claude', 'openclaude', 'codex', 'qwen', 'gemini', 'opencode'];

function stream(chunks: readonly string[], seed?: AgentSlug) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  if (seed) det.seedTrustedIdentity(seed, det.getIdentityEpoch());
  for (const chunk of chunks) det.feed(chunk);
  return events.mock.calls.map(([event]) => event).filter((e) => e.status === 'awaiting_input');
}

function keyReadings(parsed: ParsedTerminalPrompt | null, rows: readonly string[]) {
  if (!parsed) return null;
  const answer = terminalPromptAnswerability(parsed);
  const first = parsed.commandRows[0] ?? '';
  return {
    parsed,
    answer,
    presses: answer.choices.map((c) => ({
      key: c.key,
      decision: decisionForChoiceLabel(c.label),
      bytes: encodeAnswerKey(c.key, false),
      win32Bytes: encodeAnswerKey(c.key, true),
      onScreen: looksLikeChoiceOnScreen(rows, c.key, c.label),
    })),
    tool: toolOfDialog(parsed),
    unsandboxed: titleSaysUnsandboxed(parsed.title),
    matchesBash: dialogMatchesToolCall(parsed, { name: 'Bash', command: first.trim() }),
    matchesOther: dialogMatchesToolCall(parsed, { name: 'Bash', command: 'echo something else' }),
    question: questionOnScreen(rows, { question: parsed.question, choices: answer.choices }),
  };
}

function readings(screen: Screen) {
  const { rows } = screen;
  const text = rows.join('\n');
  const onScreen = approvalOnScreen(text);
  const detector: Record<string, unknown> = {};
  for (const seed of DETECTOR_SEEDS) {
    const events = stream([`${rows.join('\r\n')}\r\n`], seed);
    if (events.length) detector[seed] = events;
  }
  return {
    prompt: keyReadings(parseTerminalPrompt(rows), rows),
    plan: keyReadings(parsePlanPrompt(rows), rows),
    keyRow: screenReaderKeyRow(rows),
    showsKeyRow: showsScreenReaderKeyRow(rows),
    showsOpenKeyRow: showsOpenScreenReaderKeyRow(rows),
    approvalOnScreen: onScreen,
    looksLikeApproval: looksLikeApprovalPrompt(rows),
    folderTrust: readFolderTrustScreen(rows),
    press: {
      automated: decideApprovalPress({ resolver: 'automated', decision: 'approve', scopeAvailable: true, approvalPress: true, stillOnScreen: onScreen }),
      automatedDeny: decideApprovalPress({ resolver: 'automated', decision: 'deny', stillOnScreen: onScreen }),
    },
    screenApproval: {
      claude: claudeScreenApproval(rows), agy: agyScreenApproval(rows), pi: piScreenApproval(rows),
      qwen: qwenScreenApproval(rows), codex: codexScreenApproval(rows),
      folderTrust: folderTrustScreenApproval(rows), opencode: openCodeScreenApproval(rows),
    },
    chatGate: {
      blocksSend: screenBlocksChatSend(rows), agentDialog: screenShowsAgentDialog(rows),
      activeDialog: screenShowsActiveDialog(rows), permissionDialog: screenShowsPermissionDialog(rows),
    },
    askPicker: { onScreen: askPickerOnScreen(rows), parsed: parseAskPicker(rows) },
    headless: screenPicker('corpus', rows),
    detector,
  };
}

/** Each moved pattern's hits over every row of every screen (as drawn, trimmed, or
 *  with its spaces dropped, as the screen-reader key row is read), and its rejects. */
function ruleCounts(screens: readonly Screen[], negatives: readonly Screen[]) {
  const counts: Record<string, { captureHits: number; synthHits: number; negativeHits: number; nearMissRejects: number }> = {};
  for (const rule of APPROVAL_ORIGINALS) {
    const re: RegExp = rule.pattern;
    const hits = (list: readonly Screen[]) => list.reduce((n, s) => n + s.rows.filter((row) => re.test(row) || re.test(row.trim()) || re.test(row.replace(/\s+/g, ''))).length, 0);
    counts[rule.id] = {
      captureHits: hits(screens.filter((s) => !s.name.startsWith('synthetic/'))),
      synthHits: hits(screens.filter((s) => s.name.startsWith('synthetic/'))),
      negativeHits: hits(negatives),
      nearMissRejects: NEAR_MISSES[rule.id].filter((row) => !re.test(row)).length,
    };
  }
  return counts;
}

describe('approval readings over every recorded, positive and negative screen', () => {
  it('match the recorded corpus', async () => {
    if (process.env.WMUX_TERMINAL_CORE_MODULE) {
      // "Core set" must mean the native scan really runs, not a silent TS rerun.
      expect(process.env.WMUX_DETECTOR_SCAN).toBeUndefined();
      expect(openLineScanner(['claude'], [['do']], ['Doyouwant'])).not.toBeNull();
    }
    const recorded: Screen[] = (await captures()).map(({ name, rows }) => ({ name, rows }));
    const positives = POSITIVE_SCREENS.map((s) => ({ ...s, name: `synthetic/${s.name}` }));
    const negatives = NEGATIVE_SCREENS.map((s) => ({ ...s, name: `negative/${s.name}` }));
    const screens: Record<string, unknown> = {};
    for (const screen of [...recorded, ...positives, ...negatives]) screens[screen.name] = readings(screen);
    const streams: Record<string, unknown> = {};
    for (const s of [...POSITIVE_STREAMS, ...OBSERVED_STREAMS, ...NEGATIVE_STREAMS]) streams[s.name] = stream(s.chunks, s.seed);
    for (const [id, misses] of Object.entries(NEAR_MISSES)) {
      for (const row of misses) {
        const s = nearMissStream(id, row);
        if (s) streams[s.name] = stream(s.chunks, s.seed);
        screens[`near-miss/${id}/${row}`] = readings({ name: id, rows: [row] });
      }
    }
    const rules = ruleCounts([...recorded, ...positives], negatives);
    const keystrokes = Object.fromEntries(DETECTOR_SEEDS.map((slug) => [slug, keystrokesForAgent(slug)]));

    // Every moved pattern must be seen to match and to reject, or the corpus proves nothing about it.
    for (const [id, c] of Object.entries(rules)) {
      expect(c.captureHits + c.synthHits, `${id} never matches`).toBeGreaterThan(0);
      expect(c.nearMissRejects, `${id} rejects nothing`).toBeGreaterThan(0);
    }
    // A negative screen must never be both a dialog on screen and one with a key to press
    // (the parser alone may still read a stale dialog above the input box; the on-screen
    // check is what cuts it).
    for (const s of negatives) {
      const r = screens[s.name] as ReturnType<typeof readings>;
      expect(r.approvalOnScreen && (r.prompt?.answer.answerable ?? false), s.name).toBe(false);
    }
    // Every positive detector stream must ask, and the negatives must not.
    for (const s of POSITIVE_STREAMS) expect((streams[s.name] as unknown[]).length, s.name).toBeGreaterThan(0);
    for (const s of NEGATIVE_STREAMS) expect(streams[s.name], s.name).toEqual([]);
    // 'Tool approval requested' is the one approval a Claude-owned pane reads line by line.
    expect(JSON.stringify(streams)).toContain('Tool approval requested');
    // Both directions of the key decision exist.
    const json = JSON.stringify(screens);
    for (const fragment of ['"answerable":true', '"answerable":false', '"approvalOnScreen":true', '"approvalOnScreen":false']) {
      expect(json).toContain(fragment);
    }

    await expect(`${JSON.stringify({ rules, keystrokes, streams, screens }, null, 1)}\n`)
      .toMatchFileSnapshot('./__snapshots__/approvalCorpus.json');
  }, 300_000);
});
