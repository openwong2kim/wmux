import { describe, expect, it } from 'vitest';
import { draftStillSuggested } from '../BotLookAround';

describe('draftStillSuggested', () => {
  const draft = 'Review PR #12 and say what blocks it';
  it('holds while the drafted words are there, edited or added to', () => {
    expect(draftStillSuggested(draft, draft)).toBe(true);
    expect(draftStillSuggested(draft, `${draft}, then merge`)).toBe(true);
    expect(draftStillSuggested(draft, 'Please review PR #12 and say what blocks it today')).toBe(true);
  });
  it('ends when the box is empty or retyped', () => {
    expect(draftStillSuggested(draft, '')).toBe(false);
    expect(draftStillSuggested(draft, '   ')).toBe(false);
    expect(draftStillSuggested(draft, 'what is the status of the release?')).toBe(false);
  });
});
