---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Remove `openHost` and its types (`E2EHost`, `E2ESession`, `OpenHostOptions`, `OpenSessionOptions`, `StepRecord`) from `e2e/runner`.

#### Migration

Replace `openHost` with `launch()` from `@e2e-dev/core` and `createAgent()` from `@e2e-dev/core/agent`. Contexts from `launch()` no longer expire after 24.9 days.
