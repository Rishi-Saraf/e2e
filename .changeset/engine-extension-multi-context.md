---
'@e2e-dev/core': patch
'e2e': patch
---

Infer the context type and `overrides` of the `launch` fixture from the chosen target in tests and setup functions.

A single-context engine can declare `EngineExtensionOf<MyContext, false>` so `createTest(config)` and `test.extend<{}, {}, typeof config>()` require an explicit target for `launch()`.

See [engine extensions](https://e2e.com/docs/reference/engine#extensions).
