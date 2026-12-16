/**
 * Adapted from microsoft/playwright tests/page/frame-goto.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: the stalled `/frames/script.js` is a route that sends
 * the request to a path the server never answers.
 */

/*
 * Not ported:
 * - should navigate subframes: frame.goto and Frame objects.
 * - should reject when frame detaches: frame.goto and Frame objects.
 * - should return matching responses: frame.goto, Frame objects, and per-request server responses.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { PREFIX } from './helpers.ts';

test.describe('frame goto', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should continue after client redirect', async ({ context, screen }) => {
    let requestedScript = false;
    await context.route('**/frames/script.js', (route) => {
      requestedScript = true;
      return route.continue({ url: `${PREFIX}/never` });
    });
    const url = `${PREFIX}/frames/child-redirect.html`;
    await expect(screen.navigate(url, { timeout: 5000, waitUntil: 'networkidle' })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('timed out'),
    });
    expect(requestedScript).toBe(true);
  });
});
