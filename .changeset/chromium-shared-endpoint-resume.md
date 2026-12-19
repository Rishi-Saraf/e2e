---
"@e2e-dev/web": patch
---

Fix several workers on one `web({ connect: { cdpEndpoint } })` browser on Chromium letting another worker's new popups and workers run before that worker set them up, which could skip its init scripts and other setup.
