import type { E2EConfig } from 'e2e';
import { electron } from '@e2e-dev/electron';

/**
 * The Electron testbed: a small Electron app (`app/`) started from the
 * `electron` package installed here, its windows driven through Chromium's
 * accessibility tree. The windows stay hidden unless `E2E_ELECTRON_HEADED=1`
 * or `--headed`: the engine keeps them from showing, and reads and drives a
 * hidden window the same way.
 */
export const target = {
  name: 'electron',
  engine: electron({ hidden: process.env.E2E_ELECTRON_HEADED !== '1', env: { TESTBED_ENGINE_ENV: '1' } }),
  app: { appPath: '.', launchArguments: ['--greeting=Hello from e2e'] },
};

export default {
  projectId: 'dev.e2e.electron-testbed',
  targets: [target],
  credentials: {
    ada: {
      username: 'ada',
      password: 'hunter2',
    },
  },
} satisfies E2EConfig;
