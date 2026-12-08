// A pane protected while the first browser_repl call loads its session module
// is still refused: the gate is asked again once the load resolves, so the
// lazy load is no weaker than loading at start.
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ protectedNow: false, created: 0, disposedOnProtect: 0 }));
vi.mock('../BrowserReplSession', async () => {
  // The protect event lands while the module is loading.
  state.protectedNow = true;
  return {
    BrowserReplSession: class {
      constructor() { state.created += 1; }
      async run(): Promise<never> { throw new Error('must not run'); }
      dispose(): void { /* nothing to free */ }
    },
  };
});

import { createBrowserReplCatalog } from '../tool';

describe('browser_repl gate around the lazy load', () => {
  it('refuses, and makes no session, when the pane is protected during the load', async () => {
    const gate = async (): Promise<void> => {
      if (state.protectedNow) throw Object.assign(new Error('pane is protected'), { paneProtected: true });
    };
    const [spec] = createBrowserReplCatalog(new Map(), gate);
    const result = await spec.invoke({ code: '1' } as never, {} as never);
    expect(state.created).toBe(0);
    expect(JSON.stringify(result)).toContain('pane is protected');
  });
});
