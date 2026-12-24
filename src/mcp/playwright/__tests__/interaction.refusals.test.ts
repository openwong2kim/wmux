// What a refusal tells the agent: whether anything reached the page, and what to use instead.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ page: null as unknown, answer: (async () => ({})) as () => Promise<unknown> }));
vi.mock('../../wmux-client', () => ({ sendRpc: (method: string) => (method === 'browser.drag.cdp' ? state.answer() : Promise.resolve({ token: null })) }));
vi.mock('../PlaywrightEngine', () => ({
  PlaywrightEngine: { getInstance: () => ({ getPageForScope: async () => state.page, resolveWorkspaceBackend: async () => 'builtin' }) },
}));

import { registerInteractionTools } from '../tools/interaction';
import { UNKNOWN_EFFECT_ADVICE } from '../resultTrailer';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text?: string }[]; isError?: boolean }>;
const tools = new Map<string, Handler>();
registerInteractionTools(
  { tool: (name: string, _d: string, _s: unknown, handler: Handler) => tools.set(name, handler) } as never,
  { resolveWorkspaceId: async () => 'ws-test' } as never,
);
async function call(name: string, args: Record<string, unknown>) {
  const result = await (tools.get(name) as Handler)({ surfaceId: 's-1', ...args });
  return { isError: result.isError === true, text: result.content.map((part) => part.text ?? '').join('\n') };
}

beforeEach(() => { state.page = null; });

describe('a drag main refused', () => {
  const drag = (error: string) => {
    state.answer = async () => { throw new Error(error); };
    return call('browser_drag', { sourceRef: '1', targetRef: '2' });
  };

  it.each([
    ['browser.drag.cdp: nothing was dragged: the source and the target do not show at the same time. Make the browser pane larger', 'element_not_visible'],
    ['browser.drag.cdp: nothing was dragged: something is covering the target. Scroll until both ends show, then drag again.', 'element_not_interactable'],
    ['browser.drag.cdp: [data-wmux-ref="1"] is not the element at (5, 5) — it is moving, or something is covering it. Refusing to drag what is there instead.', 'element_not_interactable'],
    ['Element not found: [data-wmux-ref="2"]', 'ref_not_found'],
  ])('did nothing, and says so: %s', async (error, code) => {
    const { isError, text } = await drag(error);
    expect(isError).toBe(true);
    expect(text).toMatch(new RegExp(`effect_state: none\nerror_code: ${code}$`));
    expect(text).not.toContain(UNKNOWN_EFFECT_ADVICE);
  });

  it('that never answered may have pressed: the page has to be looked at', async () => {
    const { text } = await drag('RPC timeout: browser.drag.cdp (30000ms)');
    expect(text).toContain(UNKNOWN_EFFECT_ADVICE);
    expect(text).toContain('effect_state: unknown');
  });
});
