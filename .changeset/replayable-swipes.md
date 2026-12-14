---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': minor
---

**Breaking:** Remove the `swipe` tool from `mobileTools()` in favor of the built-in replayable `swipe_at` action.

Agent swipes now replay without model calls (reporting `swipeAt` in `onAction` and emitting `screen.swipe({ from, to })` in `e2e mcp`).

#### Migration

Re-record any cached step containing a `tool swipe` gap in `read-write` mode. `@e2e-dev/mobile` now requires `@e2e-dev/core` and `e2e` 0.27.0+.
