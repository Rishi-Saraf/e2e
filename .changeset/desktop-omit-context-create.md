---
'@e2e-dev/desktop': patch
---

Omit `context.create()` from the inferred desktop context type in `createTest(config)` and `test.extend<{}, {}, typeof config>()`.

Desktop targets host one context per test, so calling `context.create()` on a desktop target is now caught at compile time instead of failing at run time with `UNSUPPORTED_CAPABILITY`.
