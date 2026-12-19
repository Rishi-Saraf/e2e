---
'@e2e-dev/web': patch
---

Fix `window.outerWidth` and `window.outerHeight` on headless Chromium staying at the browser's default window size: the window now follows `web({ viewport })` and `context.setViewport()`, as in the other browsers.
