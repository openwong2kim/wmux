import { describe, expect, it } from 'vitest';
import { en } from '../locales/en';
import { ko } from '../locales/ko';
import { pl } from '../locales/pl';
import { zh } from '../locales/zh';

// The Inbox's copy: en, ko, pl and zh each own every key, and no
// translation drops or invents a {placeholder}.
const KEYS = Object.keys(en).filter((k) => k.startsWith('inbox.'));
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const RENAMED = ['notification.title', 'notification.empty', 'notification.close', 'palette.cmd.showNotifications', 'settings.sc.toggleNotifications'];

describe('inbox.* copy', () => {
  it('has the groups, the bulk actions and the row keys', () => {
    for (const k of ['group.needsYou', 'group.everythingElse', 'picked', 'markRead', 'markUnread', 'archive', 'gone', 'note.todo', 'outside']) expect(KEYS).toContain(`inbox.${k}`);
    for (const k of ['move', 'ends', 'open', 'read', 'archive', 'snooze', 'pick', 'dropPicks', 'markAllRead']) expect(KEYS).toContain(`inbox.keys.${k}`);
    expect((en as Record<string, string>)['notification.title']).toBe('Inbox');
  });
  for (const [name, dict] of Object.entries({ ko, pl, zh }) as [string, Record<string, string>][]) {
    it(`${name}: every key, same placeholders as en`, () => {
      for (const key of [...KEYS, ...RENAMED]) {
        expect(dict[key], key).toBeTruthy();
        expect(placeholders(dict[key]), key).toEqual(placeholders((en as Record<string, string>)[key]));
      }
    });
    it(`${name}: no extra inbox keys`, () => {
      expect(Object.keys(dict).filter((k) => k.startsWith('inbox.')).sort()).toEqual([...KEYS].sort());
    });
  }
});
