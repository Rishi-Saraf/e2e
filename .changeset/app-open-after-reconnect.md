---
"@e2e-dev/web": patch
---

Fix `app.open()` on Chromium navigating the first tab to `app.url`, and losing its state, when it was the first call after a persistent remote browser (`connect.reconnectEndpoint` or an attempt-scoped `BrowserProvider`) dropped its connection. It now reconnects first and keeps the tab's current URL.
