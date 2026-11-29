import { describe, it, expect } from 'vitest';
import { migrateThemePrefs, pickTheme, resolveThemeMode, themePolarity, type ThemePrefs } from '../themeMode';

describe('resolveThemeMode', () => {
  const prefs = (themeMode: ThemePrefs['themeMode']): ThemePrefs => ({ themeMode, lightTheme: 'paper', darkTheme: 'graphite' });

  it('a fixed mode shows its slot whatever the OS says', () => {
    expect(resolveThemeMode(prefs('light'), true)).toBe('paper');
    expect(resolveThemeMode(prefs('light'), false)).toBe('paper');
    expect(resolveThemeMode(prefs('dark'), true)).toBe('graphite');
    expect(resolveThemeMode(prefs('dark'), false)).toBe('graphite');
  });

  it('System shows the slot that matches the OS appearance', () => {
    expect(resolveThemeMode(prefs('system'), true)).toBe('graphite');
    expect(resolveThemeMode(prefs('system'), false)).toBe('paper');
  });
});

describe('migrateThemePrefs (sessions saved before theme modes)', () => {
  it('a saved dark theme becomes Dark mode with that theme, so nothing changes on upgrade', () => {
    const prefs = migrateThemePrefs({ theme: 'nightowl' }, null, 'tint');
    expect(prefs).toEqual({ themeMode: 'dark', lightTheme: 'paper', darkTheme: 'nightowl' });
    expect(resolveThemeMode(prefs, false)).toBe('nightowl');
  });

  it('a saved light theme becomes Light mode with that theme', () => {
    const prefs = migrateThemePrefs({ theme: 'mono-light' }, null, 'tint');
    expect(prefs).toEqual({ themeMode: 'light', lightTheme: 'mono-light', darkTheme: 'tint' });
    expect(resolveThemeMode(prefs, true)).toBe('mono-light');
  });

  it('a legacy theme id is migrated before its polarity is read', () => {
    expect(migrateThemePrefs({ theme: 'sandstone' }, null, 'tint')).toEqual({ themeMode: 'light', lightTheme: 'hinomaru', darkTheme: 'tint' });
  });

  it('Custom takes its polarity from the saved custom colours', () => {
    expect(migrateThemePrefs({ theme: 'custom' }, { bgBase: '#FFFFFF' }, 'tint')).toEqual({ themeMode: 'light', lightTheme: 'custom', darkTheme: 'tint' });
    expect(migrateThemePrefs({ theme: 'custom' }, { bgBase: '#101010' }, 'tint')).toEqual({ themeMode: 'dark', lightTheme: 'paper', darkTheme: 'custom' });
  });

  it('an unknown saved theme id is kept, as loads always did', () => {
    expect(resolveThemeMode(migrateThemePrefs({ theme: 'retired-look' }, null, 'tint'), false)).toBe('retired-look');
  });

  it('a session with modes restores them as saved', () => {
    expect(migrateThemePrefs({ theme: 'graphite', themeMode: 'system', lightTheme: 'mono-light', darkTheme: 'graphite' }, null, 'tint'))
      .toEqual({ themeMode: 'system', lightTheme: 'mono-light', darkTheme: 'graphite' });
  });

  it('junk values fall back to the saved theme rather than a blank look', () => {
    expect(migrateThemePrefs({ theme: 'zinc', themeMode: 'auto', lightTheme: 42, darkTheme: 'no-such-theme' }, null, 'tint'))
      .toEqual({ themeMode: 'dark', lightTheme: 'paper', darkTheme: 'zinc' });
  });
});

describe('pickTheme', () => {
  const base: ThemePrefs = { themeMode: 'dark', lightTheme: 'paper', darkTheme: 'tint' };

  it('in a fixed mode, picking a theme of the other polarity moves the mode to it', () => {
    expect(pickTheme(base, 'mono-light', themePolarity('mono-light', null))).toEqual({ themeMode: 'light', lightTheme: 'mono-light', darkTheme: 'tint' });
  });

  it('in System mode, picking a theme fills its slot and keeps System', () => {
    expect(pickTheme({ ...base, themeMode: 'system' }, 'graphite', 'dark')).toEqual({ themeMode: 'system', lightTheme: 'paper', darkTheme: 'graphite' });
  });
});
