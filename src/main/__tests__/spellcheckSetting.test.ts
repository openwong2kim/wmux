// Settings › Spell check: off turns the spellchecker off in the default
// session, in every session made later, and in the sessions alive when the
// setting is flipped; new windows read it for webPreferences.spellcheck.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

  describe('the dictionary list (Windows and Linux)', () => {
    const realPlatform = process.platform;
    const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
    const listSession = (list: string[]) => {
      const ses = {
        list: [...list],
        setSpellCheckerEnabled: vi.fn(),
        getSpellCheckerLanguages: vi.fn(() => [...ses.list]),
        setSpellCheckerLanguages: vi.fn((next: string[]) => { ses.list = [...next]; }),
      };
      return ses;
    };
    afterEach(() => setPlatform(realPlatform));

    it('saved off: a session is created with an empty list, in the same call', () => {
      setPlatform('linux');
      installSpellcheckSetting(false);
      // Electron fills in the UI language before session-created fires; the
      // dictionary load has started but not reached its download yet.
      const ses = listSession(['en-US']);
      for (const fn of electron.listeners) fn(ses);
      expect(ses.setSpellCheckerLanguages).toHaveBeenCalledWith([]);
      expect(ses.list).toEqual([]);
      expect(ses.setSpellCheckerEnabled).toHaveBeenLastCalledWith(false);
    });

    it('turned back on in the same run: the list it had comes back', () => {
      setPlatform('linux');
      setSpellcheckEnabled(false, []);
      const ses = listSession(['en-US', 'ko']);
      for (const fn of electron.listeners) fn(ses);
      expect(ses.list).toEqual([]);
      setSpellcheckEnabled(true, [ses]);
      expect(ses.list).toEqual(['en-US', 'ko']);
      expect(ses.setSpellCheckerEnabled).toHaveBeenLastCalledWith(true);
    });

    it('on: the list is left alone', () => {
      setPlatform('linux');
      const ses = listSession(['en-US']);
      setSpellcheckEnabled(true, [ses]);
      expect(ses.setSpellCheckerLanguages).not.toHaveBeenCalled();
    });

    it('macOS (system spellchecker, nothing downloaded): the list is left alone', () => {
      setPlatform('darwin');
      const ses = listSession(['en-US']);
      setSpellcheckEnabled(false, [ses]);
      expect(ses.setSpellCheckerLanguages).not.toHaveBeenCalled();
      expect(ses.setSpellCheckerEnabled).toHaveBeenLastCalledWith(false);
    });
  });

  it('nothing saved keeps it on', () => {
    setSpellcheckEnabled(true, []);
    installSpellcheckSetting(null);
    expect(spellcheckEnabled()).toBe(true);
  });
});
