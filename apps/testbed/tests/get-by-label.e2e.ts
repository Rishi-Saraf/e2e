/**
 * Checks that `getByLabel` matches elements labelled by `aria-label`,
 * `aria-labelledby`, or `<label>`, and skips elements named only by their
 * own text.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content } from './helpers.ts';

test.describe('getByLabel', { platforms: ['web'] }, () => {
  test('uses the referenced link text for the label and its accessible name for the role', async ({ screen }) => {
    await screen.navigate(content(`
      <div id="row" role="treeitem" aria-labelledby="row-link">
        <a id="row-link" href="#alpha" aria-label="Alpha item, status idle">Alpha item<span aria-hidden="true">*</span></a>
      </div>
    `));
    await expect(screen.getByLabel(/^Alpha item, status idle$/)).toHaveAttribute('id', 'row-link');
    await expect(screen.getByLabel('Alpha item, status idle')).toHaveAttribute('id', 'row-link');
    await expect(screen.getByLabel('Alpha item')).toHaveAttribute('id', 'row');
    await expect(screen.getByRole('treeitem', 'Alpha item, status idle')).toHaveAttribute('id', 'row');
  });

  test('does not copy the trigger label onto a listbox or match its overridden label', async ({ screen }) => {
    await screen.navigate(content(`
      <button id="trig" aria-label="Terminal font: JetBrains Mono"><span>JetBrains Mono</span></button>
      <div id="fonts" role="listbox" aria-label="Terminal font" aria-labelledby="trig"></div>
    `));
    await expect(screen.getByLabel(/^Terminal font: JetBrains Mono$/)).toHaveAttribute('id', 'trig');
    await expect(screen.getByLabel('JetBrains Mono')).toHaveAttribute('id', 'fonts');
    await expect(screen.getByLabel('Terminal font')).toHaveCount(0);
  });

  test('ignores tooltips in referenced label text but keeps accessible names', async ({ screen }) => {
    await screen.navigate(content(`
      <button id="b" aria-label="Open options" title="Help"></button>
      <input id="options" aria-labelledby="b">
      <span id="hint" title="Hint"></span>
      <input id="field" aria-labelledby="hint">
      <span id="text">Search<span title="Extra"></span></span>
      <input id="search" aria-labelledby="text">
    `));
    await expect(screen.getByLabel('Help')).toHaveCount(0);
    await expect(screen.getByLabel('Hint')).toHaveCount(0);
    await expect(screen.getByLabel('Open options')).toHaveAttribute('id', 'b');
    await expect(screen.getByLabel('Search')).toHaveAttribute('id', 'search');
    await expect(screen.getByRole('textbox', 'Open options')).toHaveAttribute('id', 'options');
    await expect(screen.getByRole('textbox', 'Hint')).toHaveAttribute('id', 'field');
  });

  test('matches overlapping label references independently in either order', async ({ screen }) => {
    await screen.navigate(content(`
      <div id="whole" aria-label="Group">First <span id="part">Second</span></div>
      <input id="forward" aria-labelledby="whole part">
      <input id="reverse" aria-labelledby="part whole">
    `));
    await expect(screen.getByLabel('Second')).toHaveCount(2);
    await expect(screen.getByLabel('First Second')).toHaveCount(2);
    await expect(screen.getByRole('textbox', 'Group Second')).toHaveAttribute('id', 'forward');
    await expect(screen.getByRole('textbox', 'Second Group')).toHaveAttribute('id', 'reverse');
  });

  test('preserves native labels and distinguishes missing references from empty targets', async ({ screen }) => {
    await screen.navigate(content(`
      <span id="empty"></span><span id="title">Title</span>
      <label for="user">User name</label><input id="user" aria-label="Account" aria-labelledby="missing">
      <input aria-label="Overridden" aria-labelledby="empty">
      <input id="doc" aria-labelledby="missing title">
      <div id="billing"><div>Billing</div><div>address <span aria-hidden="true">*</span></div></div>
      <input id="address" aria-labelledby="billing">
    `));
    await expect(screen.getByLabel('User name')).toHaveAttribute('id', 'user');
    await expect(screen.getByLabel('Account')).toHaveAttribute('id', 'user');
    await expect(screen.getByLabel('Overridden')).toHaveCount(0);
    await expect(screen.getByLabel('Title')).toHaveAttribute('id', 'doc');
    await expect(screen.getByLabel('Billing address')).toHaveAttribute('id', 'address');
  });

  test('reads referenced label text without image alternatives', async ({ screen }) => {
    await screen.navigate(content(`
      <button id="avatar" aria-label="Open account"><img src="data:," alt="Avatar"></button>
      <div id="account" role="menu" aria-labelledby="avatar"></div>
      <button id="edit" aria-label="Avatar">Edit</button>
      <img id="logo" src="data:," alt="Acme"><nav id="site" aria-labelledby="logo"></nav>
    `));
    await expect(screen.getByLabel('Avatar')).toHaveAttribute('id', 'edit');
    await expect(screen.getByLabel(/^Avatar$/)).toHaveAttribute('id', 'edit');
    await expect(screen.getByRole('menu', 'Open account')).toHaveAttribute('id', 'account');
    await expect(screen.getByLabel('Acme')).toHaveAttribute('id', 'site');
  });

  test('reads a wrapping label without the control it labels', async ({ screen }) => {
    await screen.navigate(content(`
      <label><input id="weekly" type="checkbox" aria-labelledby="caption"><span id="caption">Weekly</span> emails</label>
      <label>User name <input id="user" aria-label="Account"></label>
      <label>Volume <button id="mute">Mute</button></label>
    `));
    await expect(screen.getByLabel('Weekly emails')).toHaveAttribute('id', 'weekly');
    await expect(screen.getByLabel('Weekly')).toHaveAttribute('id', 'weekly');
    await expect(screen.getByLabel('User name')).toHaveAttribute('id', 'user');
    await expect(screen.getByLabel('Account')).toHaveAttribute('id', 'user');
    await expect(screen.getByLabel('Volume Mute')).toHaveAttribute('id', 'mute');
  });

  test('skips a button named by its own text', async ({ screen }) => {
    await screen.navigate(content(`<button>Contacts</button><div role="tab" aria-label="Contacts">C</div>`));
    await expect(screen.getByLabel('Contacts')).toHaveCount(1);
    await expect(screen.getByLabel('Contacts')).toHaveText('C');
  });

  test('matches a control by exact, substring, and regex label queries', async ({ screen }) => {
    await screen.navigate(content(`<label for="email">Work   email</label><input id="email"><button>Work email</button>`));
    await expect(screen.getByLabel('Work email')).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel('work', { exact: false })).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel(/^Work\s+email$/)).toHaveAttribute('id', 'email');
    await expect(screen.getByLabel('Work')).toHaveCount(0);
  });

  test('matches a control labelled by aria-labelledby or by a label around it', async ({ screen }) => {
    await screen.navigate(
      content(`
        <span id="billing">Billing address</span><input id="by-labelledby" aria-labelledby="billing"><button>Billing address</button>
        <label>Phone <input id="by-wrapping-label"></label><button>Phone</button>
      `),
    );
    await expect(screen.getByLabel('Billing address')).toHaveAttribute('id', 'by-labelledby');
    await expect(screen.getByLabel('Phone')).toHaveAttribute('id', 'by-wrapping-label');
  });

  test('skips elements named only by a placeholder, title, alt text, or fieldset legend', async ({ screen }) => {
    await screen.navigate(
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

  test('matches a labelled control inside a frame and skips a button named by its own text there', async ({ screen }) => {
    const frame = content(`<label for="card">Card number</label><input id="card"><button>Card number</button>`);
    await screen.navigate(content(`<iframe src="${frame}"></iframe>`));
    await expect(screen.frameLocator('iframe').getByLabel('Card number')).toHaveAttribute('id', 'card');
    await expect(screen.frameLocator('iframe').getByLabel('card', { exact: false })).toHaveAttribute('id', 'card');
  });
});
