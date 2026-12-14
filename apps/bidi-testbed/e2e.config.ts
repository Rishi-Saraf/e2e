import type { E2EConfig } from 'e2e';
import { bidi } from '@e2e-dev/bidi';

const PORT = process.env.PORT ?? '4281';
const CROSS_PORT = process.env.CROSS_PORT ?? '4282';

const app = {
  url: `http://127.0.0.1:${PORT}`,
  command: {
    executable: 'node',
    args: ['app/server.mjs'],
    env: { PORT, CROSS_PORT },
  },
};

const rawBrowser = process.env.E2E_BIDI_BROWSER;

function selectTargets(): E2EConfig['targets'] {
  if (rawBrowser === undefined || rawBrowser === 'all') {
    return [
      { name: 'chromium', engine: bidi({ browser: 'chromium' }), app },
      { name: 'firefox', engine: bidi({ browser: 'firefox' }), app },
    ];
  }
  if (rawBrowser === 'chromium' || rawBrowser === 'firefox') {
    return [{ name: rawBrowser, engine: bidi({ browser: rawBrowser }), app }];
  }
  throw new Error(`Invalid E2E_BIDI_BROWSER: ${JSON.stringify(rawBrowser)}. Expected "chromium", "firefox", or "all".`);
}
export default {
  projectId: 'dev.e2e.bidi-testbed',
  targets: selectTargets(),
  credentials: {
    ada: {
      username: 'ada',
      password: 'ada-password-9421',
    },
    grace: {
      username: 'grace',
      password: 'grace-password-3817',
    },
  },
  secrets: {
    apiToken: 'bidi-secret-token-7742',
  },
} satisfies E2EConfig;
