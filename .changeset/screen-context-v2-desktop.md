---
'@e2e-dev/desktop': minor
---

**Breaking:** Remove the `desktop` fixture and its `Desktop`, `DesktopWindow`, and `WindowMatcher` types.

#### Migration

Use `app.open({ restart: true })` to restart. Replace `app.clearState()` with `context.storage.clear()`, then `app.open()`. Take screenshots and control recordings through `screen`.

Open the app before using a screen. Use `screen.keyboard` for `desktop.keyboard` and `app.close()` for `desktop.closeApp()`. Replace `windows()` with `context.screens()` and `window({ title })` with `context.waitForScreen({ title })`. Use `context.platform` for the OS.

```diff
- test('opens settings', async ({ desktop, screen }) => {
-   await desktop.waitForWindow(() => screen.getByText('Settings').tap());
-   await desktop.keyboard.press('Escape');
-   await desktop.closeApp();
+ test('opens settings', async ({ app, context, screen }) => {
+   await app.open();
+   const settings = await context.waitForScreen(() => screen.getByText('Settings').tap());
+   await settings.keyboard.press('Escape');
+   await app.close();
  });
```
