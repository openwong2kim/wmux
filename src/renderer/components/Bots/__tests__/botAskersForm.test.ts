// The Who can ask draft the bot settings page edits.
import { describe, expect, it } from 'vitest';
import { activeGrants, addPerson, addedGrants, askersDraft, askersPatch, copyTrusted, removeGrant, sameAskers, setMode, typedIdentity } from '../botAskersForm';
import { ASKER_LIMITS } from '../../../../shared/botAskers';

const REPO = 'github.com/acme/widgets';

describe('botAskersForm', () => {
  it('starts from the default mode for a bot with no list, and saves the default as null', () => {
    expect(askersDraft(undefined)).toEqual({ mode: 'everyone-trusted' });
    expect(askersPatch({ mode: 'everyone-trusted' })).toBeNull();
    expect(askersPatch({ mode: 'only-me' })).toEqual({ mode: 'only-me' });
  });

  it('reads a typed login on the repository\'s forge only', () => {
    expect(typedIdentity('@Alice', REPO)).toBe('github.com/alice');
    expect(typedIdentity('github.com/bob', REPO)).toBe('github.com/bob');
    expect(typedIdentity('gitlab.com/bob', REPO)).toBeNull();
    expect(typedIdentity('not a login', REPO)).toBeNull();
    expect(typedIdentity('gitlab.example.com/carol.x', 'gitlab.example.com/g/p')).toBe('gitlab.example.com/carol.x');
  });

  it('adds a person for the bot\'s repository to the list the mode reads, and refuses the rest', () => {
    const trusted = addPerson({ mode: 'everyone-trusted' }, 'alice', REPO, 5);
    expect(trusted).toEqual({ ok: true, askers: { mode: 'everyone-trusted', extra: [{ identity: 'github.com/alice', repoKey: REPO, at: 5 }] } });
    const these = addPerson({ mode: 'these' }, 'alice', REPO, 5);
    expect(these.ok && activeGrants(these.askers)).toEqual([{ identity: 'github.com/alice', repoKey: REPO, at: 5 }]);
    expect(addPerson({ mode: 'only-me' }, 'alice', REPO, 5)).toEqual({ ok: false, error: 'only-me' });
    expect(addPerson({ mode: 'these' }, 'alice', undefined, 5)).toEqual({ ok: false, error: 'no-repo' });
    expect(addPerson({ mode: 'these' }, '!!', REPO, 5)).toEqual({ ok: false, error: 'invalid' });
    if (!these.ok) throw new Error('not added');
    expect(addPerson(these.askers, 'Alice', REPO, 6)).toEqual({ ok: false, error: 'listed' });
    const full = { mode: 'these' as const, people: Array.from({ length: ASKER_LIMITS.GRANTS_MAX }, (_, i) => ({ identity: `github.com/u${i}`, repoKey: REPO, at: 1 })) };
    expect(addPerson(full, 'alice', REPO, 5)).toEqual({ ok: false, error: 'full' });
  });

  it('removes one grant, keeping a same-named one for another repository', () => {
    const a = { mode: 'these' as const, people: [{ identity: 'github.com/a', repoKey: REPO, at: 1 }, { identity: 'github.com/a', repoKey: 'github.com/acme/old', at: 1 }] };
    expect(removeGrant(a, { identity: 'github.com/a', repoKey: REPO }).people).toEqual([{ identity: 'github.com/a', repoKey: 'github.com/acme/old', at: 1 }]);
  });

  it('copies the trusted authors on this forge into These people, once each, up to the cap', () => {
    const out = copyTrusted({ mode: 'these', people: [{ identity: 'github.com/a', repoKey: REPO, at: 1 }] }, ['a', 'B', 'gitlab.com/c', 'x y'], REPO, 9);
    expect(activeGrants(out).map((g) => g.identity)).toEqual(['github.com/a', 'github.com/b']);
    expect(copyTrusted({ mode: 'everyone-trusted' }, ['a'], REPO, 9)).toEqual({ mode: 'everyone-trusted' });
    // On GitLab a bare trusted author is a GitHub login, never copied as a same-named GitLab user.
    const gl = copyTrusted({ mode: 'these' }, ['bob', 'gitlab.example.com/carol', 'github.com/dan'], 'gitlab.example.com/g/p', 9);
    expect(activeGrants(gl).map((g) => g.identity)).toEqual(['gitlab.example.com/carol']);
  });

  it('names the people a change lets in, and compares lists by what they say', () => {
    const before = { mode: 'these' as const, people: [{ identity: 'github.com/a', repoKey: REPO, at: 1 }] };
    const after = { ...before, people: [...before.people, { identity: 'github.com/b', repoKey: REPO, at: 2 }] };
    expect(addedGrants(before, after).map((g) => g.identity)).toEqual(['github.com/b']);
    expect(addedGrants(after, before)).toEqual([]);
    expect(addedGrants({ mode: 'only-me' }, setMode(after, 'these')).length).toBe(2);
    expect(sameAskers(before, { mode: 'these', people: [{ identity: 'github.com/a', repoKey: REPO, at: 99 }] })).toBe(true);
    expect(sameAskers(before, after)).toBe(false);
  });
});
