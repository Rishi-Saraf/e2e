---
"@e2e-dev/mobile": patch
---

`provision` no longer opens the pinned app on each device before the run. It boots the device and, on iOS, starts the automation runner. The first `app.open()` launches the app once, with the target's launch arguments and permissions, instead of relaunching an app the warm-up had just opened. Before the first `app.open()` on a device, reading the screen fails with `APP_NOT_OPEN` on iOS, which has no app session yet, and reads whatever is on screen on Android. Start each test with `app.open()`.
