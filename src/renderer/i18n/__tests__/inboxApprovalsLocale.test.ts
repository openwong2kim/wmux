import { describe, expect, it } from 'vitest';
import { en } from '../locales/en';
import { ko } from '../locales/ko';

// The Inbox's plan and browser help rows name their kind: en and ko own
// both words, with no placeholder. Other locales fall back to English.
const KEYS = ['inbox.kind.plan', 'inbox.kind.browserHelp'];

describe('inbox approval kind words', () => {
  for (const [name, dict] of Object.entries({ en, ko }) as [string, Record<string, string>][]) {
    it(`${name}: both words, plain text`, () => {
      for (const key of KEYS) {
        expect(dict[key], key).toBeTruthy();
        expect(dict[key], key).not.toMatch(/\{\w+\}/);
      }
    });
  }
});
