/**
 * Adapted from microsoft/playwright tests/page/page-wait-for-navigation.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.waitForNavigation()` is `screen.waitForURL` with the URL the
 * navigation lands on, and a `url` matcher is a RegExp.
 */

/*
 * Not ported:
 * - should work with both domcontentloaded and load: needs `waitForNavigation({ waitUntil })`.
 * - should work with commit: needs `waitForNavigation({ waitUntil: 'commit' })`.
 * - should work with clicking on links which do not commit navigation: needs an HTTPS server with a bad certificate.
 * - should work when subframe issues window.stop(): needs `frameattached` and `framenavigated` events.
 * - should work on frame: needs `frame.waitForNavigation`.
 * - should fail when frame detaches: needs `frame.waitForNavigation`.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content, CROSS, PREFIX } from './helpers.ts';

const EMPTY_PAGE = `${PREFIX}/empty.html`;

test.describe('page wait for navigation', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should work', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    await Promise.all([
      screen.waitForURL('/grid.html'),
      screen.evaluate('(url) => { window.location.href = url; }', `${PREFIX}/grid.html`),
    ]);
    expect(await screen.url()).toContain('grid.html');
  });

  test('should respect timeout', async ({ screen }) => {
    // e2e opens no page before the first goto, where Playwright starts on about:blank.
    await screen.navigate('/one-style.html');
    const promise = screen.waitForURL('/frame.html', { timeout: 5000 });
    await screen.navigate(EMPTY_PAGE);
    const error = await promise.catch((caught: Error) => caught);
    expect((error as Error).message).toContain('/frame.html');
    expect((error as Error).message).toContain(EMPTY_PAGE);
  });

  test('should work with clicking on anchor links', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const page = content("<a href='#foobar'>foobar</a>");
    await screen.navigate(page);
    await Promise.all([
      screen.waitForURL(`${page}#foobar`),
      screen.locator('a').tap(),
    ]);
    expect(await screen.url()).toBe(`${PREFIX}${page}#foobar`);
  });

  test('should work with history.pushState()', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    await screen.navigate(content(`
      <a onclick='javascript:pushState()'>SPA</a>
      <script>
        function pushState() { history.pushState({}, '', 'wow.html') }
      </script>
    `));
    await Promise.all([
      screen.waitForURL('/wow.html'),
      screen.locator('a').tap(),
    ]);
    expect(await screen.url()).toBe(`${PREFIX}/wow.html`);
  });

  test('should work with history.replaceState()', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    await screen.navigate(content(`
      <a onclick='javascript:replaceState()'>SPA</a>
      <script>
        function replaceState() { history.replaceState({}, '', '/replaced.html') }
      </script>
    `));
    await Promise.all([
      screen.waitForURL('/replaced.html'),
      screen.locator('a').tap(),
    ]);
    expect(await screen.url()).toBe(`${PREFIX}/replaced.html`);
  });

  test('should work with DOM history.back()/history.forward()', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    await screen.navigate(content(`
      <a id=back onclick='javascript:goBack()'>back</a>
      <a id=forward onclick='javascript:goForward()'>forward</a>
      <script>
        function goBack() { history.back(); }
        function goForward() { history.forward(); }
        history.pushState({}, '', '/first.html');
        history.pushState({}, '', '/second.html');
      </script>
    `));
    expect(await screen.url()).toBe(`${PREFIX}/second.html`);
    await Promise.all([
      screen.waitForURL('/first.html'),
      screen.locator('a#back').tap(),
    ]);
    expect(await screen.url()).toBe(`${PREFIX}/first.html`);
    await Promise.all([
      screen.waitForURL('/second.html'),
      screen.locator('a#forward').tap(),
    ]);
    expect(await screen.url()).toBe(`${PREFIX}/second.html`);
  });

  test('should work with url match', async ({ screen }) => {
    // e2e opens no page before the first goto, where Playwright starts on about:blank.
    await screen.navigate(content('<p>blank</p>'));
    let response1 = false;
    const response1Promise = screen.waitForURL(/one-style\.html/).then(() => (response1 = true));
    let response2 = false;
    const response2Promise = screen.waitForURL(/\/frame.html/).then(() => (response2 = true));
    let response3 = false;
    const response3Promise = screen.waitForURL(/[?&]foo=bar/).then(() => (response3 = true));
    expect(response1).toBe(false);
    expect(response2).toBe(false);
    expect(response3).toBe(false);
    await screen.navigate(EMPTY_PAGE);
    expect(response1).toBe(false);
    expect(response2).toBe(false);
    expect(response3).toBe(false);
    await screen.navigate('/frame.html');
    expect(response1).toBe(false);
    await response2Promise;
    expect(response2).toBe(true);
    expect(response3).toBe(false);
    await screen.navigate('/one-style.html');
    await response1Promise;
    expect(response1).toBe(true);
    expect(response2).toBe(true);
    expect(response3).toBe(false);
    await screen.navigate('/frame.html?foo=bar');
    await response3Promise;
    expect(response1).toBe(true);
    expect(response2).toBe(true);
    expect(response3).toBe(true);
    await screen.navigate('/empty.html');
  });

  test('should work with url match for same document navigations', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    let resolved = false;
    const waitPromise = screen.waitForURL(/third\.html/).then(() => (resolved = true));
    expect(resolved).toBe(false);
    await screen.evaluate("() => { history.pushState({}, '', '/first.html'); }");
    expect(resolved).toBe(false);
    await screen.evaluate("() => { history.pushState({}, '', '/second.html'); }");
    expect(resolved).toBe(false);
    await screen.evaluate("() => { history.pushState({}, '', '/third.html'); }");
    await waitPromise;
    expect(resolved).toBe(true);
  });

  test('should work for cross-process navigations', async ({ screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const url = `${CROSS}/empty.html`;
    const waitPromise = screen.waitForURL(url);
    const gotoPromise = screen.navigate(url);
    await waitPromise;
    expect(await screen.url()).toBe(url);
    expect(await screen.evaluate('document.location.href')).toBe(url);
    await gotoPromise;
  });
});
