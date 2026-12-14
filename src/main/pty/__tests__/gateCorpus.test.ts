// What the detector's identity gates and chrome checks decide today: the
// corpus the identity/banner patterns are moved under (#1904, screen detection
// as data). Recorded once from the patterns as they were, then compared byte
// for byte.
//
// Readers: the detector's gates (AGENT_PATTERNS[].gate, the Claude and Kiro
// compound gates, Grok's chrome) and every chrome check, seen through the
// output stream: which agent a pane is given, and what it reports.
// Over every recorded screen (screenCorpus), the running-turn, usage-limit and
// Codex 0.177 screens, and synthetic feeds per agent built from the banner
// lines their own tests use (aider, kiro, copilot, grok, openclaude and agy
// have no recorded capture), each with the lookalikes those tests guard
// against. Ordered TAKEOVER pairs pin which agent may take a pane another owns.

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AgentDetector } from '../AgentDetector';
import { generateTextSnapshot } from '../../../daemon/HeadlessSnapshot';
import { CODEX_0177_IDLE, CODEX_0177_TURN_SIZE } from '../../../daemon/__tests__/fixtures/codex0177Turn';
import runningTurnScreens from '../../../daemon/transcript/__tests__/fixtures/running-turn-screens.json';
import { captures } from './screenCorpus';

interface Feed { name: string; raw: string }

const LIMIT_FIXTURES = path.resolve(__dirname, '..', '..', '..', 'daemon', 'usageLimit', '__tests__', 'fixtures');

/** A positive per agent: what opens its gate (the compound ones need both pieces). */
const OWNERS: readonly Feed[] = [
  { name: 'claude', raw: 'Claude Code v2.1.172\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n' },
  { name: 'claude-splash', raw: ' ▐▛███▜▌   Claude Code v2.1.274\r\n' },
  { name: 'openclaude', raw: 'OpenClaude\r\n' },
  { name: 'aider', raw: 'aider v0.86.1\r\n' },
  { name: 'codex', raw: '│ >_ OpenAI Codex (v0.149.1) │\r\n' },
  { name: 'qwen', raw: '│ >_ Qwen Code (v0.26.1) │\r\n' },
  { name: 'gemini', raw: '│ >   Type your message or @path/to/file │\r\n' },
  { name: 'agy', raw: '  ▄▀▀▄        Antigravity CLI 1.2.13\r\n' },
  { name: 'kiro', raw: 'Kiro CLI v0.9.3\r\n▸ ask a question or describe a task ↵\r\n' },
  { name: 'opencode', raw: '\u001b]0;OpenCode\u0007' },
  { name: 'pi', raw: '\u001b]0;π - proj\u0007' },
  { name: 'copilot', raw: 'Welcome to GitHub Copilot CLI!\r\n' },
  { name: 'grok', raw: 'Grok 4.6 is here!\r\n' },
];

/** More positives and the lookalikes each agent's tests guard against. */
const MORE: readonly Feed[] = [
  // Claude Code: banner forms, prompt pieces alone, the OSC title, lookalikes.
  { name: 'claude:banner-only', raw: 'Claude Code v2.1.172\r\n' },
  { name: 'claude:prompt-only', raw: '  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n' },
  { name: 'claude:manual-mode', raw: 'Claude Code v2.1.281\r\n⏸ manual mode on · ← for agents\r\n' },
  { name: 'claude:osc-title', raw: '\u001b]0;✳ Claude Code\u0007  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n' },
  { name: 'claude:claude-code-slug', raw: 'claude-code\r\n' },
  { name: 'claude:btop-row', raw: '3304  Claude Code  43%\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\r\n' },
  { name: 'claude:source-line', raw: "const banner = 'Claude Code v2.1.172';\r\nconst p = /shift\\+tab to cycle/;\r\n" },
  { name: 'claude:version-print', raw: '2.1.274 (Claude Code)\r\n' },
  { name: 'claude:openclaude-banner', raw: '╭ OpenClaude ╮\r\n' },
  { name: 'claude:open-claude-banner', raw: '╭ Open Claude ╮\r\n' },
  // Aider.
  { name: 'aider:capital', raw: 'Aider v0.86.1\r\n' },
  { name: 'aider:bold', raw: '\u001b[1mAider v0.86.1\u001b[0m\r\n' },
  { name: 'aider:dev', raw: 'Aider v0.86.2.dev42+g1a2b3c4\r\n' },
  { name: 'aider:mentioned', raw: 'aider v0.86.1 is mentioned in docs\r\n' },
  { name: 'aider:help', raw: '$ aider --help\r\n' },
  // Codex.
  { name: 'codex:command-v', raw: 'command -v codex\r\n' },
  { name: 'codex:git-log', raw: 'git log -S"OpenAI Codex"\r\n' },
  { name: 'codex:quoted', raw: 'a reply that wraps with >_ OpenAI Codex in it\r\n' },
  // Qwen Code.
  { name: 'qwen:title', raw: '\u001b]0;Qwen - proj  \u0007' },
  { name: 'qwen:title-glyph', raw: '\u001b]0;◐︎ Qwen - proj  \u0007' },
  { name: 'qwen:mention', raw: 'Qwen Code (v0.26.1) is mentioned here\r\n' },
  // Gemini CLI.
  { name: 'gemini:voice', raw: '> Type your message or hold space to talk\r\n' },
  { name: 'gemini:footer', raw: '~/proj   no sandbox   gemini-2.5-pro (98% context left)\r\n' },
  { name: 'gemini:footer-used', raw: '~/proj · gemini-2.5-pro · 12% used\r\n' },
  { name: 'gemini:update', raw: 'Gemini CLI update available! 0.65.0 → 0.66.0\r\n' },
  { name: 'gemini:cwd-in-statusline', raw: '~/gemini-cli  main\r\n' },
  { name: 'gemini:footer-in-box', raw: '│ ~/proj   gemini-2.5-pro (98% context left) │\r\n' },
  // agy.
  { name: 'agy:welcome', raw: 'Welcome to the Antigravity CLI. You are currently not signed in.\r\n' },
  { name: 'agy:readme', raw: 'README: Antigravity CLI is another tool.\r\n' },
  { name: 'agy:mentioned', raw: 'Antigravity CLI 1.2.13 is mentioned in docs\r\n' },
  { name: 'agy:welcome-quoted', raw: 'Welcome to the Antigravity CLI. is the welcome message\r\n' },
  // Kiro (compound: chrome and the composer, either order).
  { name: 'kiro:banner-only', raw: 'Kiro CLI v0.9.3\r\n' },
  { name: 'kiro:prompt-only', raw: '▸ ask a question or describe a task ↵\r\n' },
  { name: 'kiro:trust-and-prompt', raw: 'Trust All Tools active, confirmations are off\r\n▸ ask a question or describe a task ↵\r\n' },
  { name: 'kiro:docs-and-prompt', raw: 'https://kiro.dev/docs/cli/ for help\r\n> ask a question or describe a task\r\n' },
  { name: 'kiro:prose', raw: 'Read the Kiro CLI release notes and compare with KIRO docs\r\n' },
  // OpenCode / Pi titles.
  { name: 'opencode:session-title', raw: '\u001b]2;OC | New session\u001b\\' },
  { name: 'opencode:plain-oc', raw: 'OC | a title printed as plain text\r\n' },
  { name: 'opencode:mention', raw: 'Documentation: compare opencode with other tools.\r\n' },
  { name: 'pi:session-title', raw: '\u001b]2;π - fix tests - proj\u001b\\' },
  { name: 'pi:root-title', raw: '\u001b]0;π - \u0007' },
  { name: 'pi:plain', raw: 'π - proj\r\n' },
  // Copilot.
  { name: 'copilot:in-the-cli', raw: 'Welcome to GitHub Copilot in the CLI!\r\n' },
  { name: 'copilot:boxed', raw: '\u001b[2;1H│ Welcome to GitHub Copilot CLI! │\u001b[3;1H' },
  { name: 'copilot:quoted', raw: '"Welcome to GitHub Copilot CLI!"\r\n' },
  { name: 'copilot:gh', raw: '$ gh copilot suggest\r\n' },
  // Grok: every chrome form, then the lookalikes that must not read as Grok.
  { name: 'grok:improve', raw: 'Help improve Grok                    [Opt out] [Opt in]\r\n' },
  { name: 'grok:select', raw: "Select 'Grok 4.6' under /model.\r\n" },
  { name: 'grok:select-curly', raw: 'Select ‘Grok 4.6’ under /model.\r\n' },
  { name: 'grok:composer', raw: '  ╰───────────────────────────── Grok 4.6 (high) · always-approve ─╯  \r\n' },
  { name: 'grok:split-escapes', raw: 'G\u001b[1mrok 4.6 is here\r\n' },
  { name: 'grok:improve-no-opt', raw: 'Help improve Grok\r\n' },
  { name: 'grok:improve-source', raw: "const s = 'Help improve Grok [Opt out]';\r\n" },
  { name: 'grok:select-source', raw: "// Select 'Grok 4.6' under /model;\r\n" },
  { name: 'grok:composer-no-box', raw: 'Grok 4.6 (high) · always-approve\r\n' },
  { name: 'grok:composer-source', raw: "const f = '╰── Grok 4.6 (high) · always-approve ─╯';\r\n" },
  { name: 'grok:is-here-mid-line', raw: 'The news: Grok 4.6 is here for everyone\r\n' },
  { name: 'grok:mention', raw: 'Compare grok with claude in the review.\r\n' },
  { name: 'grok:gap', raw: 'Gr ok 4.6 is here\r\n' },
  { name: 'grok:hook-log', raw: '[grok-hook] grok SessionStart sent\r\n' },
];

async function render(raw: string, size: { cols: number; rows: number }): Promise<string[]> {
  const out = await generateTextSnapshot({ cols: size.cols, rows: size.rows, scrollback: 0, initial: Buffer.from(raw) });
  if (!out.ok) throw new Error('the capture did not render');
  return out.rows.map((row) => row.text);
}

async function feeds(): Promise<Feed[]> {
  const out: Feed[] = (await captures()).map(({ name, raw }) => ({ name, raw }));
  for (const [key, value] of Object.entries(runningTurnScreens as Record<string, unknown>)) {
    const rows = (value as { rows?: string[] }).rows;
    if (rows) out.push({ name: `running-turn/${key}`, raw: rows.join('\r\n') });
  }
  for (const file of fs.readdirSync(LIMIT_FIXTURES).filter((f) => f.endsWith('.json')).sort()) {
    const rows = JSON.parse(fs.readFileSync(path.join(LIMIT_FIXTURES, file), 'utf8')).screen as string[];
    out.push({ name: `usage-limit/${file}`, raw: rows.join('\r\n') });
  }
  out.push({ name: 'codex-0177/idle', raw: CODEX_0177_IDLE });
  out.push({ name: 'codex-0177/idle-rendered', raw: (await render(CODEX_0177_IDLE, CODEX_0177_TURN_SIZE)).join('\r\n') });
  out.push(...OWNERS.map((f) => ({ ...f, name: `owner/${f.name}` })));
  out.push(...MORE.map((f) => ({ ...f, name: `synthetic/${f.name}` })));
  return out;
}

function stream(...raws: string[]) {
  const det = new AgentDetector();
  const events = vi.fn();
  det.onEvent(events);
  const steps = raws.map((raw) => {
    events.mockClear();
    det.feed(raw);
    return events.mock.calls.map(([event]) => event);
  });
  return { steps, lastAgent: det.getLastAgent(), active: det.getActiveAgents() };
}

describe('identity gate readings over every recorded and synthetic feed', () => {
  it('match the recorded corpus', async () => {
    const all = await feeds();
    const single: Record<string, unknown> = {};
    for (const feed of all) single[feed.name] = stream(feed.raw);
    // Ordered takeover pairs: an owner's pane, then another agent's banner or a lookalike.
    const takeover: Record<string, unknown> = {};
    const seconds = [...OWNERS, ...MORE];
    for (const owner of OWNERS) {
      for (const second of seconds) {
        if (second === owner) continue;
        const { steps, lastAgent, active } = stream(owner.raw, second.raw);
        takeover[`${owner.name} -> ${second.name}`] = { after: steps[1], lastAgent, active };
      }
    }
    // Every agent's gate must open on its owner feed, or the corpus proves nothing about it.
    for (const owner of OWNERS) expect((single[`owner/${owner.name}`] as { lastAgent: string | null }).lastAgent, owner.name).not.toBeNull();
    // And lookalikes must leave a fresh pane unowned somewhere, or the negatives prove nothing.
    expect(Object.entries(single).some(([name, r]) => name.startsWith('synthetic/') && (r as { lastAgent: string | null }).lastAgent === null)).toBe(true);
    await expect(`${JSON.stringify({ single, takeover }, null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/gateCorpus.json');
  }, 300_000);
});
