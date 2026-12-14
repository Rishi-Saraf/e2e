/**
 * `check` and `uncheck` against a real page, through both kinds of target the
 * engine acts on: a deterministic locator and an element handle from an agent
 * observation. A control the app replaces or navigates away from once it is
 * picked took the click, so the action is done; a control the click never
 * reached stays a stale node, one that commits its state after a timer is
 * waited for, and one the click never changes fails at the deadline.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActionTarget } from '../../src/support.ts';
import { clicks, COUNT_CLICKS, KINDS, perform, REFUSAL_TIMEOUT_MS, targetOf } from '../helpers/check-controls.ts';

let browser: Browser;
let page: Page;
let server: Server;
let origin: string;

beforeAll(async () => {
  browser = await chromium.launch();
  server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(
      request.url === '/'
        ? '<label><input type="radio" name="plan" id="pro" onchange="location.href = \'/next\'">Pro</label>'
        : '<p>Next page</p>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  await page?.close();
  page = await browser.newPage();
});

describe.each(KINDS)('through the %s target', (kind) => {
  it('checks a radio the app replaces with its selected view', async () => {
    await page.setContent(`
      <div id="plan"><label><input type="radio" name="plan" id="pro"
        onchange="document.getElementById('plan').innerHTML = '<p>Pro selected</p>'">Pro</label></div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    expect(await page.textContent('#plan')).toBe('Pro selected');
  });

  it('leaves what replaced the control to the next read, even an unchecked copy', async () => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box"
        onchange="document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
  });

  it('checks a radio that navigates on change', async () => {
    await page.goto(`${origin}/`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    await page.waitForURL(`${origin}/next`);
  });

  it('checks and unchecks a checkbox, and clicks nothing already in the wanted state', async () => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="checkbox" id="box">Notify</label>`);
    const target = await targetOf(page, kind, '#box');
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
    expect(await perform(target, { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
    expect(await clicks(page)).toBe(2);
  });

  it('checks an ARIA checkbox', async () => {
    await page.setContent(`
      <div role="checkbox" id="box" aria-checked="false" tabindex="0"
        onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Notify</div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.getAttribute('#box', 'aria-checked')).toBe('true');
  });

  it('waits for a controlled checkbox that commits its state after a timer', async () => {
    await page.setContent(`
      <label><input type="checkbox" id="box"
        onclick="const box = this; const next = box.checked; event.preventDefault();
          setTimeout(() => { box.checked = next; }, 300)">Notify</label>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
  });

  it('waits for a switch whose aria-checked flips after a timer', async () => {
    await page.setContent(`
      <button role="switch" id="toggle" aria-checked="true"
        onclick="setTimeout(() => this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')), 300)">Wi-Fi</button>`);
    expect(await perform(await targetOf(page, kind, '#toggle'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#toggle', 'aria-checked')).toBe('false');
  });

  it('fails a rejected click on a control a later re-render replaces', async () => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box" onclick="event.preventDefault();
        setTimeout(() => { document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'; }, 300)">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change before the control was replaced',
    });
  });

  it('fails a click that left the control as it was', async () => {
    await page.setContent('<label><input type="checkbox" id="box" onclick="event.preventDefault()">Locked</label>');
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change',
    });
  });

  it('refuses to uncheck a radio without clicking it', async () => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="radio" name="plan" id="pro" checked>Pro</label>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await clicks(page)).toBe(0);
  });

  it('unchecks an ARIA radio by clicking it, leaving the radio behavior to its script', async () => {
    await page.setContent(`
      <div role="radio" id="pro" aria-checked="true" tabindex="0"
        onclick="this.setAttribute('aria-checked', 'false')">Pro</div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#pro', 'aria-checked')).toBe('false');
  });

  it('fails an ARIA radio whose click keeps it checked, naming the radio group', async () => {
    await page.setContent('<div role="radio" id="pro" aria-checked="true" tabindex="0">Pro</div>');
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('another radio in its group'),
    });
  });

  it('refuses a control that cannot be checked', async () => {
    await page.setContent('<button id="go">Go</button>');
    expect(await perform(await targetOf(page, kind, '#go'), { kind: 'check' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});

describe('a control gone before the click', () => {
  it('stays a retryable stale node: nothing was dispatched', async () => {
    await page.setContent('<label><input type="checkbox" id="box">Notify</label>');
    const target = await targetOf(page, 'element', '#box');
    await page.evaluate(() => document.getElementById('box')!.remove());
    expect(await perform(target, { kind: 'check' })).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

describe('a locator that matches another control after the state read', () => {
  it('clicks the control it read, not the one the locator matches now', async () => {
    await page.setContent(`
      <label><input type="checkbox" id="first" data-pick>First</label>
      <label><input type="checkbox" id="second">Second</label>`);
    const locator = page.locator('[data-pick]');
    const moved = new Proxy(locator, {
      get(real, property) {
        if (property === 'elementHandle') {
          return async (options?: { timeout?: number }) => {
            const element = await real.elementHandle(options);
            await page.evaluate(() => {
              document.getElementById('first')!.removeAttribute('data-pick');
              document.getElementById('second')!.setAttribute('data-pick', '');
            });
            return element;
          };
        }
        const value: unknown = Reflect.get(real, property);
        return typeof value === 'function' ? value.bind(real) : value;
      },
    });
    expect(await perform({ kind: 'locator', locator: moved }, { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#first')).toBe(true);
    expect(await page.isChecked('#second')).toBe(false);
  });
});

describe('a scroll into view of a locator that never stops moving', () => {
  it('names its timeout in whole milliseconds', async () => {
    await page.setContent(
      '<style>@keyframes s{from{margin-left:0}to{margin-left:200px}}</style>'
        + '<div style="height:3000px"></div><button style="animation: s 0.1s infinite alternate">Move</button>',
    );
    const error = await perform({ kind: 'locator', locator: page.locator('button') }, { kind: 'scrollIntoView' }, 1500);
    expect(error?.message).toMatch(
      /^scrollIntoView did not become actionable in time: locator\.scrollIntoViewIfNeeded: Timeout \d+ms exceeded\. element is not stable/,
    );
  });
});

describe('a tap on a locator that never appears', () => {
  it('fails NOT_ACTIONABLE within one deadline, as a plain click does', async () => {
    await page.setContent('<p>Nothing to tap</p>');
    const started = Date.now();
    const error = await perform({ kind: 'locator', locator: page.locator('#missing') }, { kind: 'tap' });
    expect(Date.now() - started).toBeLessThan(3500);
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
    expect(error?.message).toMatch(/^tap did not become actionable in time: .*Timeout \d+ms exceeded/);
    const remainingMs = Number(error?.message.match(/Timeout (\d+)ms exceeded/)?.[1]);
    expect(remainingMs).toBeGreaterThan(1500);
    expect(remainingMs).toBeLessThanOrEqual(2000);
    expect(error?.message).toContain("waiting for locator('#missing')");
  });
});

describe('a selectOption for an option the select does not have', () => {
  it('names the missing option and keeps the call log, in real Chromium', async () => {
    await page.setContent('<select id="country"><option>Germany</option><option>France</option></select>');
    const target: ActionTarget = { kind: 'locator', locator: page.locator('#country') };
    const missing = await perform(target, { kind: 'selectOption', value: 'Poland' }, REFUSAL_TIMEOUT_MS);
    expect(missing).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
    expect(missing?.message).toMatch(/^selectOption found no option labeled "Poland": .*Timeout \d+ms exceeded/s);
    // Playwright's own words for the cause: the headline above is chosen from this line.
    expect(missing?.message).toContain('did not find some options');
    // A select that was disabled while its options loaded still lacks the option once it is enabled.
    await page.setContent('<select id="late" disabled><option>Germany</option></select>');
    void page.evaluate(() => setTimeout(() => ((document.getElementById('late') as HTMLSelectElement).disabled = false), 150));
    const late = await perform({ kind: 'locator', locator: page.locator('#late') }, { kind: 'selectOption', value: 'Poland' }, 1000);
    expect(late?.message).toMatch(/^selectOption found no option labeled "Poland": /);
    await page.setContent('<select id="country"><option>Germany</option><option>France</option></select>');
    // An option the select has is still selected.
    expect(await perform(target, { kind: 'selectOption', value: 'France' }, REFUSAL_TIMEOUT_MS)).toBeUndefined();
  });
});
