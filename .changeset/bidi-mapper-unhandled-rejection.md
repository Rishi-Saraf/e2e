---
'@e2e-dev/bidi': patch
---

Fix `bidi({ browser: 'chromium' })` closing the browser and dropping log lines on valid `console` calls with `%` specifiers or percent-encoded URLs.

Chromium console lines in `appLog` now match `web()`.
