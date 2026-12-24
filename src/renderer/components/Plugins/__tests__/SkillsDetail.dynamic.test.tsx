// @vitest-environment jsdom
// Plugins › Skills: there while the bots are on, one list of every skill, the
// bots that have each, and Give opens the skill window.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BOT_EVERYDAY_SKILL_NAMES } from '../../../../shared/botEverydaySkills';
import { SKILLS_PER_BOT_ADVISED } from '../../../../shared/botSkill';
import { useStore } from '../../../stores';
import PluginsPage from '../PluginsPage';

vi.mock('../../../hooks/useT', () => ({ useT: () => (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key) }));
vi.mock('../../Connectors/ConnectorsPage', () => ({ default: () => <div /> }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { useStore.setState({ pluginsSelection: ':skills', appRoute: 'plugins', roomStatus: { enabled: true } as never }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); vi.unstubAllGlobals(); });

async function mount(skills: object | null) {
  vi.stubGlobal('electronAPI', { pluginManagement: { list: async () => ({ plugins: [], failures: [] }), onChanged: () => () => undefined }, plugins: {}, factory: skills ? { skills } : {} });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<PluginsPage />));
}
const many = Array.from({ length: SKILLS_PER_BOT_ADVISED + 1 }, (_, i) => ({ name: `s${i}`, version: '1.0.0' }));
const port = () => ({
  overview: vi.fn(async () => ({ ok: true, bots: [{ botId: 'bot-1', name: 'Ada', skills: [{ name: 'reply-draft', version: '1.0.0', ready: true }, { name: 'folder-tidy', version: '3.0.0' }, { name: 'trip', version: '1.0.1' }] }, { botId: 'bot-2', name: 'Bea', skills: many }, { botId: 'bot-3', name: 'Cy', skills: [] }] })),
  library: async () => ({ ok: true, skills: [{ id: 'skl-1', name: 'trip', version: '1.0.2', description: 'Plans.', source: 'trip', addedAt: 1 }] }),
  libraryPick: vi.fn(), libraryKeep: vi.fn(), libraryRemove: vi.fn(), windowOpen: vi.fn(async () => ({ ok: false, error: 'gone' })), windowDecide: vi.fn(),
});

it('lists what comes with wmux, the owner\'s own and each bot\'s, with who has what', async () => {
  const p = port();
  await mount(p);
  expect(host.querySelectorAll('[data-ready-skill]')).toHaveLength(BOT_EVERYDAY_SKILL_NAMES.length);
  expect(host.querySelector('[data-ready-skill="reply-draft"]')?.textContent).toContain('plugins.skills.has(Ada 1.0.0)');
  expect(host.querySelector('[data-library-skill="trip"]')?.textContent).toContain('plugins.skills.has(Ada 1.0.1)');
  expect(host.querySelector('[data-skills-bot="Ada"]')?.textContent).toContain('bots.everyday.reply-draft.title 1.0.0, folder-tidy 3.0.0, trip 1.0.1');
  expect([...host.querySelectorAll('[data-skills-many]')].map((x) => x.closest('[data-skills-bot]')?.getAttribute('data-skills-bot'))).toEqual(['Bea']);
  expect(host.querySelector('[data-skills-bot="Cy"]')?.textContent).toContain('plugins.skills.none');
  // The list is on the page itself, and one overview was enough.
  expect(document.querySelector('[data-testid="skill-library"]')).toBeNull();
  expect(p.overview).toHaveBeenCalledTimes(1);
  await act(async () => (host.querySelector('[data-testid="ready-give-reply-draft"]') as HTMLButtonElement).click());
  expect(p.windowOpen).toHaveBeenCalledWith({ kind: 'ready', name: 'reply-draft', locale: 'en' });
});

it('is not there with the bots off or without the bridge', async () => {
  useStore.setState({ roomStatus: { enabled: false } as never });
  await mount(port());
  expect(host.querySelector('[data-plugin-row=":skills"]')).toBeNull();
  expect(host.querySelector('[data-plugin-detail]')?.getAttribute('data-plugin-detail')).toBe('office');
  act(() => root.unmount());
  host.remove();
  useStore.setState({ roomStatus: { enabled: true } as never });
  await mount(null);
  expect(host.querySelector('[data-plugin-row=":skills"]')).toBeNull();
});
