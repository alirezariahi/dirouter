import { mergeConfig } from 'vite';
import { defineConfig } from 'vitest/config';

import { testCoverage } from '../../vitest.shared.js';
import baseConfig from './vite.config';

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      globals: false,
      css: false,
      testTimeout: 30_000,
      setupFiles: ['./src/test-setup.ts'],
      coverage: testCoverage(),
    },
  }),
);
