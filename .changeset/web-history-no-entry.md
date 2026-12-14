---
'@e2e-dev/web': minor
---

**Breaking:** Change `context.back()`, `context.forward()`, `app.back()`, and the agent's `back` to fail with `ACTION_FAILED` when a `web()` tab has no page in that direction.

The URL stays the same, and `web()` now matches `bidi()`. Before, these calls resolved without moving, so a test could pass on the wrong page.

#### Migration

A test that calls `back()` or `forward()` with nowhere to go now fails. Remove the call, or navigate to a page first so there is one to go to.

```diff
  await context.goto('/orders');
- await context.forward();
```

See [reload, back, forward](https://e2e.com/docs/reference/web#reload-back-forward).
