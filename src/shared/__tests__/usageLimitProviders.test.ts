// The agents whose pane can be held at a usage limit, and the ones of them
// whose limit is read off the screen.
import { describe, expectTypeOf, it } from 'vitest';
import type { UsageLimitLineEvent } from '../../main/pty/AgentDetector';
import type { UsageLimitProvider } from '../usageLimit';

describe('the usage-limit agents', () => {
  it('are claude, codex, gemini and agy; codex, gemini and agy are read off the screen', () => {
    expectTypeOf<UsageLimitProvider>().toEqualTypeOf<'claude' | 'codex' | 'gemini' | 'agy'>();
    expectTypeOf<UsageLimitLineEvent['provider']>().toEqualTypeOf<'codex' | 'gemini' | 'agy'>();
  });
});
