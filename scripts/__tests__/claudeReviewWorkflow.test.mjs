// The posted Claude review (.github/workflows/claude-code-review.yml) says
// which commit it read: a comment posted after a push may have read the commit
// before it.
import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { jobs } = YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'claude-code-review.yml'), 'utf8'));

it('the summary starts with the marker and ends with the commit whose files were read', () => {
  const files = jobs.review.steps.find((s) => s.id === 'files');
  // Taken from the fetched ref the diff and the files come from.
  const fetched = files.run.indexOf('refs/pull/${PR_NUMBER}/head:refs/remotes/pr/head');
  const recorded = files.run.indexOf('echo "head_sha=$(git rev-parse pr/head)" >> "$GITHUB_OUTPUT"');
  expect(fetched).toBeGreaterThan(-1);
  expect(recorded).toBeGreaterThan(fetched);
  expect(files.run.match(/git fetch/g)).toHaveLength(1);

  const post = jobs.review.steps.find((s) => s.name === 'Post the summary and label');
  expect(post.env.REVIEWED_SHA).toBe('${{ steps.files.outputs.head_sha }}');
  const writes = post.run.split('\n').filter((line) => line.includes('"$RUNNER_TEMP/summary.md"'));
  expect(writes[0]).toContain("{ echo '<!-- claude-review -->'; ");
  expect(writes.slice(-2).map((line) => line.trim())).toEqual([
    String.raw`printf '\nReviewed commit: %s\n' "$REVIEWED_SHA" >> "$RUNNER_TEMP/summary.md"`,
    'gh pr comment "$PR_NUMBER" --body-file "$RUNNER_TEMP/summary.md"',
  ]);
});
