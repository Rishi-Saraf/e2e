---
"@e2e-dev/web": patch
---

Fix screenshots, `context.setNetwork()`, `context.emulateMedia()`, `context.route()`, and `reload()` failing for the rest of a Chromium test with site isolation after a cross-site iframe that held a frame from the page's own site navigated back to the page's site, as 3-D Secure payment flows do.
