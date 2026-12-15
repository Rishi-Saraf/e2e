---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'e2e': patch
---

Fix agent replay across browser profiles. The effective browser and viewport now distinguish recordings, as do locale and timezone on web. Previously cached steps for custom profiles may need recording again.
