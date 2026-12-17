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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorAction, SemanticNode } from '@e2e-dev/core/engine';
import { classifyActionError, dispatchLocatorAction } from '../../src/actions.ts';
import { ElementList } from '../../src/element-list.ts';
import { captureDocument } from '../../src/observation.ts';
import type { ActionTarget } from '../../src/support.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;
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

const test = it.extend<{ page: Page }>({
  page: async ({}, use) => {
    const page = await browser.newPage();
    try {
      await use(page);
    } finally {
      await page.close();
    }
  },
});

const KINDS = ['locator', 'element'] as const;

/**
 * The control as the engine would hold it: a locator, or the element handle
 * an observed ref resolves to, made on first use from the walk's in-page array.
 */
async function targetOf(page: Page, kind: (typeof KINDS)[number], selector: string): Promise<ActionTarget> {
  const locator = page.locator(selector);
  if (kind === 'locator') return { kind, locator };
  const walk = new ElementList(await locator.evaluateHandle((node) => [node]));
  return { kind, element: await walk.at(0) };
}

/** A refusal waits out the whole deadline, so the cases that expect one take a short one. */
const REFUSAL_TIMEOUT_MS = 500;

/** Performs one action and returns the contract error it failed with, classified as the engine reports it. */
async function perform(target: ActionTarget, action: LocatorAction, timeoutMs = 2000): Promise<Error | undefined> {
  try {
    await dispatchLocatorAction(target, action, { timeoutMs, signal: new AbortController().signal }, () => {
      throw new Error('no second target');
    });
    return undefined;
  } catch (cause) {
    return classifyActionError(cause, action);
  }
}

/** Clicks the page saw, counted in the page. */
function clicks(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { clicks: number }).clicks);
}

const COUNT_CLICKS = '<script>window.clicks = 0; document.addEventListener("click", () => window.clicks++, true)</script>';

describe.each(KINDS)('through the %s target', (kind) => {
  test('checks a radio the app replaces with its selected view', async ({ page }) => {
    await page.setContent(`
      <div id="plan"><label><input type="radio" name="plan" id="pro"
        onchange="document.getElementById('plan').innerHTML = '<p>Pro selected</p>'">Pro</label></div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    expect(await page.textContent('#plan')).toBe('Pro selected');
  });

  test('leaves what replaced the control to the next read, even an unchecked copy', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box"
        onchange="document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
  });

  test('checks a radio that navigates on change', async ({ page }) => {
    await page.goto(`${origin}/`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'check' })).toBeUndefined();
    await page.waitForURL(`${origin}/next`);
  });

  test('checks and unchecks a checkbox, and clicks nothing already in the wanted state', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="checkbox" id="box">Notify</label>`);
    const target = await targetOf(page, kind, '#box');
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await perform(target, { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
    expect(await perform(target, { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(false);
    expect(await clicks(page)).toBe(2);
  });

  test('checks an ARIA checkbox', async ({ page }) => {
    await page.setContent(`
      <div role="checkbox" id="box" aria-checked="false" tabindex="0"
        onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Notify</div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.getAttribute('#box', 'aria-checked')).toBe('true');
  });

  test('waits for a controlled checkbox that commits its state after a timer', async ({ page }) => {
    await page.setContent(`
      <label><input type="checkbox" id="box"
        onclick="const box = this; const next = box.checked; event.preventDefault();
          setTimeout(() => { box.checked = next; }, 300)">Notify</label>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#box')).toBe(true);
  });

  test('waits for a switch whose aria-checked flips after a timer', async ({ page }) => {
    await page.setContent(`
      <button role="switch" id="toggle" aria-checked="true"
        onclick="setTimeout(() => this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')), 300)">Wi-Fi</button>`);
    expect(await perform(await targetOf(page, kind, '#toggle'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#toggle', 'aria-checked')).toBe('false');
  });

  test('fails a rejected click on a control a later re-render replaces', async ({ page }) => {
    await page.setContent(`
      <div id="terms"><label><input type="checkbox" id="box" onclick="event.preventDefault();
        setTimeout(() => { document.getElementById('terms').innerHTML = '<label><input type=checkbox id=box>Agree</label>'; }, 300)">Agree</label></div>`);
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' })).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change before the control was replaced',
    });
  });

  test('fails a click that left the control as it was', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box" onclick="event.preventDefault()">Locked</label>');
    expect(await perform(await targetOf(page, kind, '#box'), { kind: 'check' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: 'check clicked the control but its checked state did not change',
    });
  });

  test('refuses to uncheck a radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}<label><input type="radio" name="plan" id="pro" checked>Pro</label>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await clicks(page)).toBe(0);
  });

  test('unchecks an ARIA radio by clicking it, leaving the radio behavior to its script', async ({ page }) => {
    await page.setContent(`
      <div role="radio" id="pro" aria-checked="true" tabindex="0"
        onclick="this.setAttribute('aria-checked', 'false')">Pro</div>`);
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.getAttribute('#pro', 'aria-checked')).toBe('false');
  });

  test('fails an ARIA radio whose click keeps it checked, naming the radio group', async ({ page }) => {
    await page.setContent('<div role="radio" id="pro" aria-checked="true" tabindex="0">Pro</div>');
    expect(await perform(await targetOf(page, kind, '#pro'), { kind: 'uncheck' }, 500)).toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('another radio in its group'),
    });
  });

  test('refuses a control that cannot be checked', async ({ page }) => {
    await page.setContent('<button id="go">Go</button>');
    expect(await perform(await targetOf(page, kind, '#go'), { kind: 'check' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
  });
});

describe('a control gone before the click', () => {
  test('stays a retryable stale node: nothing was dispatched', async ({ page }) => {
    await page.setContent('<label><input type="checkbox" id="box">Notify</label>');
    const target = await targetOf(page, 'element', '#box');
    await page.evaluate(() => document.getElementById('box')!.remove());
    expect(await perform(target, { kind: 'check' })).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

describe('a locator that matches another control after the state read', () => {
  test('clicks the control it read, not the one the locator matches now', async ({ page }) => {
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

const ELEMENT_PLUS_CSS = `
.el-radio-button{outline:none;display:inline-block;position:relative}
.el-radio-button__original-radio{opacity:0;z-index:-1;outline:none;position:absolute}
.el-radio-button__inner{white-space:nowrap;vertical-align:middle;background:#fff;border:1px solid #dcdfe6;line-height:1;cursor:pointer;display:inline-block;position:relative;padding:8px 15px}
.el-checkbox{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-checkbox__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-checkbox__original{opacity:0;z-index:-1;outline:none;width:0;height:0;margin:0;position:absolute}
.el-checkbox__inner{display:inline-block;position:relative;border:1px solid #dcdfe6;width:14px;height:14px;background:#fff;z-index:1}
.el-radio{cursor:pointer;display:inline-flex;align-items:center;position:relative}
.el-radio__input{white-space:nowrap;cursor:pointer;outline:none;display:inline-flex;position:relative}
.el-radio__original{opacity:0;z-index:-1;outline:none;margin:0;position:absolute;top:0;bottom:0;left:0;right:0}
.el-radio__inner{border:1px solid #dcdfe6;border-radius:100%;width:14px;height:14px;background:#fff;position:relative;display:inline-block}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10}
`;

const ELEMENT_PLUS_CONTROLS = `
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install"><span class="el-radio-button__inner">安装</span></label>
<label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="remove"><span class="el-radio-button__inner">卸载</span></label>
<label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
<label class="el-radio"><span class="el-radio__input"><input class="el-radio__original" type="radio" name="size" id="large"><span class="el-radio__inner"></span></span><span class="el-radio__label">Large</span></label>
`;

const ELEMENT_PLUS_PAGE = `<style>${ELEMENT_PLUS_CSS}</style>${ELEMENT_PLUS_CONTROLS}`;

const ELEMENT_PLUS_CASES = [
  ['radio-button', '#install'],
  ['checkbox', '#agree'],
  ['radio', '#large'],
] as const;

describe.each(KINDS)('a control its own label covers, through the %s target', (kind) => {
  test.concurrent.for(ELEMENT_PLUS_CASES)('checks an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('taps an Element Plus %s', async ([, selector], { page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'tap' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent('unchecks an Element Plus checkbox, and refuses an Element Plus radio without clicking it', async ({ page }) => {
    await page.setContent(`${COUNT_CLICKS}${ELEMENT_PLUS_PAGE}`);
    await page.evaluate(() => {
      for (const id of ['agree', 'large']) (document.getElementById(id) as HTMLInputElement).checked = true;
    });
    expect(await perform(await targetOf(page, kind, '#agree'), { kind: 'uncheck' })).toBeUndefined();
    expect(await page.isChecked('#agree')).toBe(false);
    const before = await clicks(page);
    expect(await perform(await targetOf(page, kind, '#large'), { kind: 'uncheck' })).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.isChecked('#large')).toBe(true);
    expect(await clicks(page)).toBe(before);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('still refuses an Element Plus %s under a modal', async ([, selector], { page }) => {
    await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, selector), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked(selector)).toBe(false);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits out a loading mask over an Element Plus %s', async ([, selector], { page }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>
        <script>setTimeout(() => document.querySelector('.modal').remove(), 300)</script>`);
      expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
      expect(await page.isChecked(selector)).toBe(true);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits for an Element Plus %s in a dialog that opens later', async ([, selector], { page }) => {
    for (const display of ['display:none', 'visibility:hidden']) {
      for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
        await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><div id="dialog" style="${display}">${ELEMENT_PLUS_CONTROLS}</div>
          <script>setTimeout(() => document.getElementById('dialog').removeAttribute('style'), 300)</script>`);
        expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
        expect(await page.isChecked(selector)).toBe(true);
      }
    }
  });

  test.concurrent('still refuses a radio whose label covers it from outside the label box', async ({ page }) => {
    await page.setContent(`
      <label style="display:inline-block;width:60px;height:20px">Pick<input type="radio" id="r"
        style="position:absolute;left:200px;top:100px;opacity:0;z-index:-1"><span
        style="position:absolute;left:190px;top:90px;width:40px;height:40px;background:#fff"></span></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#r'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('intercepts pointer events'),
      });
      expect(await page.isChecked('#r')).toBe(false);
    }
  });

  test.concurrent('checks a boxless checkbox through its first visible label, past a hidden one', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('checks a boxless checkbox past a label hidden by visibility, which keeps its box', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="visibility:hidden">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('still refuses a radio under a link in its own label, and follows no link', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-radio-button"><input class="el-radio-button__original-radio" type="radio" name="mode" id="install">
        <a href="#went" class="el-radio-button__inner">安装</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('intercepts pointer events'),
      });
      expect(await page.isChecked('#install')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses a boxless checkbox whose visible label has a link at its centre', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:inline-block"><a href="#went">Terms</a></label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not visible'),
      });
      expect(await page.isChecked('#c')).toBe(false);
      expect(page.url()).not.toContain('#went');
    }
  });

  test.concurrent('still refuses an Element Plus radio-button a disabled fieldset holds', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><fieldset disabled>${ELEMENT_PLUS_CONTROLS}</fieldset>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not enabled'),
      });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('still refuses a boxless checkbox whose every label is hidden', async ({ page }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#c'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: `${action.kind} did not become actionable in time: the control and its labels are not visible`,
      });
      expect(await page.isChecked('#c')).toBe(false);
    }
  });

  test.concurrent('still refuses a disabled Element Plus radio-button', async ({ page }) => {
    await page.setContent(ELEMENT_PLUS_PAGE.replace('id="install"', 'id="install" disabled'));
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('checks an Element Plus radio-button inside a shadow root', async ({ page }) => {
    await page.setContent(`<div id="host"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(ELEMENT_PLUS_PAGE)};
    </script>`);
    expect(await perform(await targetOf(page, kind, '#install'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#install')).toBe(true);
  });
});

describe('a checkbox or radio an observation lists over no box', () => {
  test.concurrent('takes a tap on its listed node, so the walk lists none a tap cannot reach', async ({ page }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="agree"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Agree</span></label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="radio" id="small"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Small</span></label>
      <label style="display:contents"><input class="el-checkbox__original" type="checkbox" id="contents"><span class="el-checkbox__inner"></span>Contents</label>
      <label class="el-checkbox"><span class="el-checkbox__input"><input class="el-checkbox__original" type="checkbox" id="terms"><span class="el-checkbox__inner"></span></span><span class="el-checkbox__label">Accept <a href="#went">the Terms and Conditions</a></span></label>`);
    let nextId = 1;
    const published = new Published();
    try {
      const { tree } = await captureDocument(
        {
          testIdAttribute: 'data-testid', base64Transfer: true,
          site: undefined,
          reserveIds: (count) => { const first = nextId; nextId += count; return first; },
          commit: published.commit,
        },
        page,
        { framePath: [], budget: 100, deadline: Date.now() + 10_000, signal: new AbortController().signal },
      );
      const nodes: SemanticNode[] = [];
      const walk = (node: SemanticNode): void => {
        nodes.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      walk(tree);
      const listed = nodes.filter((node) => node.role === 'checkbox' || node.role === 'radio');
      expect(listed.map((node) => node.name)).toEqual(['Agree', 'Small']);
      for (const node of listed) {
        const element = await published.element(node.ref.id);
        expect(await element.evaluate((input) => input.getBoundingClientRect().width), node.name ?? '').toBe(0);
        expect(await perform({ kind: 'element', element }, { kind: 'tap' }), node.name ?? '').toBeUndefined();
        expect(await element.evaluate((input) => (input as HTMLInputElement).checked), node.name ?? '').toBe(true);
      }
      // The one a `display: contents` label holds is left out; a tap on the label text sets it.
      const text = nodes.find((node) => node.text === 'Contents');
      expect(text).toBeDefined();
      expect(await perform({ kind: 'element', element: await published.element(text!.ref.id) }, { kind: 'tap' })).toBeUndefined();
      expect(await page.isChecked('#contents')).toBe(true);
    } finally {
      published.dispose();
    }
  });
});

/** Whether the middle of the element `selector` matches, or of its content for one with `display: contents`, sits within a pixel of the viewport's middle. */
function centred(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((query) => {
    const element = document.querySelector(query);
    if (element === null) return false;
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = element.getClientRects().length > 0 ? element.getBoundingClientRect() : range.getBoundingClientRect();
    return Math.abs(box.top + box.height / 2 - window.innerHeight / 2) < 1;
  }, selector);
}

describe('a scroll into view', () => {
  test('centres a locator that never stops moving instead of failing', async ({ page }) => {
    await page.setContent(
      '<style>@keyframes s{from{margin-left:0}to{margin-left:200px}}</style>'
        + '<div style="height:3000px"></div><button style="animation: s 0.1s infinite alternate">Move</button><div style="height:3000px"></div>',
    );
    expect(await perform({ kind: 'locator', locator: page.locator('button') }, { kind: 'scrollIntoView' })).toBeUndefined();
    expect(await centred(page, 'button')).toBe(true);
  });

  test('centres the node at once on a page that scrolls smoothly', async ({ page }) => {
    await page.setContent('<html style="scroll-behavior: smooth"><body><div style="height: 3000px"></div><button>Far</button><div style="height: 3000px"></div></body></html>');
    const element = await targetOf(page, 'element', 'button');
    expect(await perform(element, { kind: 'scrollIntoView' })).toBeUndefined();
    expect(await centred(page, 'button')).toBe(true);
  });

  test('leaves a node already in view where it is', async ({ page }) => {
    await page.setContent('<button>Near</button><div style="height: 3000px"></div>');
    expect(await perform({ kind: 'locator', locator: page.locator('button') }, { kind: 'scrollIntoView' })).toBeUndefined();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test('centres the content of a display: contents element whose boxed ancestor is taller than the viewport', async ({ page }) => {
    await page.setContent('<div style="height: 3000px"><div style="height: 1500px"></div><span id="target" style="display: contents">Deep text</span></div>');
    expect(await perform({ kind: 'locator', locator: page.locator('#target') }, { kind: 'scrollIntoView' })).toBeUndefined();
    expect(await centred(page, '#target')).toBe(true);
  });

  test('fails NOT_ACTIONABLE at its deadline for a display: contents element inside a display: none ancestor', async ({ page }) => {
    await page.setContent('<div style="display: none"><span id="target" style="display: contents">Hidden text</span></div>');
    const error = await perform({ kind: 'locator', locator: page.locator('#target') }, { kind: 'scrollIntoView' }, REFUSAL_TIMEOUT_MS);
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('it lays out no box') });
  });

  test('fails NOT_ACTIONABLE at its deadline for a node that lays out no box', async ({ page }) => {
    await page.setContent('<button style="display: none">Hidden</button>');
    const error = await perform({ kind: 'locator', locator: page.locator('button') }, { kind: 'scrollIntoView' }, REFUSAL_TIMEOUT_MS);
    expect(error).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('it lays out no box') });
  });

  test('is a retryable NODE_STALE for a node that left the document', async ({ page }) => {
    await page.setContent('<div style="height: 3000px"></div><button>Far</button>');
    const element = await targetOf(page, 'element', 'button');
    await page.evaluate(() => document.querySelector('button')?.remove());
    expect(await perform(element, { kind: 'scrollIntoView' })).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  test('is a retryable NODE_STALE for a locator whose node left the document', async ({ page }) => {
    await page.setContent('<div style="height: 3000px"></div><button>Far</button>');
    const locator = await targetOf(page, 'locator', 'button');
    await page.evaluate(() => document.querySelector('button')?.remove());
    expect(await perform(locator, { kind: 'scrollIntoView' }, 5000)).toMatchObject({ code: 'NODE_STALE', retryable: true });
  });
});

describe('a tap on a locator that never appears', () => {
  test('fails NOT_ACTIONABLE within one deadline, as a plain click does', async ({ page }) => {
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
  test('names the missing option and keeps the call log, in real Chromium', async ({ page }) => {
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

describe('a control its own label covers, inside a frame', () => {
  test.concurrent('checks an Element Plus radio-button', async ({ page }) => {
    await page.setContent(`<p>Outer</p><iframe srcdoc="${ELEMENT_PLUS_PAGE.replaceAll('"', '&quot;')}"></iframe>`);
    const locator = page.frameLocator('iframe').locator('#install');
    expect(await perform({ kind: 'locator', locator }, { kind: 'check' })).toBeUndefined();
    expect(await locator.isChecked()).toBe(true);
  });
});

describe('an action cancelled while its stand-in read is in flight', () => {
  test.concurrent.for(KINDS)('clicks nothing through the %s target', async (kind, { page }) => {
    for (const [selector, action] of [['#install', { kind: 'tap' }], ['#install', { kind: 'check' }], ['#plain', { kind: 'tap' }]] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<input type="checkbox" id="plain">`);
      const target = await targetOf(page, kind, selector);
      // Holds the page's main thread, so the read waits behind it until after the abort.
      await page.evaluate(() => setTimeout(() => { const until = Date.now() + 400; while (Date.now() < until); }, 0));
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('cancelled')), 100);
      await expect(
        dispatchLocatorAction(target, action, { timeoutMs: 2000, signal: controller.signal }, () => {
          throw new Error('no second target');
        }),
      ).rejects.toThrow('cancelled');
      expect(await page.isChecked(selector)).toBe(false);
    }
  });
});
