import { defineConfig } from 'vitest/config';

/**
 * Unit tests drive the engine through a scripted agent-device client and run
 * fully in parallel. Real simulators and emulators are the mobile benchmark's,
 * which CI runs on both platforms.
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
          // A developer's device selection or remote daemon URL would override the pools set up by the tests.
          env: { E2E_DEVICE: '', AGENT_DEVICE_DAEMON_BASE_URL: '' },
          include: ['tests/unit/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          pool: 'forks',
        },
      },
    ],
  },
});
