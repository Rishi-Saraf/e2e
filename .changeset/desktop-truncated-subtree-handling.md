---
'@e2e-dev/desktop': minor
---

**Breaking:** Fail desktop locators and ref-less double-clicks immediately with `ENGINE_FAILURE` (exit code `3`) instead of retrying until `LOCATOR_NOT_FOUND` (exit code `1`) when a window hits `maxDepth`, the 8,000-element node budget, or an unreadable subtree, and stop false subtree truncation in small macOS windows by ignoring transparent anonymous wrappers for `maxDepth` and falling back when ranged child reads under-return.

#### Migration

```diff
- // Previously timed out with LOCATOR_NOT_FOUND (exit code 1)
- // on windows deeper than maxDepth or over 8,000 elements.
+ // Now fails immediately with ENGINE_FAILURE (exit code 3) naming the
+ // truncation reason. Raise desktop({ maxDepth }) for deep windows, or
+ // update callers that match on LOCATOR_NOT_FOUND to handle ENGINE_FAILURE.
```
