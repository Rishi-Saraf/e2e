---
'@e2e-dev/web': minor
'@e2e-dev/bidi': minor
---

**Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. Only `WebApp` and `BidiApp` expose `app.baseUrl`.

`app.open()` activates an open first tab without changing its URL. Use `screen.navigate('/')` to go home. `app.open({ restart: true })` replaces all tabs in the same browser context. `app.close()` closes every tab and keeps the browser context. Replace `app.open(path)`, `context.goto(path)`, and `screen.goto(path)` with `screen.navigate(path)`. Move `keyboard`, `mouse`, `url()`, `title()`, `evaluate()`, `waitForURL()`, `reload()`, `back()`, and `forward()` from `context` to `screen`. Replace the removed `expect(context)` matchers `toHaveURL`, `toHaveTitle`, and `toHaveClass` with `expect(screen)` to check that screen's tab.

#### Migration

```diff
- test('lists drafts', async ({ context }) => {
-   await context.goto('/drafts');
+ test('lists drafts', async ({ screen }) => {
+   await screen.navigate('/drafts');
  });
```

- `screen.navigate(url, { timeout })` and the initial `app.open()` wait for `DOMContentLoaded` (`'domcontentloaded'` on web, `'interactive'` on BiDi). Use locator assertions for readiness. The deprecated web `browser.goto()` still defaults to `'load'` and accepts `waitUntil`.
- Open the app before calling `context.newScreen(url?)`. Call `navigate()` and `back()` on the tab you want. The `screen` fixture stays on the first tab.
- `FrameScreen` now extends `ScreenScope`. Use the parent screen for navigation and input.
- Use `path` in place of the removed `absolutePath` on web downloads from `waitForDownload()` and `waitForDownloads()`, including on `browser`.
- BiDi removed the `browser` fixture. Replace `BidiBrowser` and `BidiBrowserMembers` with `BidiContext` and `BidiContextMembers`, `BidiBrowserTab` with `BidiScreen`, and `BidiBrowserExpectation` with `BidiExpectation`.
