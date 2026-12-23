// @vitest-environment jsdom
// The first screen's key field: what is stored, removed and switched for each
// answer, and that the key never stays in the field.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstBotEngine, applyClaudeKey } from '../FirstBotEngine';
import type { ClaudeAuthPort, ClaudeKeyCheckView } from '../../Settings/ClaudeAuthSection';
import type { FactorySettingsView } from '../../Room/factoryPorts';
import { resetAgentSetupForTests } from '../../../utils/agentSetupRuns';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: string) => key) as never;
const KEY = 'sk-test-0123456789abcdef';
const view = (claudeAuth: 'subscription' | 'apiKey') => ({ claudeAuth }) as FactorySettingsView;

function ports(over: { had?: boolean; check?: ClaudeKeyCheckView; auth?: Partial<ClaudeAuthPort>; set?: () => Promise<FactorySettingsView | null>; real?: 'subscription' | 'apiKey' } = {}) {
  const auth = {
    available: true,
    status: vi.fn(async () => ({ set: over.had ?? false, ...(over.had ? { last4: 'wxyz' } : {}) })),
    setKey: vi.fn(async () => ({ ok: true as const, status: { set: true } })),
    removeKey: vi.fn(async () => ({ ok: true })),
    check: vi.fn(async () => over.check ?? { ok: true as const }),
    ...over.auth,
  };
  const settings = {
    get: vi.fn(async () => view(over.real ?? 'subscription')),
    set: vi.fn(over.set ?? (async () => view('apiKey'))),
  };
  return { auth, settings };
}

describe('applyClaudeKey', () => {
  it('stores, checks, then switches bots to the key', async () => {
    const { auth, settings } = ports();
    expect(await applyClaudeKey(KEY, auth, settings, t)).toBeNull();
    expect(settings.set).toHaveBeenCalledWith({ claudeAuth: 'apiKey' });
    const at = (fn: unknown) => vi.mocked(fn as () => void).mock.invocationCallOrder[0];
    expect(at(auth.setKey)).toBeLessThan(at(auth.check));
    expect(at(auth.check)).toBeLessThan(at(settings.set));
  });

  it('a store that fails switches nothing', async () => {
    const refused = ports({ auth: { setKey: vi.fn(async () => ({ ok: false as const, code: 'write_failed', message: 'x' })) } });
    expect(await applyClaudeKey(KEY, refused.auth, refused.settings, t)).toMatchObject({ tone: 'danger' });
    const thrown = ports({ auth: { setKey: vi.fn(async () => { throw new Error('ipc'); }) } });
    expect(await applyClaudeKey(KEY, thrown.auth, thrown.settings, t)).toMatchObject({ tone: 'danger' });
    expect(refused.settings.set).not.toHaveBeenCalled();
    expect(thrown.settings.set).not.toHaveBeenCalled();
  });

  it('a refused key switches nothing, and is removed only when none was saved before', async () => {
    const check = { ok: false as const, code: 'invalid_key', status: 401 };
    const first = ports({ check });
    expect(await applyClaudeKey(KEY, first.auth, first.settings, t)).toMatchObject({ tone: 'danger' });
    expect(first.auth.removeKey).toHaveBeenCalledTimes(1);
    const had = ports({ check, had: true });
    await applyClaudeKey(KEY, had.auth, had.settings, t);
    // Whether one was saved could not be read: nothing is removed.
    const unread = ports({ check, auth: { status: vi.fn(async () => { throw new Error('ipc'); }) } });
    await applyClaudeKey(KEY, unread.auth, unread.settings, t);
    // Bots already on a key, and the saved one unreadable: a refused key kept
    // there would read as ready.
    const broken = ports({ check, had: true });
    await applyClaudeKey(KEY, broken.auth, broken.settings, t, true);
    expect(broken.auth.removeKey).toHaveBeenCalledTimes(1);
    for (const p of [had, unread]) expect(p.auth.removeKey).not.toHaveBeenCalled();
    for (const p of [first, had, unread]) expect(p.settings.set).not.toHaveBeenCalled();
  });

  it('no answer from the check warns and goes on', async () => {
    const { auth, settings } = ports({ check: { ok: false, code: 'network' } });
    expect(await applyClaudeKey(KEY, auth, settings, t)).toEqual({ text: 'botsPage.onboarding.keyUnchecked', tone: 'muted' });
    expect(settings.set).toHaveBeenCalledTimes(1);
  });

  it('a switch that returns null or throws keeps the key and names the mode bots really run on', async () => {
    const none = ports({ set: async () => null });
    expect(await applyClaudeKey(KEY, none.auth, none.settings, t)).toMatchObject({ text: 'botsPage.onboarding.keyNotApplied' });
    const thrown = ports({ set: async () => { throw new Error('disk'); }, real: 'apiKey' });
    expect(await applyClaudeKey(KEY, thrown.auth, thrown.settings, t)).toMatchObject({ text: 'botsPage.onboarding.keyNotKept' });
    for (const p of [none, thrown]) expect(p.auth.removeKey).not.toHaveBeenCalled();
  });

  it('the saved key is switched to without being stored again; one that cannot be read is not', async () => {
    const saved = ports({ had: true });
    expect(await applyClaudeKey(null, saved.auth, saved.settings, t)).toBeNull();
    expect(saved.auth.setKey).not.toHaveBeenCalled();
    expect(saved.settings.set).toHaveBeenCalledTimes(1);
    const unreadable = ports({ had: true, check: { ok: false, code: 'no_key' } });
    expect(await applyClaudeKey(null, unreadable.auth, unreadable.settings, t)).toMatchObject({ text: 'botsPage.onboarding.keyUnreadable' });
    expect(unreadable.settings.set).not.toHaveBeenCalled();
  });
});

describe('FirstBotEngine', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetAgentSetupForTests();
    delete (window as { electronAPI?: unknown }).electronAPI;
  });
  const q = <E extends HTMLElement = HTMLElement>(sel: string) => container.querySelector<E>(sel);
  const render = async (p: ReturnType<typeof ports>, props: Partial<React.ComponentProps<typeof FirstBotEngine>> = {}) => {
    await act(async () => {
      root.render(<FirstBotEngine t={t} text="why" readiness={{ ready: false, reason: 'claude-not-logged-in' }} checking={false} recheck={() => undefined} onLogin={() => undefined} workersHere auth={p.auth} settings={p.settings} {...props} />);
    });
  };

  it('empties the field as the key is sent, whatever the answer', async () => {
    let answer: (r: { ok: false; code: string; message: string }) => void = () => undefined;
    const p = ports({ auth: { setKey: vi.fn(() => new Promise<never>((r) => { answer = r as never; })) } });
    await render(p);
    await act(async () => { q('[data-bots-engine-key]')?.click(); });
    const input = q<HTMLInputElement>('[data-bots-key-input]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, KEY);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { q('[data-bots-key-save]')?.click(); });
    expect(p.auth.setKey).toHaveBeenCalledWith(KEY);
    expect(input.value).toBe('');
    await act(async () => { answer({ ok: false, code: 'invalid_key', message: 'x' }); });
    expect(input.value).toBe('');
    expect(q('[data-bots-key-note]')?.getAttribute('role')).toBe('alert');
    expect(q('[data-bots-engine-login]')).not.toBeNull();
  });

  it('no readable key: the field is there at once, with Open settings second and no sign-in', async () => {
    await render(ports({ had: true }), { readiness: { ready: false, reason: 'claude-key-missing' } });
    expect(q('[data-bots-key-input]')).not.toBeNull();
    expect(q('[data-bots-key-save]')?.className).toContain('ui-btn-primary');
    expect(q('[data-bots-engine-settings]')?.className).not.toContain('ui-btn-primary');
    expect(q('[data-bots-engine-key]')).toBeNull();
    expect(q('[data-bots-engine-login]')).toBeNull();
    // The saved one is the one that cannot be read.
    expect(q('[data-bots-key-saved]')).toBeNull();
  });

  it('no encrypted storage: the field is off and says why; a saved key is offered by its last characters', async () => {
    const p = ports({ auth: { status: vi.fn(async () => ({ set: false, cannotStore: { code: 'basic_text', message: 'm' } })) } });
    await render(p);
    await act(async () => { q('[data-bots-engine-key]')?.click(); });
    expect(q<HTMLInputElement>('[data-bots-key-input]')?.disabled).toBe(true);
    expect(q('[data-bots-key-cannot]')?.textContent).toBe('botSecret.noKeyring');
    act(() => root.unmount());
    root = createRoot(container);
    await render(ports({ had: true }));
    await act(async () => { q('[data-bots-engine-key]')?.click(); });
    expect(q('[data-bots-key-saved]')).not.toBeNull();
  });

  it('Claude Code missing: the install card, read on mount; the engine is asked again once it is found', async () => {
    let readiness = 'not-installed';
    const agentStatus = vi.fn(async () => [{ agent: 'claude', readiness, candidates: [], loginKnown: false }]);
    (window as { electronAPI?: unknown }).electronAPI = { firstRun: { agentStatus } };
    const recheck = vi.fn();
    const p = ports();
    await render(p, { readiness: { ready: false, reason: 'claude-not-installed' }, recheck });
    expect(q('[data-testid="first-run-agent-claude-install"]')).not.toBeNull();
    expect(recheck).not.toHaveBeenCalled();
    readiness = 'login-needed';
    await act(async () => { q('[data-bots-engine-recheck]')?.click(); });
    expect(recheck).toHaveBeenCalledTimes(2);
    // The card's own Log in would not set the folder bots sign in to.
    expect(q('[data-testid="first-run-agent-claude-login"]')).toBeNull();
  });

  it('ready on a key with no sign-in: names what workers miss, with Log in', async () => {
    await render(ports(), { text: null, readiness: { ready: true, claudeSignedOut: true } });
    expect(q('[data-bots-workers-signed-out] [data-bots-engine-login]')).not.toBeNull();
    await render(ports(), { text: null, readiness: { ready: true, claudeSignedOut: true }, workersHere: false });
    expect(q('[data-bots-workers-signed-out]')).toBeNull();
  });
});
