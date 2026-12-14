---
'@e2e-dev/mobile': patch
---

Fix a test's tap on mobile going out while the screen is still changing, when the target control did not move: a tab bar tap after a push, a tap right after an alert closes, or a tap on Android while the old screen stays listed under a new one. A control is now tapped at once only when a read taken at least 100 ms after the last action shows the same controls in the same places as the screen the action was aimed from. On Android, the first tap after `app.open()` or `screen.navigate()` also waits, up to 2 seconds, for the screen to stop moving. Of several identical controls, an action now finds the same one again by its order on the screen, not the one nearest where it was.
