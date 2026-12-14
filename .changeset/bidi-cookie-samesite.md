---
'@e2e-dev/bidi': patch
---

Fix `browser.cookies()` reporting `sameSite: 'None'` for cookies without a `SameSite` attribute on `bidi()` targets (now `'Lax'` on Chromium, omitted on Firefox).
