---
"@e2e-dev/web": patch
---

Fix Chromium console entries in `app.logs` showing a `Date` as `{}` and a `RegExp`, `Map`, `Set`, `URL`, DOM node, or `Promise` as a list of its internal properties. These arguments now print as the browser describes them, such as the date string, `/^\d+$/g`, or `Map(1)`.
