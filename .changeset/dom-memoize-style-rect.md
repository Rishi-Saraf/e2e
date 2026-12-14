---
'@e2e-dev/dom': patch
---

Memoize `getComputedStyle` and `getBoundingClientRect` per element during a semantic read and skip `getClientRects` when the bounding box is non-empty.
