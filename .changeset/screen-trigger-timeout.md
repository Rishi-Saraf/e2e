---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Stop waiting in `context.waitForScreen()` when its timeout expires, even if the trigger is still running. A trigger that finishes late no longer gets a final screen lookup.

#### Migration

Allow time for both the trigger and the popup. Give the click a shorter timeout so it can report its own error first.

```diff
- const popup = await context.waitForScreen(() => pay.tap(), { timeout: 1_000 });
+ const popup = await context.waitForScreen(() => pay.tap({ timeout: 3_000 }), { timeout: 5_000 });
```
