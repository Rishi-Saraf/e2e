---
'@e2e-dev/bidi': patch
---

Fix Chromium closing and dropping log lines on valid `console` calls with `%` specifiers or percent-encoded URLs.

Chromium console lines in `appLog` now match `web()`.
