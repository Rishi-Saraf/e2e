---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Fail with `INVALID_CONFIG` when a process loads two different versions of `@e2e-dev/core`.

#### Migration

Align `e2e` and `@e2e-dev/core` to one version and run the project-local `e2e` binary (`npx e2e` / `pnpm exec e2e`).
