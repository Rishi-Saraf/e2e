---
'@e2e-dev/mobile': minor
---

**Breaking:** Launch the app with `app.open()` or open a link with `screen.navigate(url)`, and manage the install through `app`.

`app.open()` starts the app or brings it forward. Pass `app.open({ app: 'com.apple.Preferences' })` to open another installed app for one call. Plain `app.open()`, `app.close()`, `app.install()`, and `context.storage.clear()` still use the pinned app. Passing `launchArguments` or `permissions` while the selected app runs fails with `INVALID_ARGUMENT` unless you pass `restart: true`. `screen.navigate(url)` takes a path against `app.linkBase`, an `http(s)` URL, or a custom scheme, and launches the app on the first call; `file:`, `data:`, `javascript:`, `intent:`, `content:`, and similar schemes are refused.

#### Migration

Replace `app.open(path)` with `screen.navigate(path)`, `app.restart()` with `app.open({ restart: true })`, and `app.back()` or `context.back()` with `screen.back()`. Replace the removed `context.openApp(id)` with `app.open({ app: id })` and `context.closeApp()` with `app.close()` for the pinned app.

```diff
- test('opens an order', async ({ device }) => {
-   await device.installApp(path);
-   await device.openLink('shopapp://orders/42');
+ test('opens an order', async ({ app, screen }) => {
+   await app.install(path);
+   await screen.navigate('shopapp://orders/42');
  });
```

- Replace the `device` fixture and `Device` type with `context` and `MobileContext` for device settings. Install and manage apps with `app.install()`, `app.uninstall()` and `app.isInstalled()`.
- Use `screen.back()`, `screen.locator()` and `screen.keyboard` for input. Replace `device.dismissKeyboard()` with `screen.keyboard.dismiss()` and `device.isKeyboardShown()` with `screen.keyboard.isShown()`.
- `context.storage.clear()` leaves the app closed; call `app.open()` to relaunch it.

Use `screen.viewport()` for the dimensions of the screen where you tap. It replaces `device.viewport()`.
