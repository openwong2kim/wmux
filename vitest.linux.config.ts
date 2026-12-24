import { defineConfig } from 'vitest/config';
import base from './vitest.config';
import { baselineUnitTests } from './scripts/lib/baseline-tests.mjs';
import { loadsTheCore } from './src/test-utils/coreTests';

// `npm run test:linux`: what ubuntu-22.04 runs of the two parallel lanes
// (ci-cross-platform-baseline.yml). The whole integration lane, which ci.yml
// runs on Windows only, and of the unit lane the files that the older glibc or
// Node 22 can break (scripts/lib/baseline-tests.mjs).
const test = base.test!;
export default defineConfig({
  ...base,
  test: {
    ...test,
    projects: test.projects!.map((project) => {
      const { test: lane } = project as { test: { name: string } };
      return lane.name === 'unit' ? { extends: true as const, test: { ...lane, include: baselineUnitTests({ loadsTheCore }) } } : project;
    }),
  },
});
