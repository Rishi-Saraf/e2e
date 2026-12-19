---
'@e2e-dev/web': patch
---

Fix Chromium popups opened with `window.open(url, name, 'width=480,height=640')` laying out at the context viewport: such a popup now gets the size it asks for, as in the other browsers. A popup that names no size keeps the context viewport.
