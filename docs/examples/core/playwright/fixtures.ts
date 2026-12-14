import { test as base } from '@playwright/test';
import { launch, type Context } from '@e2e-dev/core';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

export const test = base.extend<{ shop: Context<WebEngine> }>({
  shop: async ({}, use, testInfo) => {
    await using shop = await launch(web(), {
      name: testInfo.testId,
      app: { url: 'http://127.0.0.1:3000' },
      agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
      cache: { dir: '.e2e/cache' },
    });
    await shop.app.open();
    await use(shop);
    if (testInfo.status !== testInfo.expectedStatus) {
      const shot = await shop.screen.screenshot('failure');
      await testInfo.attach('e2e screenshot', { path: shot, contentType: 'image/png' });
    }
  },
});
