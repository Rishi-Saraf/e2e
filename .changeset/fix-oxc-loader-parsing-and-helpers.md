---
'e2e': patch
---

Fix TypeScript loader edge cases when compiling files with oxc.

String literals and project imports referencing `@oxc-project/runtime` are no longer rewritten, `emitDecoratorMetadata` now follows tsconfig `strictNullChecks`, and parenthesized/spread decorators plus empty `.cts` re-exports report their source locations.
