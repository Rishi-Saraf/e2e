import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { dispatchLocatorAction } from '../../src/actions.ts';
import { captureDocument } from '../../src/observation.ts';
import { clicks, COUNT_CLICKS, KINDS, perform, REFUSAL_TIMEOUT_MS, targetOf } from '../helpers/check-controls.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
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
  test.concurrent.for(ELEMENT_PLUS_CASES)('checks an Element Plus %s', async ([, selector], { page, expect }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('taps an Element Plus %s', async ([, selector], { page, expect }) => {
    await page.setContent(ELEMENT_PLUS_PAGE);
    expect(await perform(await targetOf(page, kind, selector), { kind: 'tap' })).toBeUndefined();
    expect(await page.isChecked(selector)).toBe(true);
  });

  test.concurrent('unchecks an Element Plus checkbox, and refuses an Element Plus radio without clicking it', async ({ page, expect }) => {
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

  test.concurrent.for(ELEMENT_PLUS_CASES)('still refuses an Element Plus %s under a modal', async ([, selector], { page, expect }) => {
    await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, selector), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked(selector)).toBe(false);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits out a loading mask over an Element Plus %s', async ([, selector], { page, expect }) => {
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      await page.setContent(`${ELEMENT_PLUS_PAGE}<div class="modal"></div>
        <script>setTimeout(() => document.querySelector('.modal').remove(), 300)</script>`);
      expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
      expect(await page.isChecked(selector)).toBe(true);
    }
  });

  test.concurrent.for(ELEMENT_PLUS_CASES)('waits for an Element Plus %s in a dialog that opens later', async ([, selector], { page, expect }) => {
    for (const display of ['display:none', 'visibility:hidden']) {
      for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
        await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><div id="dialog" style="${display}">${ELEMENT_PLUS_CONTROLS}</div>
          <script>setTimeout(() => document.getElementById('dialog').removeAttribute('style'), 300)</script>`);
        expect(await perform(await targetOf(page, kind, selector), action)).toBeUndefined();
        expect(await page.isChecked(selector)).toBe(true);
      }
    }
  });

  test.concurrent('still refuses a radio whose label covers it from outside the label box', async ({ page, expect }) => {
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

  test.concurrent('checks a boxless checkbox through its first visible label, past a hidden one', async ({ page, expect }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="display:none">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('checks a boxless checkbox past a label hidden by visibility, which keeps its box', async ({ page, expect }) => {
    await page.setContent(`
      <input type="checkbox" id="c" style="display:none">
      <label for="c" style="visibility:hidden">A</label>
      <label for="c">B</label>`);
    expect(await perform(await targetOf(page, kind, '#c'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#c')).toBe(true);
  });

  test.concurrent('still refuses a radio under a link in its own label, and follows no link', async ({ page, expect }) => {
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

  test.concurrent('still refuses a boxless checkbox whose visible label has a link at its centre', async ({ page, expect }) => {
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

  test.concurrent('still refuses an Element Plus radio-button a disabled fieldset holds', async ({ page, expect }) => {
    await page.setContent(`<style>${ELEMENT_PLUS_CSS}</style><fieldset disabled>${ELEMENT_PLUS_CONTROLS}</fieldset>`);
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('not enabled'),
      });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('still refuses a boxless checkbox whose every label is hidden', async ({ page, expect }) => {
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

  test.concurrent('still refuses a disabled Element Plus radio-button', async ({ page, expect }) => {
    await page.setContent(ELEMENT_PLUS_PAGE.replace('id="install"', 'id="install" disabled'));
    for (const action of [{ kind: 'check' }, { kind: 'tap' }] as const) {
      expect(await perform(await targetOf(page, kind, '#install'), action, REFUSAL_TIMEOUT_MS)).toMatchObject({ code: 'NOT_ACTIONABLE' });
      expect(await page.isChecked('#install')).toBe(false);
    }
  });

  test.concurrent('checks an Element Plus radio-button inside a shadow root', async ({ page, expect }) => {
    await page.setContent(`<div id="host"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(ELEMENT_PLUS_PAGE)};
    </script>`);
    expect(await perform(await targetOf(page, kind, '#install'), { kind: 'check' })).toBeUndefined();
    expect(await page.isChecked('#install')).toBe(true);
  });
});

describe('a checkbox or radio an observation lists over no box', () => {
  test.concurrent('takes a tap on its listed node, so the walk lists none a tap cannot reach', async ({ page, expect }) => {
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

describe('a control its own label covers, inside a frame', () => {
  test.concurrent('checks an Element Plus radio-button', async ({ page, expect }) => {
    await page.setContent(`<p>Outer</p><iframe srcdoc="${ELEMENT_PLUS_PAGE.replaceAll('"', '&quot;')}"></iframe>`);
    const locator = page.frameLocator('iframe').locator('#install');
    expect(await perform({ kind: 'locator', locator }, { kind: 'check' })).toBeUndefined();
    expect(await locator.isChecked()).toBe(true);
  });
});

describe('an action cancelled while its stand-in read is in flight', () => {
  test.concurrent.for(KINDS)('clicks nothing through the %s target', async (kind, { page, expect }) => {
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
