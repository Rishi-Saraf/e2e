---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

Fix `getByLabel()` matching both a control and a widget that references it through `aria-labelledby`. Queries now use the referenced text first and ignore labels it overrides, so a previously matching lower-priority label can stop matching.
