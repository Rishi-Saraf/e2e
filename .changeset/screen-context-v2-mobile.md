---
'@e2e-dev/mobile': minor
---

**Breaking:** Launch the app with `app.open()` or open a link with `screen.navigate(url)`, and manage the install through `app`.

`app.open()` starts the app or brings it forward. Pass `app.open({ app: 'com.apple.Preferences' })` to open another installed app for one call. Plain `app.open()`, `app.close()`, `app.install()`, and `context.storage.clear()` still use the pinned app. Passing `launchArguments` or `permissions` while the selected app runs fails with `INVALID_ARGUMENT` unless you pass `restart: true`. `screen.navigate(url)` takes a path against `app.linkBase`, an `http(s)` URL, or a custom scheme, and launches the app on the first call; `file:`, `data:`, `javascript:`, `intent:`, `content:`, and similar schemes are refused.

#### Migration

Replace `app.open(path)` with `screen.navigate(path)`, `app.restart()` with `app.open({ restart: true })`, and `app.back()` or `context.back()` with `screen.back()`. Replace the removed `context.openApp(id)` with `app.open({ app: id })` and `context.closeApp()` with `app.close()` for the pinned app.

```diff
  test('opens an order', async ({ app, screen }) => {
-   await device.openLink('shopapp://orders/42');
+   await screen.navigate('/orders/42');
-   await device.installApp(path);
+   await app.install(path);
  });
```

- `app.install()`, `app.uninstall()`, and `app.isInstalled()` replace the deprecated `device.installApp()`, `uninstallApp()`, and `isAppInstalled()`; `app.close()` closes the pinned app. The deprecated `device.openApp()` and `device.closeApp()` still work. `openLink` is removed everywhere.
- `screen.back()`, `screen.locator()`, `screen.keyboard.dismiss()`, and `screen.keyboard.isShown()` replace `device.locator()`, `device.keyboard`, `device.dismissKeyboard()`, and `device.isKeyboardShown()`, which are gone from `context`.
- `context.storage.clear()` leaves the app closed; call `app.open()` to relaunch it.
