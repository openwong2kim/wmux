// The terminal-chat launch agents and the shared-bridge hook flavours, pinned
// as they are, so reading them from the agent registry changes neither.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { AGENT_ROWS } from '../agentIdentity';
import { COMPAT_HOOK_FLAVOUR_IDS, type CompatHookFlavourId } from '../hooks/hookFlavours';
import type { TerminalLaunchAgent } from '../transcript/terminalChat';

describe('the terminal-chat launch agents', () => {
  it('are claude and codex: the rows with terminalChat', () => {
    expect(AGENT_ROWS.filter((a) => a.terminalChat !== undefined).map((a) => a.slug)).toEqual(['claude', 'codex']);
    expectTypeOf<TerminalLaunchAgent>().toEqualTypeOf<'claude' | 'codex'>();
  });
});

describe('the shared-bridge hook flavours', () => {
  it('are kiro, copilot, gemini, qwen, omp, jcode and grok', () => {
    expectTypeOf<CompatHookFlavourId>().toEqualTypeOf<'kiro' | 'copilot' | 'gemini' | 'qwen' | 'omp' | 'jcode' | 'grok'>();
    expect([...COMPAT_HOOK_FLAVOUR_IDS].sort()).toEqual(['copilot', 'gemini', 'grok', 'jcode', 'kiro', 'omp', 'qwen']);
  });
});
