---
"@e2e-dev/web": patch
---

Fix `dragTo()` on Chromium clicking the source element when it fails because the drop target is covered. The drop target is now waited for before the source is pressed, so the failed drag sends no input.
