---
'@e2e-dev/web': patch
---

Preserve invalid `Date` values, sparse array holes, shared `ArrayBuffer` references, and typed-array view offsets in Chromium `context.storage` snapshots, and keep those snapshots restorable through Playwright contexts.
