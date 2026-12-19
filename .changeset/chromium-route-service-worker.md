---
"@e2e-dev/web": patch
---

Fix `context.route()` on Chromium missing requests that a service worker sends to the network, such as a fetch it forwards with `event.respondWith(fetch(event.request))`. `waitForRequest` and `waitForResponse` still hear page requests only.
