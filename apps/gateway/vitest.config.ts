import { defineConfig } from 'vitest/config';

import { testCoverage } from '../../vitest.shared.js';

export default defineConfig({
  test: {
    coverage: {
      ...testCoverage(),
      thresholds: {
        statements: 70,
        branches: 70,
        functions: 70,
        lines: 70,
        'src/rate-limiter.ts': { statements: 90, branches: 90, functions: 90, lines: 90 },
        // Paths where a gap costs money or serves a stale config: the app's test script zeroes the
        // global numbers above, but these per-file floors still apply.
        'src/usage-sink.ts': { statements: 85, branches: 80, functions: 70, lines: 88 },
        'src/config-store.ts': { statements: 90, branches: 80, functions: 90, lines: 90 },
      },
    },
  },
});
