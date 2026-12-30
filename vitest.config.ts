import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: [
            'apps/*/src/**/*.test.ts',
            'packages/*/src/**/*.test.ts',
            'packages/*/eval/**/*.test.ts',
            'tests/**/*.test.ts',
          ],
          exclude: [
            'apps/dashboard/**',
            'tests/compat/**',
            'tests/system/**',
            '**/node_modules/**',
          ],
          environment: 'node',
        },
      },
      'apps/dashboard/vitest.config.ts',
    ],
    passWithNoTests: false,
  },
});
