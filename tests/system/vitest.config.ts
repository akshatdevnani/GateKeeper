import { defineConfig } from 'vitest/config';

// Multi-process suite: spawns real gateways and mock-providers, so it is not part of `pnpm test`.
// Files run one at a time because they share Redis DB 15.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
