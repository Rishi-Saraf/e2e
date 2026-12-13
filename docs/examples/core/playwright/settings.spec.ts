import { test } from './fixtures.ts';

test('turns on dark mode', async ({ shop }) => {
  await shop.app.open('/');
  await shop.agent.act('open settings and turn on dark mode');
  await shop.screen.getByRole('switch', 'Dark mode', { checked: true }).waitFor();
});
