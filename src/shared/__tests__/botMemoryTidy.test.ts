// @wmux-lane unit
import { describe, expect, it } from 'vitest';
import { entryKey, isProtectedEntry, mergeRefusal, parseTidyReply, planTidy, tidyOffsetMinutes, undoTidy } from '../botMemoryTidy';

const notes = [
  'The repo uses pnpm workspaces.',
  'Run pnpm test before a PR.',
  'Run pnpm test before a PR, every time.',
  'The owner reviews in the morning.',
  'Releases happen on Fridays.',
  'Never force-push main.',
];

describe('parseTidyReply', () => {
  it('takes exactly one {"ops":[...]} object and nothing else', () => {
    expect(parseTidyReply('{"ops":[{"op":"remove","ref":1,"keptIn":2}]}')).toEqual([{ op: 'remove', ref: 1, keptIn: 2 }]);
    expect(parseTidyReply('{"ops":[]}')).toEqual([]);
    for (const bad of ['', 'ok', '{"ops":[]} trailing', '{"ops":[],"x":1}', '{"ops":[{"op":"add","text":"x"}]}', '{"ops":[{"op":"merge","refs":[0],"text":"x","why":"y"}]}', '[]']) {
      expect(parseTidyReply(bad), bad).toBeNull();
    }
  });
});

describe('mergeRefusal', () => {
  it('lets entries join in their own words', () => {
    expect(mergeRefusal(['The repo uses pnpm workspaces.', 'Run pnpm test before a PR.'], 'The repo uses pnpm workspaces; run pnpm test before a PR.')).toBeNull();
  });

  it('refuses a merge that adds a word, changes a number or path, or drops a negation', () => {
    expect(mergeRefusal(['Releases happen on Fridays.', 'The owner reviews in the morning.'], 'Owner reviews Mondays.')).toMatch(/adds words/);
    expect(mergeRefusal(['Port 8080 serves the API.', 'The API lives in src/api.'], 'Port 8081 serves the API in src/api.')).toMatch(/8080|adds words/);
    expect(mergeRefusal(['Do not deploy on Friday.', 'Deploys go through CI.'], 'Deploy on Friday through CI.')).toMatch(/negation|rule|drops/);
    expect(mergeRefusal(['Alice is the admin.', 'Bob is a guest.'], 'Bob is the admin.')).toMatch(/drops, moves or reorders/);
    expect(mergeRefusal(['Alice is the admin.', 'Bob is a guest.'], 'Alice is a guest; Bob is the admin.')).toMatch(/drops, moves or reorders/);
    expect(mergeRefusal(['likes tea and coffee', 'likes tea'], 'likes tea and coffee')).toMatch(/removal/);
    expect(mergeRefusal(['Staging host is 10.0.0.1', 'Prod host is 192.168.1.5'], 'Staging host 10.0.0.1 Prod 192.168.1.5 10.168.0.5')).not.toBeNull();
    expect(mergeRefusal(['Alice follows Bob.', 'Bob follows Alice.'], 'Alice follows Bob; Alice follows Bob.')).not.toBeNull();
    expect(mergeRefusal(['Alice likes tea.', 'Alice likes coffee.'], 'Alice likes tea and coffee.')).toBeNull();
    expect(mergeRefusal(['a b c'], 'a b c')).toMatch(/two or more/);
    expect(mergeRefusal(['short', 'tiny'], 'short tiny short tiny short')).toMatch(/longer/);
  });
});

describe('planTidy', () => {
  it('applies a duplicate removal and a merge, all or nothing', () => {
    const parsed = parseTidyReply('{"ops":[{"op":"remove","ref":1,"keptIn":2},{"op":"merge","refs":[3,4],"text":"The owner reviews in the morning; releases happen on Fridays."}]}')!;
    const plan = planTidy(notes, parsed);
    expect(plan).toMatchObject({ ok: true });
    if (!plan.ok) return;
    expect(plan.entries).toEqual([
      'The repo uses pnpm workspaces.',
      'Run pnpm test before a PR, every time.',
      'The owner reviews in the morning; releases happen on Fridays.',
      'Never force-push main.',
    ]);
    expect(plan.ops.map((o) => o.kind)).toEqual(['remove', 'merge']);
  });

  it('refuses the whole run on a protected entry, a non-duplicate removal, a reused entry or too many leaving', () => {
    expect(planTidy(notes, parseTidyReply('{"ops":[{"op":"merge","refs":[5,0],"text":"Never force-push main. The repo uses pnpm workspaces."}]}')!)).toMatchObject({ ok: false });
    expect(planTidy(notes, parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":4}]}')!)).toMatchObject({ ok: false, reason: expect.stringContaining('not a duplicate') });
    expect(planTidy(notes, parseTidyReply('{"ops":[{"op":"remove","ref":1,"keptIn":2},{"op":"remove","ref":1,"keptIn":2}]}')!)).toMatchObject({ ok: false });
    const dupes = ['a cat', 'a cat sat', 'a dog', 'a dog ran'];
    expect(planTidy(dupes, parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":1},{"op":"remove","ref":2,"keptIn":3}]}')!)).toMatchObject({ ok: true });
    expect(planTidy(['x y', 'x y z', 'x y z w'], parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":2},{"op":"remove","ref":1,"keptIn":2}]}')!)).toMatchObject({ ok: false, reason: expect.stringContaining('half') });
  });

  it('counts a removal as a duplicate only on whole words and the same exact tokens', () => {
    expect(planTidy(['Server port 80.', 'Server port 8080.', 'x', 'y'], parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":1}]}')!)).toMatchObject({ ok: false });
    expect(planTidy(['API path /srv/app', 'API path /srv/app/cache', 'x', 'y'], parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":1}]}')!)).toMatchObject({ ok: false });
    expect(planTidy(['value 1', 'value 1.5', 'x', 'y'], parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":1}]}')!)).toMatchObject({ ok: false });
    expect(planTidy(['likes coffee', 'dislikes coffee', 'x', 'y'], parseTidyReply('{"ops":[{"op":"remove","ref":0,"keptIn":1}]}')!)).toMatchObject({ ok: false });
  });

  it('never touches an entry the owner approved on a card', () => {
    const approved = new Set([entryKey('Run pnpm test before a PR.')]);
    expect(isProtectedEntry('Run pnpm test before a PR.', approved)).toBe(true);
    expect(planTidy(notes, parseTidyReply('{"ops":[{"op":"remove","ref":1,"keptIn":2}]}')!, approved)).toMatchObject({ ok: false });
  });
});

describe('undoTidy', () => {
  const parsed = parseTidyReply('{"ops":[{"op":"remove","ref":1,"keptIn":2},{"op":"merge","refs":[3,4],"text":"The owner reviews in the morning; releases happen on Fridays."}]}')!;
  const plan = planTidy(notes, parsed);
  if (!plan.ok) throw new Error('plan');
  const row = { at: 1, ops: plan.ops };

  it('gives back what the run changed', () => {
    const back = undoTidy(plan.entries, row);
    expect(back).toMatchObject({ undone: 2, left: 0 });
    expect([...back.entries].sort()).toEqual([...notes].sort());
  });

  it('never drops an original that reads like the merged text', () => {
    const back = undoTidy(['likes tea and coffee'], { at: 1, ops: [{ kind: 'merge', originals: ['likes tea and coffee', 'likes tea'], text: 'likes tea and coffee' }] });
    expect([...back.entries].sort()).toEqual(['likes tea', 'likes tea and coffee']);
  });

  it('still works after a later write, and leaves an op whose result changed', () => {
    const later = [...plan.entries, 'A new note.'];
    expect(undoTidy(later, row).entries).toContain('A new note.');
    const edited = plan.entries.map((e) => (e.startsWith('The owner reviews') ? 'The owner reviews at noon.' : e));
    expect(undoTidy(edited, row)).toMatchObject({ undone: 1, left: 1 });
  });
});

it('spreads bots over the first hour of the window', () => {
  const m = tidyOffsetMinutes('bot-0000000a');
  expect(m).toBeGreaterThanOrEqual(0);
  expect(m).toBeLessThan(60);
  expect(tidyOffsetMinutes('bot-0000000a')).toBe(m);
});
