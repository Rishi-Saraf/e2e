/**
 * Adapted from microsoft/playwright tests/page/page-wait-for-request.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `context.waitForRequest` takes a URL
 * pattern or a predicate, `page.waitForEvent('request', predicate)` becomes
 * `context.waitForRequest(predicate)`, and the request's `url()` is its `url`.
 */

/*
 * Not ported:
 * - should respect default timeout: needs `page.setDefaultTimeout`; e2e reads
 *   `actionTimeout` from the config.
 * - The TimeoutError class and the error stack pointing at the call: e2e fails
 *   the step with a code instead.
 * - The URL Playwright cuts short in its log line: e2e prints the pattern whole.
 */

import vm from 'node:vm';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { PREFIX } from './helpers.ts';

const EMPTY_PAGE = `${PREFIX}/empty.html`;

test.describe('page wait for request', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should work', async ({ context, screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const [request] = await Promise.all([
      context.waitForRequest(`${PREFIX}/digits/2.png`),
      screen.evaluate(`() => {
        void fetch('/digits/1.png');
        void fetch('/digits/2.png');
        void fetch('/digits/3.png');
      }`),
    ]);
    expect(request.url).toBe(`${PREFIX}/digits/2.png`);
  });

  test('should work with predicate', async ({ context, screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const [request] = await Promise.all([
      context.waitForRequest((candidate) => candidate.url === `${PREFIX}/digits/2.png`),
      screen.evaluate(`() => {
        void fetch('/digits/1.png');
        void fetch('/digits/2.png');
        void fetch('/digits/3.png');
      }`),
    ]);
    expect(request.url).toBe(`${PREFIX}/digits/2.png`);
  });

  test('should respect timeout', async ({ context }) => {
    const error = await context.waitForRequest(() => false, { timeout: 1 }).then(() => undefined, (caught: Error) => caught);
    expect(error?.message).toContain('waitForRequest');
    expect(error?.message).toMatch(/exceeded its timeout|timed out/);
  });

  test('should log the url', async ({ context }) => {
    const pattern = 'long-long-long-long-long-long-long-long-long-long-long-long-long-long.css';
    const error = await context.waitForRequest(pattern, { timeout: 1000 }).catch((caught: Error) => caught);
    expect((error as Error).message).toContain(`"${pattern}"`);
  });

  test('should work with no timeout', async ({ context, screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const [request] = await Promise.all([
      context.waitForRequest(`${PREFIX}/digits/2.png`, { timeout: 0 }),
      screen.evaluate(`() => setTimeout(() => {
        void fetch('/digits/1.png');
        void fetch('/digits/2.png');
        void fetch('/digits/3.png');
      }, 50) && null`),
    ]);
    expect(request.url).toBe(`${PREFIX}/digits/2.png`);
  });

  test('should work with url match', async ({ context, screen }) => {
    await screen.navigate(EMPTY_PAGE);
    const [request] = await Promise.all([
      context.waitForRequest(/digits\/\d\.png/),
      screen.evaluate(`() => {
        void fetch('/digits/1.png');
      }`),
    ]);
    expect(request.url).toBe(`${PREFIX}/digits/1.png`);
  });

  test('should work with url match regular expression from a different context', async ({ context, screen }) => {
    const vmContext = vm.createContext();
    const regexp = vm.runInContext('new RegExp(/digits\\/\\d\\.png/)', vmContext) as RegExp;

    await screen.navigate(EMPTY_PAGE);
    const [request] = await Promise.all([
      context.waitForRequest(regexp),
      screen.evaluate(`() => {
        void fetch('/digits/1.png');
      }`),
    ]);
    expect(request.url).toBe(`${PREFIX}/digits/1.png`);
  });
});
