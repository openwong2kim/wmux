// The terminal-chat launch agents and the shared-bridge hook flavours, pinned
// as they are, so reading them from the agent registry changes neither.
import { describe, expect, expectTypeOf, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ROWS, AGENT_SLUGS } from '../agentIdentity';
import { COMPAT_HOOK_FLAVOUR_IDS, compatHookFlavourForAgent, isCompatHookFlavourId, type CompatHookFlavourId } from '../hooks/hookFlavours';
import { isTerminalLaunchAgent, TERMINAL_LAUNCH_AGENTS, validTerminalLaunchMode, type TerminalLaunchAgent } from '../transcript/terminalChat';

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

describe('read from the registry, they decide as before', () => {
  it('terminal-chat launch: claude and codex only, with the same launch modes', () => {
    expect(TERMINAL_LAUNCH_AGENTS).toEqual(['claude', 'codex']);
    for (const v of ['claude', 'codex']) expect(isTerminalLaunchAgent(v)).toBe(true);
    for (const v of ['gemini', 'agy', 'opencode', 'constructor', 'Claude', '', undefined]) expect(isTerminalLaunchAgent(v)).toBe(false);
    expect(validTerminalLaunchMode('claude', 'bypass')).toBe(true);
    expect(validTerminalLaunchMode('codex', 'yolo')).toBe(true);
    expect(validTerminalLaunchMode('claude', 'yolo')).toBe(false);
    expect(validTerminalLaunchMode('codex', 'bypass')).toBe(false);
  });

  it('shared-bridge flavours: the same flavours accepted, and the same one for every agent', () => {
    for (const v of ['kiro', 'copilot', 'gemini', 'qwen', 'omp', 'jcode', 'grok']) expect(isCompatHookFlavourId(v)).toBe(true);
    for (const v of ['claude', 'openclaude', 'codex', 'opencode', 'constructor', 'x', '']) expect(isCompatHookFlavourId(v)).toBe(false);
    expect(Object.fromEntries(AGENT_SLUGS.map((slug) => [slug, compatHookFlavourForAgent(slug) ?? null]))).toMatchInlineSnapshot(`
      {
        "agy": null,
        "aider": null,
        "amp": null,
        "claude": null,
        "codex": null,
        "copilot": "copilot",
        "cursor-agent": null,
        "droid": null,
        "dsh": null,
        "gemini": "gemini",
        "grok": "grok",
        "hermes": null,
        "jcode": "jcode",
        "kimi": null,
        "kiro": "kiro",
        "omp": "omp",
        "openclaude": null,
        "opencode": null,
        "pi": null,
        "qwen": "qwen",
        "vibe": null,
      }
    `);
  });
});

// The lists these read from the registry must not be written out again. Each
// pattern is scoped to its one file: the same names mean other things elsewhere.
const GUARDED: ReadonlyArray<{ file: string; copy: RegExp }> = [
  { file: 'shared/transcript/terminalChat.ts', copy: /type TerminalLaunchAgent\s*=\s*(Extract<AgentSlug,\s*)?['"]claude['"]\s*\|/ },
  { file: 'daemon/chat/nativeChatBridge.ts', copy: /agent\s*===\s*['"]claude['"]\s*\|\|\s*agent\s*===\s*['"]codex['"]/ },
  { file: 'shared/hooks/hookFlavours.ts', copy: /type CompatHookFlavourId\s*=\s*Extract</ },
];

describe('the registry-read lists', () => {
  it('are not written out by hand again', () => {
    const src = path.resolve(__dirname, '../..');
    expect(GUARDED.filter(({ file, copy }) => copy.test(fs.readFileSync(path.join(src, file), 'utf8'))).map((g) => g.file)).toEqual([]);
  });

  it('catch the shapes they look for', () => {
    expect(GUARDED[0].copy.test(`export type TerminalLaunchAgent = Extract<AgentSlug, 'claude' | 'codex'>;`)).toBe(true);
    expect(GUARDED[1].copy.test(`(agent): agent is TerminalLaunchAgent => agent === 'claude' || agent === 'codex'`)).toBe(true);
    expect(GUARDED[2].copy.test(`export type CompatHookFlavourId = Extract<AgentHooksFlavour, 'kiro' | 'grok'>;`)).toBe(true);
    expect(GUARDED[0].copy.test(`export type TerminalLaunchAgent = AgentSlugWith<'terminalChat'>;`)).toBe(false);
  });
});
