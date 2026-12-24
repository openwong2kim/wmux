import { defineConfig } from 'vitest/config';
import base from './vitest.config';
import { CORE_UNIT_TESTS } from './src/test-utils/coreTests';

// `npm run test:linux`: what ubuntu-22.04 runs of the two parallel lanes
// (ci-cross-platform-baseline.yml). The integration lane, which no other Linux
// job runs, and of the unit lane only the files that load the terminal core.
const test = base.test!;
export default defineConfig({
  ...base,
  test: {
    ...test,
    projects: test.projects!.map((project) => {
      const { test: lane } = project as { test: { name: string } };
      return lane.name === 'unit' ? { extends: true as const, test: { ...lane, include: CORE_UNIT_TESTS } } : project;
    }),
  },
});
