---
'@e2e-dev/desktop': patch
---

Require a target for the desktop `launch` fixture in `createTest(config)` and `test.extend<{}, {}, typeof config>()`.

Desktop targets host one context per test, so calling `launch({ name })` on desktop is now caught at compile time instead of failing at run time with `UNSUPPORTED_CAPABILITY`.
