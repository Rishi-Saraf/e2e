/** Held keyboard input through the actual browser fixture and native DOM events. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser } from '../../src/browser.ts';
import { browserOf, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';
describe('held keyboard input', () => {
  let worker: WebWorker;
  let opened: OpenedHandle;
  let browser: Browser;
  beforeAll(async () => {
    ({ worker } = await startWorker());
  });
  beforeEach(async () => {
    opened = await openHandle(worker);
    const page = await opened.handle.ensurePage();
    await page.setContent('<h1 id="events"></h1>');
    browser = browserOf(opened.handle);
    await browser.evaluate(() => {
      for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => {
        if (!(event instanceof KeyboardEvent)) return;
        const output = document.querySelector('#events');
        if (output !== null) output.textContent += `${event.type}|${event.key}|${event.shiftKey}|${event.repeat};`;
      });
      return null;
    });
  });
  afterEach(async () => { await opened.close(); });
  afterAll(async () => {
    await worker.dispose({ signal: AbortSignal.timeout(5000) });
  });
  it('keeps a modifier held across another key and releases it for later input', async () => {
    await browser.keyboard.down('Shift');
    await browser.keyboard.press('KeyB');
    await browser.keyboard.up('Shift');
    await browser.keyboard.press('KeyB');
    const events = await browser.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toContain('keydown|B|true|false;');
    expect(events).toContain('keyup|Shift|false|false;');
    expect(events).toContain('keydown|b|false|false;');
  });
  it('marks a second down as repeat and a later release ends the held sequence', async () => {
    await browser.keyboard.down('a');
    await browser.keyboard.down('a');
    await browser.keyboard.up('a');
    await browser.keyboard.down('a');
    await browser.keyboard.up('a');
    const events = await browser.evaluate(() => document.querySelector('#events')?.textContent ?? '');
    expect(events).toBe('keydown|a|false|false;keydown|a|false|true;keyup|a|false|false;keydown|a|false|false;keyup|a|false|false;');
  });
});
