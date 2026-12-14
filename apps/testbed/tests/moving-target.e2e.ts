import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content, failure } from './helpers.ts';

/** Records, in `window.when`, whether `event` reached `#target` while it was moving or once it was still. */
const recordsWhen = (event: string) => `on${event}="window.when = document.querySelector('#target').getAnimations().length === 0 ? 'still' : 'moving'"`;

test.describe('actions on moving elements', { platforms: ['web'] }, () => {
  test('hover reaches a sliding element once it stops', async ({ screen, context }) => {
    await context.goto(content(`
      <style>#target { position: absolute; left: 100px; top: 100px; width: 100px; height: 40px; transition: left 800ms linear; }</style>
      <div id=target ${recordsWhen('mouseenter')}>Slide</div>
    `));
    await context.evaluate(`() => {
      const target = document.querySelector('#target');
      target.getBoundingClientRect();
      target.style.left = '300px';
    }`);
    await screen.locator('#target').hover();
    expect(await context.evaluate('window.when')).toBe('still');
  });

  test('check reaches a visually hidden checkbox once its sliding label stops', async ({ screen, context }) => {
    await context.goto(content(`
      <style>
        #target { position: absolute; left: 0; top: 0; width: 100px; height: 40px; transition: left 800ms linear; }
        input { position: absolute; width: 0; height: 0; margin: 0; opacity: 0; }
      </style>
      <input id=box type=checkbox ${recordsWhen('change')}>
      <label id=target for=box>Agree</label>
    `));
    await context.evaluate(`() => {
      const target = document.querySelector('#target');
      target.getBoundingClientRect();
      target.style.left = '200px';
    }`);
    await screen.locator('#box').check();
    expect(await context.evaluate('document.querySelector("#box").checked')).toBe(true);
    expect(await context.evaluate('window.when')).toBe('still');
  });

  test('tap fails saying the element is still moving when it never stops', async ({ screen, context }) => {
    await context.goto(content(`
      <style>
        @keyframes sway { from { left: 0; } to { left: 200px; } }
        button { position: absolute; top: 0; width: 100px; height: 40px; animation: sway 500ms linear infinite; }
      </style>
      <button onclick="window.clicks = (window.clicks ?? 0) + 1">Sway</button>
    `));
    const error = await failure(() => screen.locator('button').tap({ timeout: 1000 }));
    // The web engine words it as Playwright does: "element is not stable".
    expect(error).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/still moving|not stable/) });
    expect(await context.evaluate('window.clicks')).toBeUndefined();
  });
});
