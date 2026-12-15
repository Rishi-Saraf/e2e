/** Mask placement stops animations inside shadow roots too, and restores endless ones afterwards. */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { placeMasks, removeMasks } from '@e2e-dev/dom';

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});

afterAll(async () => {
  await browser.close();
});

it('cancels an endless animation inside a shadow root while masks are placed, and resumes it after', async () => {
  await page.setContent('<div id="host"></div>');
  await page.evaluate(() => {
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    input.type = 'password';
    shadow.append(input);
    const animation = input.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], { duration: 1_000, iterations: Infinity });
    Object.assign(window, { passwordAnimation: animation });
  });
  const state = await page.evaluate(placeMasks, 'input[type=password i]');
  expect(state.count).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { passwordAnimation: Animation }).passwordAnimation.playState)).toBe('idle');
  await page.evaluate(removeMasks, 'input[type=password i]');
  expect(await page.evaluate(() => (window as unknown as { passwordAnimation: Animation }).passwordAnimation.playState)).toBe('running');
});
