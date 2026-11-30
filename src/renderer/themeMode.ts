import { isLight } from './tailwindPalette';
import { UI_THEME_TOKENS, migrateThemeId, type ThemeId } from './themes';
import { WINDOW_START_THEME } from '../shared/windowStartPaint';
import type { CustomThemeColors } from '../shared/types';

/**
 * How the shown theme is chosen: always the light-mode theme, always the
 * dark-mode theme, or whichever of the two matches the OS appearance.
 */
export type ThemeMode = 'light' | 'dark' | 'system';
export const THEME_MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];

export interface ThemePrefs {
  themeMode: ThemeMode;
  lightTheme: ThemeId;
  darkTheme: ThemeId;
}

/** A theme's polarity, from its sheet colour; Custom reads the user's own colours. */
export function themePolarity(id: string, custom: Pick<CustomThemeColors, 'bgBase'> | null | undefined): 'light' | 'dark' {
  const bgBase = id === 'custom'
    ? custom?.bgBase
    : UI_THEME_TOKENS[id as keyof typeof UI_THEME_TOKENS]?.bgBase;
  return bgBase && isLight(bgBase) ? 'light' : 'dark';
}

/** The theme to show for these preferences and the OS appearance. */
export function resolveThemeMode(prefs: ThemePrefs, systemDark: boolean): ThemeId {
  const dark = prefs.themeMode === 'system' ? systemDark : prefs.themeMode === 'dark';
  return dark ? prefs.darkTheme : prefs.lightTheme;
}

function isThemeId(value: unknown): value is ThemeId {
  return value === 'custom' || (typeof value === 'string' && value in UI_THEME_TOKENS);
}

/**
 * The theme preferences a session restores. A session saved before theme
 * modes existed has only `theme`: it gets the fixed mode of that theme's
 * polarity with the theme in that mode's slot, so the look never changes on
 * upgrade. The other slot gets its polarity's default theme. Unknown mode
 * or slot values fall back the same way.
 */
export function migrateThemePrefs(
  data: { theme?: unknown; themeMode?: unknown; lightTheme?: unknown; darkTheme?: unknown },
  custom: Pick<CustomThemeColors, 'bgBase'> | null | undefined,
  defaultTheme: ThemeId,
): ThemePrefs {
  // The saved theme is kept as-is even when unknown, as loads always did, so
  // the upgrade never changes what is on screen.
  const theme = typeof data.theme === 'string' && data.theme ? migrateThemeId(data.theme) : defaultTheme;
  const polarity = themePolarity(theme, custom);
  const slot = (value: unknown, which: 'light' | 'dark'): ThemeId => {
    const id = typeof value === 'string' ? migrateThemeId(value) : undefined;
    if (isThemeId(id)) return id;
    return polarity === which ? theme : (WINDOW_START_THEME[which] as ThemeId);
  };
  const themeMode = THEME_MODES.includes(data.themeMode as ThemeMode) ? (data.themeMode as ThemeMode) : polarity;
  return { themeMode, lightTheme: slot(data.lightTheme, 'light'), darkTheme: slot(data.darkTheme, 'dark') };
}

/**
 * The preferences after the user picks `theme`: it fills the slot of its own
 * polarity. In a fixed mode the mode moves to that polarity, so picking a
 * theme shows it as before; in System mode it shows when the OS matches.
 */
export function pickTheme(prefs: ThemePrefs, theme: ThemeId, polarity: 'light' | 'dark'): ThemePrefs {
  return {
    themeMode: prefs.themeMode === 'system' ? 'system' : polarity,
    lightTheme: polarity === 'light' ? theme : prefs.lightTheme,
    darkTheme: polarity === 'dark' ? theme : prefs.darkTheme,
  };
}

/** The OS appearance as the page sees it; dark when it cannot tell. */
export function systemPrefersDark(): boolean {
  try {
    const query = window.matchMedia?.('(prefers-color-scheme: dark)');
    return query ? query.matches : true;
  } catch {
    return true;
  }
}

/**
 * Hear OS appearance changes. The page's `prefers-color-scheme` is the OS
 * appearance only while the app does not force one: in System mode the
 * window glass sync leaves it on 'system' (utils/windowGlass.ts).
 */
export function installSystemTheme(onChange: (systemDark: boolean) => void): () => void {
  const query = window.matchMedia?.('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent) => onChange(event.matches);
  query?.addEventListener?.('change', listener);
  return () => query?.removeEventListener?.('change', listener);
}
