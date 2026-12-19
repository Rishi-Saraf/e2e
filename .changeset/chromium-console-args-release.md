---
"@e2e-dev/web": patch
---

Fix Chromium keeping every object a page passes to `console.*` in memory for the life of the page. Logged objects can now be garbage collected once Chromium's own console history drops them.
