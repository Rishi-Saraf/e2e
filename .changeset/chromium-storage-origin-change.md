---
"@e2e-dev/web": patch
---

Fix `context.storage.get()` and `session.save()` on Chromium sometimes failing with "the browser could not access origin storage" when a tab or frame moved to another origin during the read, such as a silent-renew iframe or a redirect. The storage of the origin it left is now read in the background instead.
