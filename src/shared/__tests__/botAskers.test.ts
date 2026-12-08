import { describe, expect, it } from 'vitest';
import { ASKER_LIMITS, askerGranted, askerIdentity, grantAsker, isDefaultAskers, sanitizeBotAskers } from '../botAskers';

const REPO = 'github.com/acme/app';
const grant = (identity: string, repoKey = REPO, at = 1) => ({ identity, repoKey, at });

describe('askerIdentity', () => {
  it('names a person by forge and login, lower-case; GitHub and GitLab people are different', () => {
    expect(askerIdentity(REPO, 'Alice')).toBe('github.com/alice');
    expect(askerIdentity('gitlab.example.com/team/app', 'alice.b')).toBe('gitlab.example.com/alice.b');
    expect(askerIdentity(REPO, 'alice.b')).toBeNull();
    expect(askerIdentity(REPO, '-bad')).toBeNull();
    expect(askerIdentity(REPO, null)).toBeNull();
  });
});

describe('sanitizeBotAskers', () => {
  it('keeps a well-formed list, dropping the grants its mode does not use and repeats', () => {
    expect(sanitizeBotAskers({ mode: 'these', people: [grant('github.com/alice'), grant('github.com/alice')], extra: [grant('github.com/bob')] }))
      .toEqual({ mode: 'these', people: [grant('github.com/alice')] });
    expect(sanitizeBotAskers({ mode: 'only-me' })).toEqual({ mode: 'only-me' });
  });

  it('refuses a malformed list on write, and reads one as only the owner: never wider', () => {
    const bad = [
      { mode: 'everyone' },
      { mode: 'these', people: [grant('gitlab.example.com/alice')] }, // forge differs from the repository's
      { mode: 'these', people: [grant('github.com/alice', 'acme/app')] }, // not a normalised key
      { mode: 'these', people: Array.from({ length: ASKER_LIMITS.GRANTS_MAX + 1 }, (_, i) => grant(`github.com/u${i}`)) },
      'only-me',
    ];
    for (const raw of bad) {
      expect(sanitizeBotAskers(raw)).toBeNull();
      expect(sanitizeBotAskers(raw, { read: true })).toEqual({ mode: 'only-me' });
    }
  });

  it('tells the default apart: no list, or trusted authors with no extra grant', () => {
    expect(isDefaultAskers(undefined)).toBe(true);
    expect(isDefaultAskers({ mode: 'everyone-trusted' })).toBe(true);
    expect(isDefaultAskers({ mode: 'everyone-trusted', extra: [grant('github.com/alice')] })).toBe(false);
    expect(isDefaultAskers({ mode: 'only-me' })).toBe(false);
  });
});

describe('grantAsker', () => {
  it('adds on top of the trusted authors in the default mode, into the people in these, and turns only-me into these', () => {
    expect(grantAsker(undefined, 'github.com/alice', REPO, 5)).toEqual({ kind: 'add', askers: { mode: 'everyone-trusted', extra: [grant('github.com/alice', REPO, 5)] } });
    expect(grantAsker({ mode: 'these', people: [grant('github.com/bob')] }, 'github.com/alice', REPO, 5))
      .toEqual({ kind: 'add', askers: { mode: 'these', people: [grant('github.com/bob'), grant('github.com/alice', REPO, 5)] } });
    expect(grantAsker({ mode: 'only-me' }, 'github.com/alice', REPO, 5)).toEqual({ kind: 'add', askers: { mode: 'these', people: [grant('github.com/alice', REPO, 5)] } });
  });

  it('a grant holds for its own repository only; a person already granted closes as listed; a full list refuses', () => {
    const askers = { mode: 'these' as const, people: [grant('github.com/alice')] };
    expect(askerGranted(askers, 'github.com/alice', REPO)).toBe(true);
    expect(askerGranted(askers, 'github.com/alice', 'github.com/acme/other')).toBe(false);
    expect(grantAsker(askers, 'github.com/alice', REPO, 9)).toEqual({ kind: 'listed' });
    const full = { mode: 'everyone-trusted' as const, extra: Array.from({ length: ASKER_LIMITS.GRANTS_MAX }, (_, i) => grant(`github.com/u${i}`)) };
    expect(grantAsker(full, 'github.com/alice', REPO, 9)).toEqual({ kind: 'full' });
  });
});
