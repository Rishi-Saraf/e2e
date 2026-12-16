import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('assertion mismatch with a short wait', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('heading', 'Playground')).toHaveText('Not the heading', {
    timeout: 300,
  });
});

test('throws a plain string', async ({ screen }) => {
  await screen.navigate('/');
  throw 'a bare string, not an Error';
});

test('throws a multi-line error with control chars', async ({ screen }) => {
  await screen.navigate('/');
  throw new Error('line one\nline two with a bell\n[31mline three pretending to be red[0m');
});

test('passes beside the failures', async ({ screen }) => {
  await screen.navigate('/');
  await expect(screen.getByRole('heading', 'Playground')).toBeVisible();
});
