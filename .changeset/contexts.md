---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': patch
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
'@e2e-dev/mobile': patch
---

**Breaking:** Pin `screen` and `app` to the first screen (first tab or window) instead of following the active tab or window, and introduce the `context` fixture for multi-screen and multi-user tests.

A test that opens a popup or second window and reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()` still compiles, but now reads the first screen (same for `context.screen` from `launch()`). Locators on `screen` that find nothing while another screen is active hint toward `context.waitForScreen()` and `context.screens()`.

#### Migration

```ts
// Before: screen followed the popup
test('pays in the popup', async ({ app, screen, browser }) => {
  await app.open('/cart');
  await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
  await screen.getByRole('button', 'Confirm').tap();
});

// After: each popup or window is its own screen
test('pays in the popup', async ({ app, screen, context }) => {
  await app.open('/cart');
  const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
  await popup.getByRole('button', 'Confirm').tap();
});
```

- `context.waitForScreen()` does not activate the new screen; call `popup.activate()` before `agent.act()` or engine fixtures that target the active screen.
- Tests that open a window in `beforeEach` or read a separate desktop dialog window must grab it with `context.screens({ title })`.
- `context` is now a built-in fixture name; rename any `test.extend()` or engine fixture named `context`.

#### Multi-screen, keyboard, and multi-user APIs

- **`context` and screens**: `context.screens({ title, url })`, `context.waitForScreen(() => trigger)`, `context.waitForScreen({ title, url })`, and `context.newScreen()` (web/bidi). Each screen exposes `title()`, `isClosed()`, `isActive()`, `activate()`, `close()`, plus `url()`, `goto()`, `locator()`, `evaluate()` on web/bidi, and `url()`, `locator()`, `evaluate()`, `reload()` on Electron.
- **`screen.keyboard`**: `type()` and `press()` target focus on that screen (bringing the window forward on desktop); `screen.keyboard.dismiss()` hides the on-screen keyboard on mobile.
- **`context.create({ name, session })`**: creates a second isolated user on web, bidi, Electron, and mobile (with its own `app`, `screen`, `agent`, report steps, video, and recordings). Pair with the new `sessions` test option to run session setup tests first; test filter candidates now expose `setupFiles`.
- **Web and BiDi**: `browser.waitForResponse()`, `waitForRequest()`, and `waitForDownload()` listen across all tabs; BiDi opens a tab on navigation when none is open and fails stale background-tab node ids with retryable `NODE_STALE`.

#### Deprecations (removed no earlier than June 7, 2027)

Deprecated in favor of `context` screens: `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()`, `BrowserTab`, `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, `electron.window()`, `ElectronWindow`, `desktop.windows()`, `desktop.waitForWindow()`, `desktop.window()`, `DesktopWindow`, and `WindowMatcher`.

#### For engine authors

Declare `screens: { list, focus, close, open? }` and read `EngineCall.screenId` (`FIRST_SCREEN` or an id from `list`); `extend()` adds members to `context` and each `screen`, and `context.create()` opens another handle on the same worker. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now require `@e2e-dev/core` and `e2e` 0.27.0+.
