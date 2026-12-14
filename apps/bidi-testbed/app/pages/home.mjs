/** Landing hub listing every BiDi testbed page. */

const SURFACES = [
  {
    path: '/navigation',
    title: 'Navigation & History',
    detail: 'goto (load / domcontentloaded), reload, back, forward, pushState, waitForURL, toHaveURL, toHaveTitle, toHaveClass, evaluate.',
  },
  {
    path: '/login',
    title: 'Authentication & Sessions',
    detail: 'HttpOnly session cookies, localStorage preferences, session.save/restore, and multi-user isolation with launch({ name }).',
  },
  {
    path: '/cookies',
    title: 'Cookies & Storage',
    detail: 'Server + client cookie inspection, context.cookies, setCookies, clearCookies filters, and localStorage sync.',
  },
  {
    path: '/controls',
    title: 'Forms, Controls & Files',
    detail: 'Inputs, secrets, controlled checkboxes/switches, radios, selects, delayed enable, disclosure, tabs, locators, and setInputFiles.',
  },
  {
    path: '/interactions',
    title: 'Pointer, Drag & Scroll',
    detail: 'Tap, doubleTap, secondaryTap, multi-tap, modifiers, hover, longPress, pointer + HTML5 dragTo, point pad, scrollTo, mouse.wheel, and viewport intersection.',
  },
  {
    path: '/keyboard',
    title: 'Keyboard & Focus',
    detail: 'Live key event log, chords, held modifier keys, keyboard.type, and contenteditable editing.',
  },
  {
    path: '/frames',
    title: 'Frames & Shadow DOM',
    detail: 'Same-origin iframe, nested iframe, cross-origin iframe, Open Shadow DOM custom element, and aria-disabled shadow host.',
  },
  {
    path: '/tabs',
    title: 'Tabs & Popups',
    detail: 'window.open popups, delayed popups, target=_blank, opener communication, localStorage sync, and background-tab actions.',
  },
  {
    path: '/dialogs',
    title: 'Native Dialogs',
    detail: 'alert, confirm, prompt with defaultValue, chained dialogs, delayed dialogs, and beforeunload.',
  },
  {
    path: '/visual',
    title: 'Viewport, Screenshots & Masking',
    detail: 'Responsive viewport breakpoints, full-page bands, password field masking (main doc + iframe), and console/network events.',
  },
  {
    path: '/app-patterns',
    title: 'Real-World App Patterns',
    detail: 'Native modal &lt;dialog&gt; &amp; stacked modals, sticky header occlusion, async skeletons, re-renders, optimistic checkboxes, animated drawer, ARIA combobox, SVG &amp; transforms.',
  },
  {
    path: '/forms',
    title: 'Advanced Forms & Inputs',
    detail: 'HTML5 number/date/time/color/range, multiline textarea, rich contenteditable, Unicode/emoji, sr-only/display:none checkboxes, optgroups, disabled fieldset, validation, file upload edge cases.',
  },
  {
    path: '/components',
    title: 'Components, Shadow DOM & Frames',
    detail: 'Light-DOM overlay on Shadow DOM, closed & nested shadow roots, delegatesFocus, slotted shadow scrollers, below-the-fold cross-origin iframe, srcdoc/dynamic iframes, iframe DnD.',
  },
  {
    path: '/spa-and-session',
    title: 'SPA History, Dialogs & Sessions',
    detail: 'SPA pushState/replaceState/hashchange back & forward, iframe/popup/onload dialogs, auth lifecycle, restart/clearState, Shadow DOM password masking.',
  },
];

export function renderHome() {
  const cards = SURFACES.map(
    ({ path, title, detail }) => `
    <article class="card">
      <h2><a href="${path}">${title}</a></h2>
      <p>${detail}</p>
    </article>`,
  ).join('\n');

  return {
    title: 'BiDi Testbed',
    body: `
      <h1>WebDriver BiDi Testbed</h1>
      <p class="lead">Interactive playground and verification surfaces for <code>@e2e-dev/bidi</code> across Chromium and Firefox.</p>
      <section class="grid" aria-label="Test surfaces">
        ${cards}
      </section>
    `,
  };
}
