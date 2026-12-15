/** Focused typing validates the actual control inside open and recorded closed shadow roots. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import type { PlaywrightSurface } from '../../src/surface.ts';
import { call, openHandle, startWorker, type OpenedHandle } from '../helpers/harness.ts';
import type { WebWorker } from '../../src/worker.ts';

const operation = () => call({ timeoutMs: 5_000 });
let worker: WebWorker;
let opened: OpenedHandle;
let surface: PlaywrightSurface;
let page: Page;

beforeAll(async () => {
  ({ worker } = await startWorker());
  opened = await openHandle(worker);
  surface = opened.handle;
  await surface.navigate({ url: 'about:blank' }, operation());
  page = surface.requirePage();
});

beforeEach(async () => { await page.goto('about:blank'); });

afterAll(async () => {
  await opened.close();
  await worker.dispose({ signal: AbortSignal.timeout(30_000) });
});

async function focusShadow(shadowMode: ShadowRootMode, markup: string): Promise<void> {
  await page.evaluate(({ mode, html }) => {
    document.body.innerHTML = '<div id="outer"></div>';
    const outer = document.getElementById('outer')!.attachShadow({ mode });
    outer.innerHTML = '<div id="inner"></div>';
    const inner = outer.getElementById('inner')!.attachShadow({ mode });
    inner.innerHTML = html;
    const field = inner.querySelector<HTMLElement>('input,button,[tabindex]')!;
    field.focus();
    field.addEventListener('keydown', () => { document.body.dataset.keys = String(Number(document.body.dataset.keys ?? 0) + 1); });
    field.addEventListener('input', () => { document.body.dataset.value = (field as HTMLInputElement).value; });
  }, { mode: shadowMode, html: markup });
}

describe.each(['open', 'closed'] as const)('%s shadow focus', (mode) => {
  it.each(['<button>Stop</button>', '<input readonly value="kept">'])('refuses a noneditable focused leaf: %s', async (html) => {
    await focusShadow(mode, html);
    await expect(surface.keyboard.type({ text: 'lost', replace: true }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(await page.getAttribute('body', 'data-keys')).toBeNull();
    expect(await page.getAttribute('body', 'data-value')).toBeNull();
  });

  it('types into a nested editable leaf', async () => {
    await focusShadow(mode, '<input value="before">');
    await surface.keyboard.type({ text: 'after', replace: true }, operation());
    expect(await page.getAttribute('body', 'data-value')).toBe('after');
  });

  it('retains focused custom widgets that opt into keystrokes', async () => {
    await focusShadow(mode, '<div tabindex="0">Custom widget</div>');
    await surface.keyboard.type({ text: 'a', replace: false }, operation());
    expect(await page.getAttribute('body', 'data-keys')).toBe('1');
  });
});

it('does not mistake the iframe host for an editable control when its button has focus', async () => {
  await page.evaluate(async () => {
    const frame = document.createElement('iframe');
    const loaded = new Promise<void>((resolve) => { frame.addEventListener('load', () => resolve(), { once: true }); });
    frame.srcdoc = '<button id="stop">Stop</button>';
    document.body.append(frame);
    await loaded;
    frame.contentDocument!.getElementById('stop')!.focus();
  });
  await expect(surface.keyboard.type({ text: 'lost', replace: false }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
});
