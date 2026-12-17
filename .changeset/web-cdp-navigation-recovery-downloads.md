---
'@e2e-dev/web': patch
---

Fix Chromium navigation, download timeout, and persistent CDP disconnect error handling across `screen.reload()`, `screen.back()`, `screen.forward()`, `screen.evaluate()`, `screen.webMcp`, `screen.screenshot()`, and `context.waitForDownload()`.

Dismissed `beforeunload` dialogs, offline error-page reloads, and mid-call WebMCP tab closures now fail or resolve as documented; timed-out downloads release only their own trigger action; and persistent CDP transport drops report `ENGINE_FAILURE` and wait for existing cross-site iframes before returning from reconnect.
