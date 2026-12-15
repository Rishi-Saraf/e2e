import { defineConfig } from 'vitest/config';

/**
 * Unit tests run offline and fully in parallel. Integration tests launch the
 * pinned Chromium, downloading it on the first run, so their concurrency is
 * bounded and their setup may take minutes. They are not part of `test`: run
 * them with `pnpm --filter @e2e-dev/bidi test:integration`. The rest of the
 * real-browser coverage runs through the testbed:
 * `pnpm --filter @e2e-dev/testbed test:bidi`.
 */
export default defineConfig({
  test: {
    pool: 'forks',
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          pool: 'forks',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 300_000,
          pool: 'forks',
          maxWorkers: 2,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
