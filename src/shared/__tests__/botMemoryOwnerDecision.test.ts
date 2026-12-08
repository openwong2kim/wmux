// A note that reads as the owner deciding is protected from the tidy-up.
import { describe, expect, it } from 'vitest';
import { readsAsOwnerDecision } from '../botMemoryOwnerDecision';
import { isProtectedEntry } from '../botMemoryTidy';

describe('readsAsOwnerDecision', () => {
  it.each([
    'Owner picked CSV export first.',
    'The user decided to ship on Fridays.',
    'Release notes in English, approved by the owner.',
    'Squash merges only, per the owner.',
    "Owner: 'keep the old API for one release'",
    "Dark theme default was the owner's call.",
    'User prefers short PR titles.',
    '오너가 CSV 내보내기를 먼저 하기로 결정했다.',
    '사용자는 PR 제목을 짧게 원함.',
    '배포는 금요일, 오너 승인.',
    'Owner requested weekly reports.',
    'The owner selected plan B.',
    'Owner requires two reviewers.',
    'Owner insists on tabs.',
    '오너는 탭을 선호.',
    '오너가 CSV를 먼저 하기로 함.',
    '오너가 다크 모드를 원해.',
  ])('reads "%s" as the owner deciding', (text) => {
    expect(readsAsOwnerDecision(text)).toBe(true);
  });

  it.each([
    'The code owner approved the CODEOWNERS change.',
    'The team decided to use pnpm.',
    'The co-owner picked the logo.',
    'owner: ctx_ab12 runs the nightly job.',
    'The repo uses pnpm workspaces.',
    'Asked the owner, reviewer picked option B.',
  ])('does not read "%s" as the owner deciding', (text) => {
    expect(readsAsOwnerDecision(text)).toBe(false);
  });

  it('makes a note protected from the tidy-up', () => {
    expect(isProtectedEntry('Owner picked CSV export first.', new Set())).toBe(true);
    expect(isProtectedEntry('The repo uses pnpm workspaces.', new Set())).toBe(false);
  });
});
