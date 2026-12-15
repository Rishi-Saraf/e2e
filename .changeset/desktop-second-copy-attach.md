---
'@e2e-dev/desktop': patch
---

Improve the error when launching a macOS app that always runs (such as Finder) to point to `desktop({ attach: true })` instead of raw `Launchd job spawn failed`.
