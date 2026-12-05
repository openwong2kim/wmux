// The browser_repl session (and the runner process and tree kill under it)
// loads on the first browser_repl call, not when the server starts: building
// the catalog, as tools/list does, must not load it.
import { describe, expect, it, vi } from 'vitest';

const loads = vi.hoisted(() => ({ session: 0, created: 0 }));
vi.mock('../BrowserReplSession', () => {
  loads.session += 1;
  return {
    BrowserReplSession: class {
      constructor() { loads.created += 1; }
      async run(): Promise<never> { throw new Error('stub runtime'); }
      dispose(): void { /* nothing to free */ }
    },
  };
});

import { createBrowserReplCatalog } from '../tool';

describe('browser_repl loading', () => {
  it('loads the session module on the first call, not with the catalog', async () => {
    expect(loads.session).toBe(0);
    const [spec] = createBrowserReplCatalog(new Map(), async () => undefined);
    expect(spec.name).toBe('browser_repl');
    expect(loads.session).toBe(0);

    const result = await spec.invoke({ code: '1' } as never, {} as never);
    expect(loads.session).toBe(1);
    expect(loads.created).toBe(1);
    expect(JSON.stringify(result)).toContain('stub runtime');
  });
});
