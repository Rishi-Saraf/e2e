import { expect } from 'e2e';
import { test } from '@e2e-dev/mobile';

test('greets the name you type', async ({ app, screen }) => {
  await app.open();
  await screen.getByTestId('greet').tap();
  await expect(screen.getByTestId('error')).toHaveText('enter a name first.');

  await screen.getByTestId('name').fill('Ada');
  await screen.getByTestId('greet').tap();
  await expect(screen.getByTestId('greeting')).toHaveText('hello, Ada!');
  await screen.screenshot('greeting');
});
