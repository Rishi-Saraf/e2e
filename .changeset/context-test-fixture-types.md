---
'@e2e-dev/core': patch
'e2e': patch
---

Fix `test.extend<{}, {}, typeof config>()` typing `context` as available in `beforeAll`, `afterAll`, and worker fixtures on stateful engines like `mobile()`.
