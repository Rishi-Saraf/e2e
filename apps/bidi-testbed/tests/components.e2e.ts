import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('Shadow DOM, slots, and advanced iframe edge cases', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/components');
  });

  test('interacts with Closed Shadow DOM, nested Shadow DOM, delegatesFocus, and Shadow contenteditable', async ({ screen }) => {
    await screen.getByLabel('Closed shadow input').fill('secret-shadow');
    await screen.getByRole('button', 'Closed save').tap();
    await expect(screen.getByRole('status', 'Closed shadow status')).toHaveText('closed:secret-shadow');

    await screen.getByRole('button', 'Nested shadow button').tap();
    await expect(screen.getByRole('status', 'Nested shadow status')).toHaveText('nested-clicked');

    const delegatedHost = screen.getByTestId('delegates-focus-host');
    const delegated = screen.getByLabel('Delegated input');
    await delegatedHost.focus();
    await screen.keyboard.type('focused-via-shadow');
    await expect(delegated).toHaveValue('focused-via-shadow');

    const shadowCe = screen.getByRole('textbox', 'Shadow editor');
    await shadowCe.fill('updated inside shadow');
    await expect(shadowCe).toHaveText('updated inside shadow');
  });

  test('interacts with srcdoc, dynamically mounted/navigated, shadow-hosted, and shadow-containing iframes', async ({ screen }) => {
    const srcdoc = screen.frameLocator('#srcdoc-frame');
    await srcdoc.getByLabel('Srcdoc input').fill('inline-doc');
    await srcdoc.getByRole('button', 'Srcdoc apply').tap();
    await expect(srcdoc.getByRole('status', 'Srcdoc status')).toHaveText('sd:inline-doc');

    await screen.getByRole('button', 'Mount dynamic iframe').tap();
    await expect(screen.getByRole('status', 'Dynamic frame status')).toHaveText('loaded:nested');
    const dyn = screen.frameLocator('#dynamic-frame');
    await dyn.getByRole('button', 'Deep action').tap();
    await expect(dyn.getByRole('status', 'Nested frame status')).toHaveText('deep-clicked');

    await screen.getByRole('button', 'Navigate dynamic iframe').tap();
    await expect(screen.getByRole('status', 'Dynamic frame status')).toHaveText('loaded:inner');
    await dyn.getByLabel('Frame note').fill('after-nav');
    await dyn.getByRole('button', 'Apply inner').tap();
    await expect(dyn.getByRole('status', 'Inner frame status')).toHaveText('inner:after-nav');

    const inShadow = screen.frameLocator('#shadow-hosted-frame');
    await inShadow.getByRole('button', 'Deep action').tap();
    await expect(inShadow.getByRole('status', 'Nested frame status')).toHaveText('deep-clicked');

    const shadowInFrame = screen.frameLocator('#shadow-in-iframe');
    await shadowInFrame.getByRole('button', 'Shadow inside iframe').tap();
    await expect(shadowInFrame.getByRole('status', 'Shadow in iframe status')).toHaveText('sii-clicked');
  });

  test('scrolls to and interacts with a cross-origin iframe far below the fold, including keyboard.type', async ({ screen }) => {
    const cross = screen.frameLocator('#cross-below-fold');
    const crossInput = cross.getByLabel('Cross input');
    await crossInput.tap();
    await screen.keyboard.type('typed-cross-origin');
    await cross.getByRole('button', 'Cross submit').tap();
    await expect(cross.getByRole('status', 'Cross-origin status')).toHaveText('cross:typed-cross-origin');

    await crossInput.fill('replaced-cross');
    await cross.getByRole('button', 'Cross submit').tap();
    await expect(cross.getByRole('status', 'Cross-origin status')).toHaveText('cross:replaced-cross');
  });
});
