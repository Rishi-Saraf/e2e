import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('a reviewer sees the comment', { session: 'author', sessions: ['reviewer'] }, async ({ screen, context }) => {
  const reviewer = await context.create({ name: 'reviewer', session: 'reviewer' });
  await screen.navigate('/documents/42');
  await reviewer.screen.navigate('/documents/42');

  await screen.getByLabel('Comment').fill('Ready for review');
  await screen.getByRole('button', 'Post').tap();

  await expect(reviewer.screen.getByText('Ready for review')).toBeVisible();
});
