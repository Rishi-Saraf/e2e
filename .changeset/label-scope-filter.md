---
'@e2e-dev/web': patch
---

Fix exact `getByLabel` locators with `.filter()` after `first()`, `last()`, or `nth()` dropping the filter when used as a parent scope, `filter({ has })`, or `within`.
