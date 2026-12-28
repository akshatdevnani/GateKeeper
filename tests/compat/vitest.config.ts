import { defineConfig } from 'vitest/config';

// Black-box suite: spawns real processes, so it is not part of the root `pnpm test`.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.live.test.ts', '**/node_modules/**'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
