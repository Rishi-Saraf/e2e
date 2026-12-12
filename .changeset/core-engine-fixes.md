---
'@e2e-dev/core': patch
'e2e': patch
---

Fix engine handle lifecycle, retry, timeout, and scoped custom locator bugs in `@e2e-dev/core`:

- Honor `retryable: false` on stale-node failures during agent actions and viewport assertions.
- Prevent concurrent session closes from resolving early or dispatching calls after close starts, and handle synchronous throws or reentrant disposal in `revocableHandle`.
- Keep scoped custom locator resolution inside each scope match in `resolveExpression`.
- Preserve `OPERATION_TIMEOUT` abort reasons in `raceAbort` and validate engine handle capabilities at open.
