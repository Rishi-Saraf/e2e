import { decodeSync } from '@swc/anyfiles-image';
import { expect, test } from 'e2e';
import { readFileSync } from 'node:fs';

test.describe('web content in Chrome', () => {
  test('fills and submits a form', async ({ app, screen }) => {
    await app.open();
    await screen.getByRole('textbox', 'Username').fill('ada');
    await screen.getByRole('textbox', 'Password').fill('hunter2');
    await screen.getByRole('combobox', 'Plan').selectOption('Pro');
    // A number input that holds a value: Chromium clears it when a number is written.
    await screen.getByRole('spinbutton', 'Age').fill('42');
    await screen.getByRole('checkbox', 'Accept terms').check();
    // Thirty unnamed groups deep, past what maxDepth reaches when wrappers count.
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByText('Signed in as ada with 7 chars, plan Pro, age 42, terms')).toBeVisible();
  });

  test('chooses options twice in a row, in a group, and a blank one', async ({ app, screen }) => {
    await app.open();
    // Chromium keeps the menu open after a choice: the second select would press into it.
    await screen.getByRole('combobox', 'Plan').selectOption('Pro');
    await screen.getByRole('combobox', 'Plan').selectOption('Team');
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Team');
    await screen.getByRole('combobox', 'Region').selectOption('Warsaw');
    await expect(screen.getByRole('combobox', 'Region')).toHaveValue('Warsaw');
    await screen.getByRole('combobox', 'Color').selectOption('Red');
    await screen.getByRole('combobox', 'Color').selectOption('');
    await expect(screen.getByRole('combobox', 'Color')).toHaveValue('');
  });

  test('closes the menu of a select whose change handler puts the choice back', async ({ app, screen }) => {
    await app.open();
    const error = await screen
      .getByRole('combobox', 'Locked')
      .selectOption('Other')
      .catch((caught: Error) => caught);
    expect((error as Error).message).toContain('does not show "Other"');
    await expect(screen.getByRole('combobox', 'Locked')).toHaveValue('Kept');
    // Its menu closed: one left open covers the window for the next action.
    await expect(screen.getByRole('menuitem', 'Other')).not.toBeVisible();
  });

  test('reads and taps a button nested two hundred levels deep', async ({ app, screen }) => {
    await app.open();
    await screen.getByRole('button', 'Deep button').tap();
    await expect(screen.getByText('Deep pressed')).toBeVisible();
  });

  test('fills a fractional number and a range', async ({ app, screen }) => {
    await app.open();
    // Chromium keeps the number as a 32-bit float: 1.23 reads back as 1.2300000190734863.
    await screen.getByRole('spinbutton', 'Price').fill('1.23');
    await expect(screen.getByRole('spinbutton', 'Price')).toHaveValue('1.23');
    // Text that is no number is refused before it is sent: Chromium would clear the input.
    const error = await screen
      .getByRole('spinbutton', 'Price')
      .fill('abc')
      .catch((caught: Error) => caught);
    expect((error as Error).message).toContain('takes only a number');
    await expect(screen.getByRole('spinbutton', 'Price')).toHaveValue('1.23');
    await screen.getByRole('slider', 'Volume').fill('11');
    await expect(screen.getByRole('slider', 'Volume')).toHaveValue('11');
    // A step of 0.1 reaches 0.3 as the 32-bit float 0.30000001192092896.
    await screen.getByRole('slider', 'Balance').fill('0.3');
    await expect(screen.getByRole('slider', 'Balance')).toHaveValue('0.3');
    // Its bounds too: `min="0.1"` reads as 0.10000000149011612, above the 64-bit 0.1.
    await screen.getByRole('slider', 'Tint').fill('0.7');
    await expect(screen.getByRole('slider', 'Tint')).toHaveValue('0.7');
    await screen.getByRole('slider', 'Tint').fill('0.1');
    await expect(screen.getByRole('slider', 'Tint')).toHaveValue('0.1');
  });

  test('finds an HTML id the browser toolbar also uses', async ({ app, screen }) => {
    await app.open();
    await screen.getByTestId('reload').tap();
    await expect(screen.getByText('Reloaded')).toBeVisible();
  });

  test('screenshots the page with every password field masked', async ({ app, screen }) => {
    await app.open();
    await screen.getByRole('textbox', 'Password').fill('hunter2');
    const boxes = await Promise.all(['Password', 'Shadow PIN', 'Frame PIN', 'Username'].map((name) => screen.getByRole('textbox', name).boundingBox()));
    const file = await screen.screenshot('masked');
    const image = decodeSync(new Uint8Array(readFileSync(file)));
    // The window is 1000 points wide (`--window-size` in the config): the capture's width over that is its scale.
    const scale = image.width / 1000;
    // The page's, the closed shadow root's, and the frame's password fields are painted black; the username field keeps its pixels.
    const [password, shadow, frame, username] = boxes.map((box) => blackShare(image, box!, scale));
    expect([password, shadow, frame]).toEqual([1, 1, 1]);
    expect(username).toBeLessThan(0.5);
  });
});

/** The share of opaque black pixels inside a box given in window points, a pixel in from each edge so rounding never reaches outside it. */
function blackShare(image: { width: number; data: Uint8Array }, box: { x: number; y: number; width: number; height: number }, scale: number): number {
  const left = Math.ceil(box.x * scale) + 1;
  const top = Math.ceil(box.y * scale) + 1;
  const right = Math.floor((box.x + box.width) * scale) - 1;
  const bottom = Math.floor((box.y + box.height) * scale) - 1;
  let black = 0;
  let total = 0;
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      const at = (row * image.width + column) * 4;
      total += 1;
      if (image.data[at] === 0 && image.data[at + 1] === 0 && image.data[at + 2] === 0 && image.data[at + 3] === 255) black += 1;
    }
  }
  return total === 0 ? 0 : black / total;
}
