import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('subscribe renders no feedback and logs a TypeError (planted bug)', async ({ app, screen }) => {
  await screen.navigate('/e/newsletter-signup');
  const email = screen.getByPlaceholder('you@example.com');
  await email.fill('maria.novak@example.com');
  const logged = app.logs.watch();
  await screen.getByRole('button', 'Subscribe').tap();

  const errors = async () => (await logged.snapshot()).filter((entry) => entry.level === 'error').map((entry) => entry.text).join('\n');
  await expect.poll(errors).toContain(
    "Uncaught TypeError: Cannot read properties of undefined (reading 'subscribe')",
  );
  // Read once the handler has run: a negation passes on the first read.
  await expect(screen.getByTestId('success-message')).not.toBeVisible();
  await expect(screen.getByTestId('error-message')).not.toBeVisible();
  await expect(email).toHaveValue('maria.novak@example.com');
});
