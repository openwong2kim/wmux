import { describe, expect, it } from 'vitest';
import { en } from '../locales/en';
import { ko } from '../locales/ko';
import { pl } from '../locales/pl';
import { zh } from '../locales/zh';
import { HAND_DURATIONS } from '../../../shared/botHand';

// Hand to bot copy (Bots/HandDialog.tsx, Pane/HandChip.tsx): en, ko, pl and
// zh each own every key, and no translation drops or invents a {placeholder}.
const KEYS = Object.keys(en).filter((k) => k.startsWith('hand.'));
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('hand.* copy', () => {
  it('has every duration and every reason Drive is not offered', () => {
    for (const d of HAND_DURATIONS) expect(KEYS).toContain(`hand.duration.${d}`);
    for (const why of ['no_agent', 'bypass', 'pointer', 'app', 'key', 'unchecked']) expect(KEYS).toContain(`hand.dialog.noDrive.${why}`);
  });
  for (const [name, dict] of Object.entries({ ko, pl, zh }) as [string, Record<string, string>][]) {
    it(`${name}: every key, same placeholders as en`, () => {
      for (const key of KEYS) {
        expect(dict[key], key).toBeTruthy();
        expect(placeholders(dict[key]), key).toEqual(placeholders((en as Record<string, string>)[key]));
      }
    });
    it(`${name}: no extra hand keys`, () => {
      expect(Object.keys(dict).filter((k) => k.startsWith('hand.')).sort()).toEqual([...KEYS].sort());
    });
  }
});
