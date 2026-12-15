import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    pool: 'forks',
    maxWorkers: 3,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Every test starts the scripted agent, a Node process that loads the ACP and MCP SDKs: cached compilation makes each start cheaper.
    env: { E2E_TELEMETRY_DISABLED: '1', NODE_COMPILE_CACHE: join(tmpdir(), 'e2e-acp-compile-cache') },
  },
});
