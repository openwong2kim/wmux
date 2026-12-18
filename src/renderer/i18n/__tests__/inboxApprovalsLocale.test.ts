import { describe, expect, it } from 'vitest';
import { en } from '../locales/en';
import { ko } from '../locales/ko';
import { pl } from '../locales/pl';
import { zh } from '../locales/zh';

// The Inbox's plan, browser help and terminal prompt rows name their kind:
// en and ko own every word, with no placeholder. Other locales fall back to
// English, except the prompt row's words, which pl and zh translate.
const KEYS = ['inbox.kind.plan', 'inbox.kind.browserHelp', 'inbox.kind.prompt', 'inbox.prompt.body'];
const PROMPT_KEYS = ['inbox.kind.prompt', 'inbox.prompt.body'];

describe('inbox approval kind words', () => {
  for (const [name, dict] of Object.entries({ en, ko }) as [string, Record<string, string>][]) {
    it(`${name}: every word, plain text`, () => {
      for (const key of KEYS) {
        expect(dict[key], key).toBeTruthy();
        expect(dict[key], key).not.toMatch(/\{\w+\}/);
      }
    });
  }

  for (const [name, dict] of Object.entries({ ko, pl, zh }) as [string, Record<string, string>][]) {
    it(`${name}: the prompt row's words are its own, plain text`, () => {
      for (const key of PROMPT_KEYS) {
        expect(dict[key], key).toBeTruthy();
        expect(dict[key], key).not.toBe((en as Record<string, string>)[key]);
        expect(dict[key], key).not.toMatch(/\{\w+\}/);
      }
    });
  }
});
