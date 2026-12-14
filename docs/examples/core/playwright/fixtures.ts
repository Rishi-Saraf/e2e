import { test as base } from '@playwright/test';
import { launch, type Context } from '@e2e-dev/core';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

type Shop = Context<WebEngine>;

export const test = base.extend<{ shop: Shop }, { root: Shop }>({
  root: [async ({}, use) => {
    await using root = await launch(web(), {
      app: { url: 'http://127.0.0.1:3000' },
      agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
      cache: { dir: '.e2e/cache' },
    });
    await use(root);
  }, { scope: 'worker' }],

  shop: async ({ root }, use, testInfo) => {
    await using shop = await root.create({ name: testInfo.testId });
    await shop.app.open();
    await use(shop);
    if (testInfo.status !== testInfo.expectedStatus) {
      const shot = await shop.screen.screenshot('failure');
      await testInfo.attach('e2e screenshot', { path: shot, contentType: 'image/png' });
    }
  },
});
