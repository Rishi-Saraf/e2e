/**
 * Checks that `getByLabel` matches elements labelled by `aria-label`,
 * `aria-labelledby`, or `<label>`, and skips elements named only by their
 * own text. Runs on `web()` and, via `e2e.bidi.config.ts`, on `bidi()`.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test.describe('getByLabel', { platforms: ['web'] }, () => {
  test('skips a button named by its own text', async ({ screen, context }) => {
    await context.goto(content(`<button>Contacts</button><div role="tab" aria-label="Contacts">C</div>`));
    await expect(screen.getByLabel('Contacts')).toHaveCount(1);
    await expect(screen.getByLabel('Contacts')).toHaveText('C');
  });

  test('matches a control by exact, substring, and regex label queries', async ({ screen, context }) => {
    await context.goto(content(`<label for="email">Work   email</label><input id="email"><button>Work email</button>`));
    await expect(screen.getByLabel('Work email')).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel('work', { exact: false })).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel(/^Work\s+email$/)).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel('Work')).toHaveCount(0);
  });

  test('matches a control labelled by aria-labelledby or by a label around it', async ({ screen, context }) => {
    await context.goto(
      content(`
        <span id="billing">Billing address</span><input id="by-labelledby" aria-labelledby="billing"><button>Billing address</button>
        <label>Phone <input id="by-wrapping-label"></label><button>Phone</button>
      `),
    );
    await expect(screen.getByLabel('Billing address')).toHaveAttribute('id', 'by-labelledby');
    await expect(screen.getByLabel('Phone')).toHaveAttribute('id', 'by-wrapping-label');
  });

  test('skips elements named only by a placeholder, title, alt text, or fieldset legend', async ({ screen, context }) => {
    await context.goto(
      content(`
        <input placeholder="Search">
        <input title="Coupon code">
        <img alt="Company logo" width="10" height="10">
        <fieldset><legend>Shipping</legend><input></fieldset>
      `),
    );
    await expect(screen.getByRole('textbox', { name: 'Search' })).toHaveCount(1);
    await expect(screen.getByLabel('Search')).toHaveCount(0);
    await expect(screen.getByRole('textbox', { name: 'Coupon code' })).toHaveCount(1);
    await expect(screen.getByLabel('Coupon code')).toHaveCount(0);
    await expect(screen.getByRole('image', { name: 'Company logo' })).toHaveCount(1);
    await expect(screen.getByLabel('Company logo')).toHaveCount(0);
    await expect(screen.getByRole('group', { name: 'Shipping' })).toHaveCount(1);
    await expect(screen.getByLabel('Shipping')).toHaveCount(0);
  });

  test('matches a labelled control inside a frame and skips a button named by its own text there', async ({ screen, context }) => {
    const frame = content(`<label for="card">Card number</label><input id="card"><button>Card number</button>`);
    await context.goto(content(`<iframe src="${frame}"></iframe>`));
    await expect(screen.frameLocator('iframe').getByLabel('Card number')).toHaveAttribute('id', 'card');
    await expect(screen.frameLocator('iframe').getByLabel('card', { exact: false })).toHaveAttribute('id', 'card');
  });
});
