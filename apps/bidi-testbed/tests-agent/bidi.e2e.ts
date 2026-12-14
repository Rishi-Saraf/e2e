import { test } from '@e2e-dev/bidi';
import { credentials, expect } from 'e2e';

test('agent signs in and navigates the BiDi testbed', async ({ app, screen, context, agent }) => {
  const ada = credentials.user('ada');
  await app.open('/login');
  await agent.act('Sign in with the given credentials and select the Forest theme', {
    params: { username: ada.username, password: ada.password },
  });

  await expect(context).toHaveURL('/dashboard');
  await expect(screen.getByRole('status', 'Greeting')).toContainText('ada');
  await expect(screen.getByRole('status', 'Saved theme')).toHaveText('forest');
  await agent.assert('The dashboard greets ada and shows the Forest theme');
});
