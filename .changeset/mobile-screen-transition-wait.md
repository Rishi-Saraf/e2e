---
'@e2e-dev/mobile': patch
---

Fix a test's tap on mobile going out while the screen is still changing, when the target control did not move: a tab bar tap after a push, a tap right after an alert closes, or a tap on Android while the old screen stays listed under a new one. A control is now tapped at once only when the whole screen kept its layout since the last action. After `app.open()` or `screen.navigate()`, the `transition` wait counts from the first screen the engine can read, and on Android the first tap also waits, up to 2 seconds, for the screen to stop moving.
