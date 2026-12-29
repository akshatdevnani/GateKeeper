import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'apps/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
      'packages/*/eval/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    exclude: ['tests/compat/**', 'tests/system/**', '**/node_modules/**'],
    environment: 'node',
    passWithNoTests: false,
  },
});
