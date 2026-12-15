---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Change `context.waitForScreen()` to time out even while the trigger runs, removing the final lookup after a late trigger.

#### Migration

By default, the wait and `tap` use the same action timeout and the wait starts first. Allow time for both the trigger and the popup. Give the click a shorter timeout so it can report its own error first.

```diff
- const popup = await context.waitForScreen(() => pay.tap(), { timeout: 1_000 });
+ const popup = await context.waitForScreen(() => pay.tap({ timeout: 3_000 }), { timeout: 5_000 });
```
