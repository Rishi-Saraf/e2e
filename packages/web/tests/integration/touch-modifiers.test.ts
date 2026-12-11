/** How a touch action holds and releases the modifiers it asks for, on a real page whose key presses and releases can fail. */

import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineError } from '@e2e-dev/core/engine';
import { withModifiers } from '../../src/touch.ts';

describe('the modifiers a touch action holds', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
  });

  /** A page that records each key event it sees, whose keyboard fails the steps in `failing` (`up Alt`) after sending them. */
  async function failingPage(failing: readonly string[] = []): Promise<{ readonly page: Page; readonly seen: () => Promise<string[]> }> {
    const page = await browser.newPage();
    await page.setContent('<script>window.seen = []; for (const type of ["keydown", "keyup"]) addEventListener(type, (event) => seen.push(`${type === "keydown" ? "down" : "up"} ${event.key}`))</script>');
    const { keyboard } = page;
    const down = keyboard.down.bind(keyboard);
    const up = keyboard.up.bind(keyboard);
    keyboard.down = async (key) => {
      await down(key);
      if (failing.includes(`down ${key}`)) throw new Error(`down ${key} failed`);
    };
    keyboard.up = async (key) => {
      await up(key);
      if (failing.includes(`up ${key}`)) throw new Error(`up ${key} failed`);
    };
    return { page, seen: () => page.evaluate<string[]>('window.seen') };
  }

  it('releases every key it pressed, last first, and fails the action when a release fails', async () => {
    const { page, seen } = await failingPage(['up Alt']);
    await expect(withModifiers(page, ['Control', 'Alt', 'Shift'], 'tap', new AbortController().signal, async () => 'tapped')).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ message: 'up Alt failed' }),
    });
    expect(await seen()).toEqual(['down Control', 'down Alt', 'down Shift', 'up Shift', 'up Alt', 'up Control']);
    await page.close();
  });

  it('releases a key whose press failed, since the press may have reached the page', async () => {
    const { page, seen } = await failingPage(['down Alt']);
    await expect(withModifiers(page, ['Control', 'Alt'], 'tap', new AbortController().signal, async () => 'tapped')).rejects.toThrow('down Alt failed');
    expect(await seen()).toEqual(['down Control', 'down Alt', 'up Alt', 'up Control']);
    await page.close();
  });

  it('fails an action on a tab that closed before it without running it, as one that sent nothing', async () => {
    const { page } = await failingPage();
    await page.close();
    let ran = false;
    await expect(withModifiers(page, ['Shift'], 'tap', new AbortController().signal, async () => {
      ran = true;
    })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(ran).toBe(false);
  });

  it('reports an action whose tab closed after a modifier went down as one that may have landed, whatever failed next', async () => {
    const { page } = await failingPage();
    await expect(withModifiers(page, ['Shift'], 'tap', new AbortController().signal, async () => {
      await page.close();
      throw new EngineError('NOT_ACTIONABLE', 'tap found its tab closed before the first tap', { retryable: false });
    })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it("reports the input's own failure when a release fails after it", async () => {
    const { page, seen } = await failingPage(['up Shift']);
    const failure = new Error('tap failed');
    await expect(withModifiers(page, ['Shift'], 'tap', new AbortController().signal, async () => { throw failure; })).rejects.toBe(failure);
    expect(await seen()).toEqual(['down Shift', 'up Shift']);
    await page.close();
  });
});
