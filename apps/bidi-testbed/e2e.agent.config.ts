import type { E2EConfig } from 'e2e';
import { gateway } from 'ai';
import base from './e2e.config.ts';

/**
 * Agentic suite against the BiDi testbed app. Run by hand with a model key:
 *
 *   AI_GATEWAY_API_KEY=... pnpm --filter @e2e-dev/bidi-testbed test:agent
 *   AI_GATEWAY_API_KEY=... E2E_BIDI_BROWSER=firefox pnpm --filter @e2e-dev/bidi-testbed test:agent
 *
 * `E2E_MODEL` overrides the pinned model.
 */
export default {
  ...base,
  projectId: 'dev.e2e.bidi-testbed-agent',
  tests: 'tests-agent/**/*.e2e.ts',
  timeout: 300_000,
  agents: {
    default: {
      model: gateway(process.env.E2E_MODEL ?? 'openai/gpt-6-luna-fast'),
      judgmentTimeout: 90_000,
      context: 'This is the WebDriver BiDi testbed web app with interactive test pages for forms, dialogs, tabs, frames, and controls.',
    },
  },
} satisfies E2EConfig;
