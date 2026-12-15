---
'@e2e-dev/core': patch
'e2e': patch
---

Add an optional `MultiContext` type parameter to `EngineExtension` in `@e2e-dev/core/engine` and `e2e/engine`, and preserve engine-specific `context` types on `context.create()`.

Single-context engines can set `MultiContext` to `false` so `createTest(config)` and `test.extend<{}, {}, typeof config>()` omit `context.create()` from the context type instead of letting calls fail at run time with `UNSUPPORTED_CAPABILITY`. Existing engines can omit it (`boolean` by default).

See [`EngineExtension`](https://e2e.com/docs/reference/engine#extensions).
