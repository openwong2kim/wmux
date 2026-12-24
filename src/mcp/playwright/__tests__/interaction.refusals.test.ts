// What a refusal tells the agent: whether anything reached the page, and what to use instead.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ page: null as unknown, answer: (async () => ({})) as () => Promise<unknown> }));
vi.mock('../../wmux-client', () => ({ sendRpc: (method: string) => (method === 'browser.drag.cdp' ? state.answer() : Promise.resolve({ token: null })) }));
vi.mock('../PlaywrightEngine', () => ({
  PlaywrightEngine: { getInstance: () => ({ getPageForScope: async () => state.page, resolveWorkspaceBackend: async () => 'builtin' }) },
}));

const resolved = vi.hoisted(() => ({ elements: {} as Record<string, unknown> }));
vi.mock('../snapshot', async (original) => ({
  ...(await original<typeof import('../snapshot')>()),
  resolveRef: async (_page: unknown, ref: string) => resolved.elements[ref] ?? null,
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

  it('after the pointer had moved leaves it open: the hover may have changed the page', async () => {
    const { text } = await drag(
      'browser.drag.cdp: x is not the element at (5, 5). Refusing to drag what is there instead. Nothing was pressed, but the pointer had already moved there.');
    expect(text).toMatch(/effect_state: unknown\nerror_code: element_not_interactable$/);
  });

  it('that never answered may have pressed: the page has to be looked at', async () => {
    const { text } = await drag('RPC timeout: browser.drag.cdp (30000ms)');
    expect(text).toContain(UNKNOWN_EFFECT_ADVICE);
    expect(text).toContain('effect_state: unknown');
  });
});

describe('browser_fill that filled nothing', () => {
  const select = {
    fill: async () => { throw new Error('Element is not an <input>, <textarea> or [contenteditable] element'); },
    evaluate: async () => true,
  };
  const lost = { fill: async () => { throw new Error('Execution context was destroyed'); }, evaluate: async () => false };
  const fill = (elements: Record<string, unknown>) => {
    resolved.elements = elements;
    state.page = { isClosed: () => false, url: () => 'http://x/', on: () => undefined, off: () => undefined, evaluate: async () => null };
    return call('browser_fill', { fields: Object.keys(elements).map((ref) => ({ ref, value: 'v' })) });
  };

  it('says none when the only field was a <select>', async () => {
    expect((await fill({ 1: select })).text).toMatch(/browser_select.\n\neffect_state: none\n/);
  });

  it('leaves the rest alone once a person has the page, also when they give it back meanwhile', async () => {
    const later = { fill: vi.fn(async () => undefined), evaluate: async () => false };
    const taken = { fill: async () => { throw new Error('browser.type.cdp: BROWSER_USER_IN_CONTROL: the user took over this tab'); }, evaluate: async () => false };
    const { text } = await fill({ 1: taken, 2: later });
    expect(text).toContain('Filled 0/2');
    expect(later.fill).not.toHaveBeenCalled();
    // Any other failure is that field's own.
    await fill({ 1: select, 2: later });
    expect(later.fill).toHaveBeenCalledTimes(1);
  });

  it('says unknown when another field may have been typed into', async () => {
    expect((await fill({ 1: select, 2: lost })).text).toMatch(/effect_state: unknown\n/);
  });
});
