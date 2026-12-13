// The agents whose pane can be held at a usage limit, and the ones of them
// whose limit is read off the screen.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { agentSlugsWith, agentSlugsWithValue } from '../agentIdentity';
import type { UsageLimitLineEvent } from '../../main/pty/AgentDetector';
import type { ScreenUsageLimitProvider, UsageLimitProvider } from '../usageLimit';

describe('the usage-limit agents', () => {
  it('are claude, codex, gemini and agy; codex, gemini and agy are read off the screen', () => {
    expectTypeOf<UsageLimitProvider>().toEqualTypeOf<'claude' | 'codex' | 'gemini' | 'agy'>();
    expectTypeOf<UsageLimitLineEvent['provider']>().toEqualTypeOf<'codex' | 'gemini' | 'agy'>();
  });
});

describe('read from the registry', () => {
  it('the rows with usageLimit are the same agents, the screen ones the same three', () => {
    expect(agentSlugsWith('usageLimit')).toEqual(['claude', 'codex', 'gemini', 'agy']);
    expect(agentSlugsWithValue('usageLimit', 'hook')).toEqual(['claude']);
    expect(agentSlugsWithValue('usageLimit', 'screen')).toEqual(['codex', 'gemini', 'agy']);
    expectTypeOf<ScreenUsageLimitProvider>().toEqualTypeOf<'codex' | 'gemini' | 'agy'>();
  });
});

// The three places that listed these by hand. Scoped to them: the same names
// are listed for other reasons elsewhere.
const GUARDED = ['shared/usageLimit.ts', 'main/pty/AgentDetector.ts', 'daemon/index.ts'];
const COPY = /['"](claude['"]\s*\|\s*['"])?codex['"]\s*\|\s*['"]gemini['"]\s*\|\s*['"]agy['"]/;

describe('the usage-limit agents', () => {
  it('are not listed by hand again', () => {
    const src = path.resolve(__dirname, '../..');
    expect(GUARDED.filter((f) => COPY.test(fs.readFileSync(path.join(src, f), 'utf8')))).toEqual([]);
  });

  it('the guard catches both shapes', () => {
    expect(COPY.test(`export type UsageLimitProvider = 'claude' | 'codex' | 'gemini' | 'agy';`)).toBe(true);
    expect(COPY.test(`provider: 'codex' | 'gemini' | 'agy';`)).toBe(true);
    expect(COPY.test(`provider: ScreenUsageLimitProvider;`)).toBe(false);
  });
});
