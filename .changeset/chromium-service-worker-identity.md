---
"@e2e-dev/web": patch
---

Fix service workers on Chromium ignoring `web({ userAgent, locale })`: their requests now send the configured `User-Agent` and `Accept-Language` headers, and `navigator.language` reports the locale. `navigator.userAgent` inside a service worker still reports the browser's own.
