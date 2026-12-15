import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

/**
 * Unit tests are pure and run fully in parallel. Integration tests own real
 * browser processes, so their concurrency is bounded: oversubscribing CPUs
 * starves them into timeouts that are indistinguishable from product failures.
 */
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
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
          hookTimeout: 30_000,
          pool: 'forks',
          // CI's runners take 3. Locally, a third of the cores, up to 6, measured
          // fastest with no timeouts on an 18-core machine.
          maxWorkers: process.env['CI'] ? 3 : Math.max(1, Math.min(6, Math.floor(availableParallelism() / 3))),
          minWorkers: 1,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
