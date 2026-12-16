/**
 * Adapted from microsoft/playwright tests/page/page-click.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.click(selector)` is a locator tap.
 *
 * Not ported:
 * - should click button inside frameset: needs element handles and Frame objects.
 * - should issue clicks in parallel in page and popup: needs `waitForEvent('popup')`.
 * - should not wait with force: e2e tap has no force option.
 * - should click the button with fixed position inside an iframe: Playwright skips it on Chromium (`it.fixme(browserName === 'chromium')`).
 * - should click a very large button with offset: a `position` tap scrolls the node into view, not the offset point.
 * - should click a button in scrolling container with offset: same.
 * - should wait for becoming hit target with trial run: no `trial` option.
 * - trial run should work with short timeout: same.
 * - trial run should not click: same.
 * - trial run should not double click: same.
 * - should fail when obscured and not waiting for hit target: e2e tap has no force option.
 * - should report nice error when element is detached and force-clicked: needs element handles, and e2e tap has no force option.
 * - should fail when element detaches after animation: needs element handles.
 * - should fail when element is animating from outside the viewport with force: e2e tap has no force option.
 * - should not throw protocol error when navigating during the click: needs Playwright's `__testHookBeforeStable`.
 * - should retry when navigating during the click: same.
 * - should not hang when frame is detached: same, and needs Frame objects.
 * - should not retain removed iframe after clicking inside it: needs `page.requestGC`.
 * - should click in a transformed iframe with force: e2e tap has no force option.
 * - ensure events are dispatched in the individual tasks: needs `page.on('console')`.
 * - should click with tweened mouse movement: needs click `steps`.
 * - should abort via signal: needs `AbortSignal`.
 * - should throw an Error when aborted in-flight with a string reason: same.
 * - should abort via already-aborted signal: same.
 * - should throw an Error when aborted via an already-aborted signal with a string reason: same.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { content, CROSS } from './helpers.ts';

/** Two animation frames and a task, Playwright's `rafraf`, so a pending tap has had its chance. */
const giveItAChanceToClick = '() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))))';

test.describe('page click', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should click the button', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click svg', async ({ screen }) => {
    await screen.navigate(content(`
      <svg height="100" width="100">
        <circle onclick="window.__CLICKED=42" cx="50" cy="50" r="40" stroke="black" stroke-width="3" fill="red" />
      </svg>
    `));
    await screen.locator('circle').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(42);
  });

  test('should click the button if window.Node is removed', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate('() => { delete window.Node; }');
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click on a span with an inline element inside', async ({ screen }) => {
    await screen.navigate(content(`
      <style>span::before { content: 'q'; }</style>
      <span onclick='window.CLICKED=42'></span>
    `));
    await screen.locator('span').tap();
    expect(await screen.evaluate('CLICKED')).toBe(42);
  });

  for (const [name, style] of [
    ['aligned', ''],
    ['half-aligned', 'margin-left: 20.5px; margin-top: 11.5px;'],
    ['unaligned v1', 'margin-left: 20.23px; margin-top: 11.65px;'],
    ['unaligned v2', 'margin-left: 20.68px; margin-top: 11.13px;'],
    ['unaligned v3', 'margin-left: 20.68px; margin-top: 11.52px;'],
    ['unaligned v4', 'margin-left: 20.15px; margin-top: 11.24px;'],
  ] as const) {
    test(`should click the ${name} 1x1 div`, async ({ screen }) => {
      await screen.navigate(content(`<div style="${style} width: 1px; height: 1px;" onclick="window.__clicked = true"></div>`));
      await screen.locator('div').tap();
      expect(await screen.evaluate('window.__clicked')).toBe(true);
    });
  }

  test('should click the button after navigation', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.locator('button').tap();
    await screen.navigate('/input/button.html');
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click the button after a cross origin navigation', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.locator('button').tap();
    await screen.navigate(`${CROSS}/input/button.html`);
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click when one of inline box children is outside of viewport', async ({ screen }) => {
    await screen.navigate(content(`
      <style>i { position: absolute; top: -1000px; }</style>
      <span onclick='window.CLICKED = 42;'><i>woof</i><b>doggo</b></span>
    `));
    await screen.locator('span').tap();
    expect(await screen.evaluate('CLICKED')).toBe(42);
  });

  test('should click offscreen buttons', async ({ screen }) => {
    await screen.navigate('/offscreenbuttons.html');
    await screen.evaluate('() => { window.messages = []; console.log = (text) => window.messages.push(text); }');
    for (let index = 0; index < 11; ++index) {
      await screen.evaluate('() => window.scrollTo(0, 0)');
      await screen.locator(`#btn${index}`).tap();
    }
    expect(await screen.evaluate('messages')).toEqual(Array.from({ length: 11 }, (_, index) => `button #${index} clicked`));
  });

  test('should waitFor display:none to be gone', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { document.querySelector('button').style.display = 'none'; }");
    let done = false;
    const clicked = screen.locator('button').tap({ timeout: 0 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToClick);
    expect(await screen.evaluate('result')).toBe('Was not clicked');
    expect(done).toBe(false);
    await screen.evaluate("() => { document.querySelector('button').style.display = 'block'; }");
    await clicked;
    expect(done).toBe(true);
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should waitFor visibility:hidden to be gone', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { document.querySelector('button').style.visibility = 'hidden'; }");
    let done = false;
    const clicked = screen.locator('button').tap({ timeout: 0 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToClick);
    expect(await screen.evaluate('result')).toBe('Was not clicked');
    expect(done).toBe(false);
    await screen.evaluate("() => { document.querySelector('button').style.visibility = 'visible'; }");
    await clicked;
    expect(done).toBe(true);
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should waitFor visible when parent is hidden', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { document.querySelector('button').parentElement.style.display = 'none'; }");
    let done = false;
    const clicked = screen.locator('button').tap({ timeout: 0 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToClick);
    expect(done).toBe(false);
    await screen.evaluate("() => { document.querySelector('button').parentElement.style.display = 'block'; }");
    await clicked;
    expect(done).toBe(true);
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should waitFor visible when already visible', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click wrapped links', async ({ screen }) => {
    await screen.navigate('/wrappedlink.html');
    await screen.locator('a').tap();
    expect(await screen.evaluate('__clicked')).toBe(true);
  });

  test('should click on checkbox input and toggle', async ({ screen }) => {
    await screen.navigate('/input/checkbox.html');
    expect(await screen.evaluate('() => window.result.check')).toBe(null);
    await screen.locator('input#agree').tap();
    expect(await screen.evaluate('() => window.result.check')).toBe(true);
    expect(await screen.evaluate('() => window.result.events')).toEqual(['mouseover', 'mouseenter', 'mousemove', 'mousedown', 'mouseup', 'click', 'input', 'change']);
    await screen.locator('input#agree').tap();
    expect(await screen.evaluate('() => window.result.check')).toBe(false);
  });

  test('should click on checkbox label and toggle', async ({ screen }) => {
    await screen.navigate('/input/checkbox.html');
    expect(await screen.evaluate('() => window.result.check')).toBe(null);
    await screen.locator('label[for="agree"]').tap();
    expect(await screen.evaluate('() => window.result.check')).toBe(true);
    expect(await screen.evaluate('() => window.result.events')).toEqual(['click', 'input', 'change']);
    await screen.locator('label[for="agree"]').tap();
    expect(await screen.evaluate('() => window.result.check')).toBe(false);
  });

  test('should scroll and click the button', async ({ screen }) => {
    await screen.navigate('/input/scrollable.html');
    await screen.locator('#button-5').tap();
    expect(await screen.evaluate("() => document.querySelector('#button-5').textContent")).toBe('clicked');
    await screen.locator('#button-80').tap();
    expect(await screen.evaluate("() => document.querySelector('#button-80').textContent")).toBe('clicked');
  });

  test('should scroll and click the button with smooth scroll behavior', async ({ screen }) => {
    await screen.navigate('/input/scrollable.html');
    await screen.evaluate("() => { const style = document.createElement('style'); style.textContent = 'html { scroll-behavior: smooth; }'; document.head.append(style); }");
    for (let index = 0; index < 5; index++) {
      await screen.locator('#button-80').tap();
      expect(await screen.evaluate("() => document.querySelector('#button-80').textContent")).toBe('clicked');
      await screen.locator('#button-20').tap();
      expect(await screen.evaluate("() => document.querySelector('#button-20').textContent")).toBe('clicked');
    }
  });

  test('should double click the button', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { window.double = false; document.querySelector('button').addEventListener('dblclick', () => { window.double = true; }); }");
    await screen.locator('button').doubleTap();
    expect(await screen.evaluate('double')).toBe(true);
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should select the text by triple clicking', async ({ screen }) => {
    await screen.navigate('/input/textarea.html');
    const text = "This is the text that we are going to try to select. Let's see how it goes.";
    await screen.locator('textarea').fill(text);
    await screen.locator('textarea').tap({ count: 3 });
    expect(
      await screen.evaluate(
        "() => { const textarea = document.querySelector('textarea'); return textarea.value.substring(textarea.selectionStart, textarea.selectionEnd); }",
      ),
    ).toBe(text);
  });

  test('should click a partially obscured button', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { const button = document.querySelector('button'); button.textContent = 'Some really long text that will go offscreen'; button.style.position = 'absolute'; button.style.left = '368px'; }");
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click a rotated button', async ({ screen }) => {
    await screen.navigate('/input/rotatedButton.html');
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click the button with px border with offset', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { document.querySelector('button').style.borderWidth = '8px'; }");
    await screen.locator('button').tap({ position: { x: 20, y: 10 } });
    expect(await screen.evaluate('result')).toBe('Clicked');
    expect(await screen.evaluate('offsetX')).toBe(20);
    expect(await screen.evaluate('offsetY')).toBe(10);
  });

  test('should click the button with em border with offset', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { const button = document.querySelector('button'); button.style.borderWidth = '2em'; button.style.fontSize = '12px'; }");
    await screen.locator('button').tap({ position: { x: 20, y: 10 } });
    expect(await screen.evaluate('result')).toBe('Clicked');
    expect(await screen.evaluate('offsetX')).toBe(20);
    expect(await screen.evaluate('offsetY')).toBe(10);
  });

  test('should fire contextmenu event on right click', async ({ screen }) => {
    await screen.navigate('/input/scrollable.html');
    await screen.locator('#button-8').secondaryTap();
    expect(await screen.evaluate("() => document.querySelector('#button-8').textContent")).toBe('context menu');
  });

  test('should click links which cause navigation', async ({ screen }) => {
    await screen.navigate(content('<a href="/empty.html">empty.html</a>'));
    await screen.locator('a').tap();
    await screen.waitForURL('/empty.html');
  });

  test('should click the button inside an iframe', async ({ screen }) => {
    await screen.navigate(content('<div style="width:100px;height:100px">spacer</div><iframe name="button-test" src="/input/button.html"></iframe>'));
    const frame = screen.frameLocator('iframe');
    await frame.locator('button').tap();
    expect(await screen.evaluate("() => document.querySelector('iframe').contentWindow.result")).toBe('Clicked');
  });

  test('should click the button behind sticky header', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 240 });
    await screen.navigate(content(`
      <style>
        * { padding: 0; margin: 0; }
        li { height: 80px; border: 1px solid black; }
        ol { padding-top: 160px; }
        div.fixed { position: fixed; z-index: 1001; width: 100%; background: red; height: 160px; }
      </style>
      <div class=fixed></div>
      <ol>
        <li>hi1</li><li>hi2</li><li>hi3</li><li>hi4</li><li>hi5</li><li>hi6</li><li>hi7</li><li>hi8</li>
        <li id=target onclick="window.__clicked = true">hi9</li>
        <li>hi10</li><li>hi11</li><li>hi12</li><li>hi13</li><li id=li14>hi14</li>
      </ol>
    `));
    await screen.evaluate("() => document.querySelector('#li14').scrollIntoView()");
    await screen.locator('#target').tap();
    expect(await screen.evaluate('() => window.__clicked')).toBe(true);
  });

  test('should click the button behind position:absolute header', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 240 });
    await screen.navigate(content(`
      <style>
        * { padding: 0; margin: 0; }
        li { height: 80px; border: 1px solid black; }
        ol { height: 100vh; overflow: scroll; padding-top: 160px; }
        body { position: relative; }
        div.fixed { position: absolute; top: 0; z-index: 1001; width: 100%; background: red; height: 160px; }
      </style>
      <ol>
        <li>hi1</li><li>hi2</li><li>hi3</li><li>hi4</li><li>hi5</li><li>hi6</li><li>hi7</li><li>hi8</li>
        <li id=target onclick="window.__clicked = true">hi9</li>
        <li>hi10</li><li>hi11</li><li>hi12</li><li>hi13</li><li id=li14>hi14</li>
      </ol>
      <div class=fixed>Overlay</div>
    `));
    await screen.evaluate("() => { const target = document.querySelector('#target'); document.querySelector('ol').scrollTo({ top: target.offsetTop, behavior: 'instant' }); }");
    await screen.locator('#target').tap();
    expect(await screen.evaluate('() => window.__clicked')).toBe(true);
  });

  test('should wait for stable position', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate(`() => {
      const button = document.querySelector('button');
      button.style.transition = 'margin 500ms linear 0s';
      button.style.marginLeft = '200px';
      button.style.borderWidth = '0';
      button.style.width = '200px';
      button.style.height = '20px';
      button.style.display = 'block';
      document.body.style.margin = '0';
    }`);
    await screen.evaluate(giveItAChanceToClick);
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
    expect(await screen.evaluate('pageX')).toBe(300);
    expect(await screen.evaluate('pageY')).toBe(10);
  });

  test('should wait for becoming hit target', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate(`() => {
      const button = document.querySelector('button');
      button.style.borderWidth = '0';
      button.style.width = '200px';
      button.style.height = '20px';
      document.body.style.margin = '0';
      document.body.style.position = 'relative';
      const flyOver = document.createElement('div');
      flyOver.className = 'flyover';
      flyOver.style.position = 'absolute';
      flyOver.style.width = '400px';
      flyOver.style.height = '20px';
      flyOver.style.left = '-200px';
      flyOver.style.top = '0';
      flyOver.style.background = 'red';
      document.body.appendChild(flyOver);
    }`);
    let clicked = false;
    const tap = screen.locator('button').tap({ timeout: 10_000 }).then(() => (clicked = true));
    expect(clicked).toBe(false);
    await screen.evaluate("() => { document.querySelector('.flyover').style.left = '0'; }");
    await screen.evaluate(giveItAChanceToClick);
    expect(clicked).toBe(false);
    await screen.evaluate("() => { document.querySelector('.flyover').style.left = '200px'; }");
    await tap;
    expect(clicked).toBe(true);
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  for (const [name, html, enable] of [
    ['button', '<button onclick="window.__CLICKED=true;" disabled><span>Click target</span></button>', "document.querySelector('button').removeAttribute('disabled')"],
    ['input', '<input onclick="window.__CLICKED=true;" disabled>', "document.querySelector('input').removeAttribute('disabled')"],
  ] as const) {
    test(`should wait for ${name} to be enabled`, async ({ screen }) => {
      await screen.navigate(content(html));
      let done = false;
      const tap = (name === 'button' ? screen.getByText('Click target') : screen.locator(name)).tap({ timeout: 10_000 }).then(() => (done = true));
      await screen.evaluate(giveItAChanceToClick);
      expect(await screen.evaluate('() => window.__CLICKED')).toBeUndefined();
      expect(done).toBe(false);
      await screen.evaluate(`() => { ${enable}; }`);
      await tap;
      expect(await screen.evaluate('__CLICKED')).toBe(true);
    });
  }

  test('should wait for select to be enabled', async ({ screen }) => {
    await screen.navigate(content(`
      <select disabled><option selected>Hello</option></select>
      <script>
        document.querySelector('select').addEventListener('mousedown', event => { window.__CLICKED = true; event.preventDefault(); });
      </script>
    `));
    let done = false;
    const tap = screen.locator('select').tap({ timeout: 10_000 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToClick);
    expect(await screen.evaluate('() => window.__CLICKED')).toBeUndefined();
    expect(done).toBe(false);
    await screen.evaluate("() => { document.querySelector('select').removeAttribute('disabled'); }");
    await tap;
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should click disabled div', async ({ screen }) => {
    await screen.navigate(content('<div onclick="window.__CLICKED=true" disabled>Click target</div>'));
    await screen.getByText('Click target').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should wait for BUTTON to be clickable when it has pointer-events:none', async ({ screen }) => {
    await screen.navigate(content('<button onclick="window.__CLICKED=true" style="pointer-events:none"><span>Click target</span></button>'));
    let done = false;
    const tap = screen.getByText('Click target').tap({ timeout: 10_000 }).then(() => (done = true));
    await screen.evaluate(giveItAChanceToClick);
    expect(await screen.evaluate('() => window.__CLICKED')).toBeUndefined();
    expect(done).toBe(false);
    await screen.evaluate("() => { document.querySelector('button').style.removeProperty('pointer-events'); }");
    await tap;
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should wait for LABEL to be clickable when it has pointer-events:none', async ({ screen }) => {
    await screen.navigate(content('<label onclick="window.__CLICKED=true" style="pointer-events:none"><span>Click target</span></label>'));
    const tap = screen.getByText('Click target').tap({ timeout: 10_000 });
    for (let index = 0; index < 5; ++index) expect(await screen.evaluate('() => window.__CLICKED')).toBeUndefined();
    await screen.evaluate("() => { document.querySelector('label').style.removeProperty('pointer-events'); }");
    await tap;
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should update modifiers correctly', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    const button = screen.locator('button');
    await button.tap({ modifiers: ['Shift'] });
    expect(await screen.evaluate('shiftKey')).toBe(true);
    await button.tap();
    expect(await screen.evaluate('shiftKey')).toBe(false);
    await screen.keyboard.down('Shift');
    await button.tap();
    expect(await screen.evaluate('shiftKey')).toBe(true);
    await screen.keyboard.up('Shift');
    await button.tap();
    expect(await screen.evaluate('shiftKey')).toBe(false);
  });

  test('should retry when element detaches after animation', async ({ screen }) => {
    await screen.navigate('/input/animating-button.html');
    await screen.evaluate('addButton()');
    let clicked = false;
    const tap = screen.locator('button').tap({ timeout: 10_000 }).then(() => (clicked = true));
    expect(clicked).toBe(false);
    expect(await screen.evaluate('window.clicked')).toBeUndefined();
    await screen.evaluate('stopButton(true)');
    await screen.evaluate('addButton()');
    expect(clicked).toBe(false);
    expect(await screen.evaluate('window.clicked')).toBeUndefined();
    await screen.evaluate('stopButton(true)');
    await screen.evaluate('addButton()');
    expect(clicked).toBe(false);
    expect(await screen.evaluate('window.clicked')).toBeUndefined();
    await screen.evaluate('stopButton(false)');
    await tap;
    expect(clicked).toBe(true);
    expect(await screen.evaluate('clicked')).toBe(true);
  });

  test('should retry when element is animating from outside the viewport', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        @keyframes move { from { left: -300px; } to { left: 0; } }
        button { position: absolute; left: -300px; top: 0; bottom: 0; width: 200px; }
        button.animated { animation: 1s linear 1s move forwards; }
      </style>
      <div style="position: relative; width: 300px; height: 300px;">
        <button onclick="window.clicked=true"></button>
      </div>
    `));
    const tap = screen.locator('button').tap({ timeout: 10_000 });
    await screen.evaluate("() => { document.querySelector('button').className = 'animated'; }");
    await tap;
    expect(await screen.evaluate('clicked')).toBe(true);
  });

  test('should dispatch microtasks in order', async ({ screen }) => {
    await screen.navigate(content(`
      <button id=button>Click me</button>
      <script>
        let mutationCount = 0;
        const observer = new MutationObserver((mutationsList) => {
          for (const mutation of mutationsList) ++mutationCount;
        });
        observer.observe(document.body, { attributes: true, childList: true, subtree: true });
        button.addEventListener('mousedown', () => {
          mutationCount = 0;
          document.body.appendChild(document.createElement('div'));
        });
        button.addEventListener('mouseup', () => {
          window.result = mutationCount;
        });
      </script>
    `));
    await screen.locator('button').tap();
    expect(await screen.evaluate('() => window.result')).toBe(1);
  });

  test('should click an offscreen element when scroll-behavior is smooth', async ({ screen }) => {
    await screen.navigate(content(`
      <div style="border: 1px solid black; height: 500px; overflow: auto; width: 500px; scroll-behavior: smooth">
        <button style="margin-top: 2000px" onClick="window.clicked = true">hi</button>
      </div>
    `));
    await screen.locator('button').tap();
    expect(await screen.evaluate('window.clicked')).toBe(true);
  });

  test('should click the button when window.innerWidth is corrupted', async ({ screen }) => {
    await screen.navigate('/input/button.html');
    await screen.evaluate("() => { Object.defineProperty(window, 'innerWidth', { value: 0 }); }");
    await screen.locator('button').tap();
    expect(await screen.evaluate('result')).toBe('Clicked');
  });

  test('should click zero-sized input by label', async ({ screen }) => {
    await screen.navigate(content(`
      <label>
        Click me
        <input onclick="window.__clicked=true" style="width:0;height:0;padding:0;margin:0;border:0;">
      </label>
    `));
    await screen.getByText('Click me').tap();
    expect(await screen.evaluate('window.__clicked')).toBe(true);
  });

  test('should climb dom for inner label with pointer-events:none', async ({ screen }) => {
    await screen.navigate(content('<button onclick="window.__CLICKED=true;"><label style="pointer-events:none">Click target</label></button>'));
    await screen.getByText('Click target').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should climb up to [role=button]', async ({ screen }) => {
    await screen.navigate(content('<div role=button onclick="window.__CLICKED=true;"><div style="pointer-events:none"><span><div>Click target</div></span></div>'));
    await screen.getByText('Click target').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should climb up to a anchor', async ({ screen }) => {
    await screen.navigate(content('<a href="#" onclick="window.__CLICKED=true" id="outer"><div id="intermediate"><div id="inner" style="pointer-events: none">Inner</div></div></a>'));
    await screen.locator('#inner').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should climb up to a [role=link]', async ({ screen }) => {
    await screen.navigate(content('<div role=link onclick="window.__CLICKED=true" id="outer"><div id="inner" style="pointer-events: none">Inner</div></div>'));
    await screen.locator('#inner').tap();
    expect(await screen.evaluate('__CLICKED')).toBe(true);
  });

  test('should click in an iframe with border', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        body, html, iframe { margin: 0; padding: 0; border: none; box-sizing: border-box; }
        iframe { border: 4px solid black; background: gray; margin-left: 33px; margin-top: 24px; width: 400px; height: 400px; }
      </style>
      <iframe srcdoc="
        <style>
          body, html { margin: 0; padding: 0; }
          div { margin-left: 10px; margin-top: 20px; width: 2px; height: 2px; }
        </style>
        <div>Target</div>
        <script>
          document.querySelector('div').addEventListener('click', () => window.top._clicked = true);
        </script>
      "></iframe>
    `));
    await screen.frameLocator('iframe').locator('div').tap();
    expect(await screen.evaluate('window._clicked')).toBe(true);
  });

  test('should click in an iframe with border 2', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        body, html, iframe { margin: 0; padding: 0; border: none; }
        iframe { border: 4px solid black; background: gray; margin-left: 33px; margin-top: 24px; width: 400px; height: 400px; }
      </style>
      <iframe srcdoc="
        <style>
          body, html { margin: 0; padding: 0; }
          div { margin-left: 10px; margin-top: 20px; width: 2px; height: 2px; }
        </style>
        <div>Target</div>
        <script>
          document.querySelector('div').addEventListener('click', () => window.top._clicked = true);
        </script>
      "></iframe>
    `));
    await screen.frameLocator('iframe').locator('div').tap();
    expect(await screen.evaluate('window._clicked')).toBe(true);
  });

  test('should click in a transformed iframe', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        body, html, iframe { margin: 0; padding: 0; border: none; }
        iframe {
          border: 4px solid black; background: gray; margin-left: 33px; margin-top: 24px; width: 400px; height: 400px;
          transform: translate(100px, 100px) scale(1.2) rotate3d(1, 1, 1, 25deg);
        }
      </style>
      <iframe srcdoc="
        <style>
          body, html { margin: 0; padding: 0; }
          div { margin-left: 10px; margin-top: 20px; width: 2px; height: 2px; }
        </style>
        <div>Target</div>
        <script>
          document.querySelector('div').addEventListener('click', () => window.top._clicked = true);
        </script>
      "></iframe>
    `));
    await screen.frameLocator('iframe').locator('div').tap();
    expect(await screen.evaluate('window._clicked')).toBe(true);
  });

  test('should click in a nested transformed iframe', async ({ screen }) => {
    await screen.navigate(content(`
      <style>
        body, html, iframe { margin: 0; padding: 0; box-sizing: border-box; }
        iframe { border: 1px solid black; background: gray; margin-left: 33px; margin-top: 24px; width: 400px; height: 400px; transform: scale(0.8); }
      </style>
      <iframe srcdoc="
        <style>
          body, html, iframe { margin: 0; padding: 0; box-sizing: border-box; }
          iframe { border: 3px solid black; background: gray; margin-left: 18px; margin-top: 14px; width: 200px; height: 200px; transform: scale(0.7); }
        </style>
        <iframe srcdoc='
          <style>
            div { margin-left: 10px; margin-top: 20px; width: 2px; height: 2px; }
          </style>
          <div onclick=&quot;window.top._clicked = true&quot;>Target</div>
        '></iframe>
      "></iframe>
    `));
    await screen.frameLocator('iframe').frameLocator('iframe').locator('div').tap();
    expect(await screen.evaluate('window._clicked')).toBe(true);
  });

  test('should click if opened select covers the button', async ({ screen }) => {
    await screen.navigate(content(`
      <div>
        <select>
          <option>very long text #1</option><option>very long text #2</option><option>very long text #3</option>
          <option>very long text #4</option><option>very long text #5</option><option>very long text #6</option>
        </select>
      </div>
      <div><button onclick="window.__CLICKED=42">clickme</button></div>
    `));
    await screen.locator('select').tap();
    await screen.locator('button').tap();
    expect(await screen.evaluate('window.__CLICKED')).toBe(42);
  });

  test('should fire contextmenu event on right click in correct order', async ({ screen }) => {
    await screen.navigate(content('<button id="target">Click me</button>'));
    await screen.evaluate("() => { window.entries = []; const log = (event) => window.entries.push(event.type); for (const type of ['mousedown', 'mouseup', 'contextmenu']) document.addEventListener(type, log); }");
    await screen.getByRole('button', 'Click me').secondaryTap();
    await expect.poll(() => screen.evaluate('entries')).toEqual(['mousedown', 'contextmenu', 'mouseup']);
  });

  test('should click after a right click', async ({ screen }) => {
    await screen.navigate(content(`
      <button>Click me</button>
      <script>
        const button = document.querySelector('button');
        button.addEventListener('click', () => button.textContent = 'Clicked!');
      </script>
    `));
    await screen.getByRole('button').secondaryTap();
    await screen.getByRole('button').tap();
    await expect(screen.getByRole('button')).toHaveText('Clicked!');
  });

  test('should click into shadow root with slotted div', async ({ screen }) => {
    await screen.navigate(content(`
      <my-button>
        <template shadowrootmode="open"><button onclick="window.__clicked = true"><slot></slot></button></template>
        <div>Foo</div>
      </my-button>
    `));
    await screen.getByRole('button', 'Foo').tap();
    expect(await screen.evaluate('window.__clicked')).toBe(true);
  });

  test('should click shadow root button', async ({ screen }) => {
    await screen.navigate(content(`
      <my-button>
        <template shadowrootmode="open"><button onclick="window.__clicked = true"><slot></slot></button></template>
        <div>Foo</div>
      </my-button>
    `));
    await screen.locator('my-button').tap();
    expect(await screen.evaluate('window.__clicked')).toBe(true);
  });

  test('should click a button that is overlaid by a permission popup', async ({ context, screen }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate(content(`
      <style>body, html { padding: 0; margin: 0; }</style>
      <script>
        window.addEventListener('DOMContentLoaded', () => {
          for (let i = 0; i < 100; ++i) {
            const button = document.createElement('button');
            button.textContent = i;
            button.style.setProperty('width', '50px');
            button.style.setProperty('height', '50px');
            document.body.append(button);
          }
        }, false);
      </script>
    `));
    await screen.evaluate('() => { navigator.geolocation.getCurrentPosition(() => {}); }');
    for (let index = 0; index < 30; ++index) await screen.getByText(String(index), { exact: true }).tap();
  });

  test('should set PointerEvent.pressure on pointerdown', async ({ screen }) => {
    await screen.navigate(content(`
      <button id="target">Click me</button>
      <script>
        window.pressures = [];
        document.addEventListener('pointerdown', e => window.pressures.push(['pointerdown', e.pressure]));
        document.addEventListener('pointerup', e => window.pressures.push(['pointerup', e.pressure]));
      </script>
    `));
    await screen.locator('button').tap();
    expect(await screen.evaluate('() => window.pressures')).toEqual(expect.arrayContaining([
      ['pointerdown', 0.5],
      ['pointerup', 0],
    ]));
  });

  test('should set PointerEvent.pressure on pointermove', async ({ screen }) => {
    await screen.navigate(content(`
      <body style="margin: 0; padding: 0;">
        <div id="target" style="width: 500px; height: 500px; background-color: red;"></div>
        <script>
          window.pressures = [];
          document.addEventListener('pointermove', e => window.pressures.push([e.pressure, e.clientX, e.clientY]));
        </script>
      </body>
    `));
    await screen.locator('div#target').tap();
    await screen.mouse.move(10, 10);
    await screen.mouse.down();
    await screen.mouse.move(250, 250);
    await screen.mouse.up();
    await screen.mouse.move(50, 50);
    expect(await screen.evaluate('() => window.pressures')).toEqual(expect.arrayContaining([
      [0, 250, 250],
      [0, 10, 10],
      [0.5, 250, 250],
      [0, 50, 50],
    ]));
  });
});
