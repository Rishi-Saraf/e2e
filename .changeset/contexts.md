---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
'@e2e-dev/mobile': patch
---

**Breaking:** Pin `screen` and `app` to the first screen (first tab or window) instead of following the active tab or window, and add the `context` and `launch` fixtures for multi-screen and multi-user tests.

A test that opens a popup or second window and reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()` still compiles, but now reads the first screen (same for `context.screen` of a context `launch()` opened). Locators on `screen` that find nothing while another screen is active hint toward `context.waitForScreen()` and `context.screens()`.

#### Migration

```ts
// Before: screen followed the popup
test('pays in the popup', async ({ app, screen, browser }) => {
  await app.open('/cart');
  await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
  await screen.getByRole('button', 'Confirm').tap();
});

// After: each popup or window is its own screen
test('pays in the popup', async ({ screen, context }) => {
  await screen.navigate('/cart');
  const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
  await popup.getByRole('button', 'Confirm').tap();
});
```

- `context.waitForScreen()` does not activate the new screen; call `popup.activate()` before `agent.act()`.
- Tests that open a window in `beforeEach` or read a separate desktop dialog window must grab it with `context.screens({ title })`.
- Rename any custom fixture called `context` or `launch`. Both names now belong to built-in fixtures.

#### Multi-screen, keyboard, and multi-user APIs

- **`context` and screens**: `context.screens({ title, url })`, `context.waitForScreen(() => trigger)`, `context.waitForScreen({ title, url })`, and `context.newScreen()` (web). Each screen exposes `title()`, `isClosed()`, `isActive()`, `activate()`, `close()`, plus `url()`, `locator()`, `evaluate()` on web, and `url()`, `locator()`, `evaluate()`, `reload()` on Electron.
- **`screen.keyboard`**: `type()` and `press()` target focus on that screen (bringing the window forward on desktop); `screen.keyboard.dismiss()` hides the on-screen keyboard on mobile.
- Use the [`launch` fixture](https://e2e.com/docs/reference/context#launch) to add users on the same target or another configured target. Each client has its own `screen`, `agent`, video and recordings. All steps appear in one report.
- List saved sessions in the test's `sessions` option to run their setup tests first. Test filter candidates now expose `setupFiles`.
- **Web**: `context.waitForResponse()`, `waitForRequest()`, and `waitForDownload()` listen across all tabs.

Choose a unique name for each launch, even after closing a client. Names are case-insensitive. The test's own context is `default`. Both `default` and `video` are reserved.

```ts
test('approve login', { targets: ['web'] }, async ({ screen, launch }) => {
  const phone = await launch({ name: 'buyer', target: 'ios' });
  await screen.navigate('/login');
  await phone.app.open();
  await phone.screen.getByRole('button', 'Approve').tap();
  await expect(screen.getByText('Welcome')).toBeVisible();
});
```

#### Removed web tab APIs

Use `context.screens()`, `context.waitForScreen()`, `context.newScreen()` and `WebScreen` in place of `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()` and `BrowserTab`.

#### For engine authors

Declare `screens: { list, focus, close, open? }` and read `EngineCall.screenId` (`FIRST_SCREEN` or an id from `list`). Use `extend()` to add members to `context` and each `screen`. The `launch` fixture reuses the runtime on the same target. `@e2e-dev/web`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now require `@e2e-dev/core` and `e2e` 0.27.0+.
