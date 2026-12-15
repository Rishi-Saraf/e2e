import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test.describe('card fields', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/e/card-fields');
  });

  test('each field reformats, focus moves to the next frame, and Pay enables', async ({ screen }) => {
    const number = screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number');
    const expiry = screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)');
    const cvc = screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code');
    const pay = screen.getByRole('button', 'Pay $96.00');

    await expect(screen.getByTestId('simulation-notice')).toHaveText('Simulated checkout. Use test card details only.');
    await expect(pay).toBeDisabled();
    await number.fill('4242424242424242');
    await expect(number).toHaveValue('4242 4242 4242 4242');
    await expect(expiry).toBeFocused();

    await expiry.fill('1234');
    await expect(expiry).toHaveValue('12 / 34');
    await expect(cvc).toBeFocused();

    await cvc.fill('123');
    await expect(pay).toBeEnabled();
    await pay.tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Payment authorized for card ending 4242');
    await expect(screen.getByTestId('card-checkout')).toHaveAttribute(
      'data-charged',
      'number:expected expiry:expected cvc:expected',
    );
  });

  test('another valid card with the same last four is distinguished without exposing full values', async ({ screen }) => {
    await screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number').fill('4143424242424242');
    await screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)').fill('1234');
    await screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code').fill('123');
    await screen.getByRole('button', 'Pay $96.00').tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Payment authorized for card ending 4242');
    await expect(screen.getByTestId('card-checkout')).toHaveAttribute(
      'data-charged',
      'number:other expiry:expected cvc:expected',
    );
  });

  test('a wrong expiry or security code is reported independently', async ({ screen }) => {
    await screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number').fill('4242424242424242');
    await screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)').fill('1135');
    await screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code').fill('123');
    await screen.getByRole('button', 'Pay $96.00').tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Payment authorized for card ending 4242');
    await expect(screen.getByTestId('card-checkout')).toHaveAttribute(
      'data-charged',
      'number:expected expiry:other cvc:expected',
    );

    await screen.navigate('/e/card-fields');
    await screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number').fill('4242424242424242');
    await screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)').fill('1234');
    await screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code').fill('999');
    await screen.getByRole('button', 'Pay $96.00').tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Payment authorized for card ending 4242');
    await expect(screen.getByTestId('card-checkout')).toHaveAttribute(
      'data-charged',
      'number:expected expiry:expected cvc:other',
    );
  });

  test('frame messages omit full card values and keep parent state minimized', async ({ screen }) => {
    await screen.evaluate(() => {
      const messages: unknown[] = [];
      (window as unknown as { cardFieldMessages: unknown[] }).cardFieldMessages = messages;
      window.addEventListener('message', (event) => {
        if (event.data && typeof event.data === 'object' && (event.data as { type?: unknown }).type === 'card-field') {
          messages.push(event.data);
        }
      });
      return true;
    });

    await screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number').fill('4143424242424242');
    await screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)').fill('1135');
    await screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code').fill('999');
    await screen.getByRole('button', 'Pay $96.00').tap();
    await expect(screen.getByTestId('card-checkout')).toHaveAttribute(
      'data-charged',
      'number:other expiry:other cvc:other',
    );

    const serialized = String(
      await screen.evaluate(() =>
        JSON.stringify((window as unknown as { cardFieldMessages: unknown[] }).cardFieldMessages),
      ),
    );
    const captured = JSON.parse(serialized) as Record<string, unknown>[];
    expect(captured.length >= 3).toBe(true);
    for (const message of captured) {
      const keys = Object.keys(message).toSorted();
      if (message.field === 'number') {
        expect(keys).toEqual(['field', 'last4', 'matched', 'type', 'valid']);
      } else {
        expect(keys).toEqual(['field', 'matched', 'type', 'valid']);
      }
    }
    expect(serialized.includes('4143424242424242')).toBe(false);
    expect(serialized.includes('1135')).toBe(false);
    expect(serialized.includes('999')).toBe(false);
  });

  test('the fields take no input before the page listens for their reports', async ({ screen, context }) => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const number = screen.frameLocator('iframe[title="Secure card number input"]').getByLabel('Card number');
    const expiry = screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)');
    const cvc = screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code');
    // Leave the hydrated page so the assertions can only see the new document.
    await screen.navigate('about:blank');
    await context.route('**/_next/static/**/*.js', async (route) => {
      await held;
      await route.continue();
    });
    // Loading finishes only after the checks on the server HTML release the scripts.
    await Promise.all([
      screen.navigate('/e/card-fields'),
      (async () => {
        try {
          await expect(screen.locator('iframe[title^="Secure"]')).toHaveCount(3);
          await expect(screen.locator('iframe[srcdoc]')).toHaveCount(0);
          for (const field of [number, expiry, cvc]) await expect(field).toHaveCount(0);
        } finally {
          release();
        }
      })(),
    ]);

    // Each fill lands as soon as its field exists, and the page hears all three.
    await number.fill('4242424242424242');
    await expiry.fill('1234');
    await cvc.fill('123');
    await expect(screen.getByRole('button', 'Pay $96.00')).toBeEnabled();
  });

  test('a number that fails the checksum keeps Pay disabled', async ({ screen }) => {
    const frame = screen.frameLocator('iframe[title="Secure card number input"]');
    await frame.getByLabel('Card number').fill('4242424242424241');
    await expect(frame.getByRole('alert')).toHaveText('Your card number is invalid.');
    await screen.frameLocator('iframe[title="Secure expiration date input"]').getByLabel('Expiration (MM / YY)').fill('1234');
    await screen.frameLocator('iframe[title="Secure CVC input"]').getByLabel('Security code').fill('123');
    await expect(screen.getByRole('button', 'Pay $96.00')).toBeDisabled();
  });

  test('an expired date is refused in its frame', async ({ screen }) => {
    const frame = screen.frameLocator('iframe[title="Secure expiration date input"]');
    await frame.getByLabel('Expiration (MM / YY)').fill('0125');
    await expect(frame.getByRole('alert')).toHaveText("Your card's expiration date is in the past.");
  });

  test('a card is still valid in its expiry month', async ({ screen }) => {
    const now = new Date();
    const month = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getFullYear() % 100).padStart(2, '0')}`;
    const frame = screen.frameLocator('iframe[title="Secure expiration date input"]');
    await frame.getByLabel('Expiration (MM / YY)').fill(month);
    await expect(frame.getByLabel('Expiration (MM / YY)')).toHaveAttribute('aria-invalid', 'false');
    await expect(frame.getByRole('alert')).toHaveText('');
  });

  test('the page cannot read inside the sandboxed frames', async ({ screen }) => {
    const readable = await screen.evaluate(() =>
      [...document.querySelectorAll('iframe')].map((frame) => {
        try {
          return frame.contentDocument !== null;
        } catch {
          return false;
        }
      }),
    );
    expect(readable).toEqual([false, false, false]);
  });
});
