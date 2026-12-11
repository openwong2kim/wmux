import { describe, expect, it } from 'vitest';
import { LOCALE_OPTIONS, type Locale } from '../index';
import { ar } from '../locales/ar';
import { bs } from '../locales/bs';
import { da } from '../locales/da';
import { de } from '../locales/de';
import { en } from '../locales/en';
import { es } from '../locales/es';
import { fr } from '../locales/fr';
import { hi } from '../locales/hi';
import { id } from '../locales/id';
import { it as italian } from '../locales/it';
import { ja } from '../locales/ja';
import { ko } from '../locales/ko';
import { ms } from '../locales/ms';
import { nb } from '../locales/nb';
import { pl } from '../locales/pl';
import { ptBR } from '../locales/pt-BR';
import { ru } from '../locales/ru';
import { th } from '../locales/th';
import { tr } from '../locales/tr';
import { uk } from '../locales/uk';
import { vi } from '../locales/vi';
import { zhTW } from '../locales/zh-TW';
import { zh } from '../locales/zh';

const KEYS = [
  'settings.linkWarning',
  'settings.linkWarningDesc',
  'settings.remoteLinkWarning',
  'settings.remoteLinkWarningDesc',
  'linkWarning.title',
  'linkWarning.body',
  'linkWarning.dontShowAgainLocal',
  'linkWarning.dontShowAgainRemote',
  'linkWarning.open',
  // The dialog's other button.
  'common.cancel',
] as const;

type LinkWarningTranslationKey = (typeof KEYS)[number];

const LOCALE_TRANSLATIONS = {
  en,
  ko,
  ja,
  zh,
  'zh-TW': zhTW,
  ar,
  bs,
  da,
  de,
  es,
  fr,
  hi,
  id,
  it: italian,
  ms,
  nb,
  pl,
  'pt-BR': ptBR,
  ru,
  th,
  tr,
  uk,
  vi,
} satisfies Record<Locale, Partial<Record<LinkWarningTranslationKey, string>>>;

describe('link warning locale contract', () => {
  for (const { value: locale } of LOCALE_OPTIONS) {
    it(`${locale}: owns the link warning copy instead of falling back to English`, () => {
      const translations = LOCALE_TRANSLATIONS[locale];

      for (const key of KEYS) {
        expect(
          Object.prototype.hasOwnProperty.call(translations, key),
          `${locale} falls back for "${key}"`,
        ).toBe(true);

        const copy = translations[key];
        if (typeof copy !== 'string') throw new Error(`${locale} missing "${key}"`);
        expect(copy).toBeTruthy();
        expect(copy).not.toBe(key);
        expect(copy).not.toMatch(/\{[a-zA-Z]+\}/);
      }
    });

    it(`${locale}: says which links "Don't show again" turns off`, () => {
      const translations = LOCALE_TRANSLATIONS[locale];

      expect(translations['linkWarning.dontShowAgainLocal'])
        .not.toBe(translations['linkWarning.dontShowAgainRemote']);
    });

    it(`${locale}: says ssh in a local terminal is not a remote pane`, () => {
      const translations = LOCALE_TRANSLATIONS[locale];

      expect(translations['settings.linkWarningDesc']).toContain('ssh');
      expect(translations['settings.remoteLinkWarningDesc']).toContain('ssh');
      expect(translations['settings.remoteLinkWarningDesc']).toContain('wmux');
    });
  }
});
