---
'@e2e-dev/mobile': patch
---

Fix a test's tap on mobile going out while the screen is still changing, when the target control did not move: a tab bar tap after a push, a tap right after an alert closes, or a tap on Android while the old screen stays listed under a new one. A control is now tapped at once only when a read taken at least 100 ms after the last action shows the same controls in the same places as the screen the action was aimed from. On Android, the first tap after `app.open()` or `screen.navigate()` also waits, up to 2 seconds, for the screen to stop moving. When a control found again after a wait has a separate identical one about as near, or identical ones moved under it, the action now sends nothing and its locator resolves again. A control listed inside an identical one, like an iOS text inside its own text element, counts as one.
