import { describe, expect, it } from 'vitest';
import { en } from '../locales/en';
import { ko } from '../locales/ko';
import { pl } from '../locales/pl';
import { zh } from '../locales/zh';

// A bot's Work panel copy: en, ko, pl and zh each own every key, and no
// translation drops or invents a {placeholder}.
const KEYS = Object.keys(en).filter((k) => k.startsWith('botsPage.items.'));
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('botsPage.items.* copy', () => {
  it('has the groups, statuses and snooze choices', () => {
    for (const g of ['needsYou', 'working', 'waiting', 'planned', 'snoozed', 'stale', 'closed']) expect(KEYS).toContain(`botsPage.items.group.${g}`);
    for (const s of ['planned', 'working', 'waiting', 'needsYou', 'done', 'cancelled']) expect(KEYS).toContain(`botsPage.items.status.${s}`);
    for (const c of ['hour', 'day', 'week', 'change']) expect(KEYS).toContain(`botsPage.items.snoozeChoice.${c}`);
    expect((en as Record<string, string>)['botsPage.items.staleFor']).toContain('{count}');
  });
  for (const [name, dict] of Object.entries({ ko, pl, zh }) as [string, Record<string, string>][]) {
    it(`${name}: every key, same placeholders as en`, () => {
      for (const key of KEYS) {
        expect(dict[key], key).toBeTruthy();
        expect(placeholders(dict[key]), key).toEqual(placeholders((en as Record<string, string>)[key]));
      }
    });
    it(`${name}: no extra work item keys`, () => {
      expect(Object.keys(dict).filter((k) => k.startsWith('botsPage.items.')).sort()).toEqual([...KEYS].sort());
    });
  }
});
