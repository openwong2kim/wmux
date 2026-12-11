// Settings › Spell check: off turns the spellchecker off in the default
// session, in every session made later, and in the sessions alive when the
// setting is flipped; new windows read it for webPreferences.spellcheck.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  listeners: [] as Array<(ses: unknown) => void>,
  ready: true,
  defaultSession: { setSpellCheckerEnabled: vi.fn() },
  contents: [] as Array<{ session: { setSpellCheckerEnabled: ReturnType<typeof vi.fn> } }>,
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, fn: (ses: unknown) => void) => { if (event === 'session-created') electron.listeners.push(fn); },
    isReady: () => electron.ready,
  },
  session: { get defaultSession() { return electron.defaultSession; } },
  webContents: { getAllWebContents: () => electron.contents },
}));

import { installSpellcheckSetting, setSpellcheckEnabled, spellcheckEnabled } from '../spellcheckSetting';

describe('spell check setting', () => {
  beforeEach(() => {
    electron.defaultSession.setSpellCheckerEnabled.mockClear();
  });

  it('saved off: the default session and every later session start with it off', () => {
    installSpellcheckSetting(false);
    expect(spellcheckEnabled()).toBe(false);
    expect(electron.defaultSession.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
    const later = { setSpellCheckerEnabled: vi.fn() };
    for (const fn of electron.listeners) fn(later);
    expect(later.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
  });

  it('flipped live: every session alive now follows, and so do later ones', () => {
    const tab = { session: { setSpellCheckerEnabled: vi.fn() } };
    electron.contents = [tab];
    setSpellcheckEnabled(true);
    expect(electron.defaultSession.setSpellCheckerEnabled).toHaveBeenLastCalledWith(true);
    expect(tab.session.setSpellCheckerEnabled).toHaveBeenLastCalledWith(true);
    setSpellcheckEnabled(false);
    expect(tab.session.setSpellCheckerEnabled).toHaveBeenLastCalledWith(false);
    const later = { setSpellCheckerEnabled: vi.fn() };
    for (const fn of electron.listeners) fn(later);
    expect(later.setSpellCheckerEnabled).toHaveBeenCalledWith(false);
    expect(spellcheckEnabled()).toBe(false);
  });

  it('nothing saved keeps it on', () => {
    setSpellcheckEnabled(true, []);
    installSpellcheckSetting(null);
    expect(spellcheckEnabled()).toBe(true);
  });
});
