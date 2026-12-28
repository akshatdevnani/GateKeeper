import { defineConfig } from 'vitest/config';

// Opt-in suite that calls the real Groq free tier. Each test file skips unless GK_LIVE=1.
export default defineConfig({
  test: {
    include: ['src/**/*.live.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
