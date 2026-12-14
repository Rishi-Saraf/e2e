import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('the agent opens General', async ({ agent, app, context }) => {
  await app.open();
  await agent.act('open {section} settings', { params: { section: 'General' } });

  await agent.assert('the General settings screen is showing');
  await expect(context.locator('role=navigation-bar id=General')).toBeVisible();
});
