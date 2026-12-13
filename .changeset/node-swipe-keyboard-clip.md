---
"@e2e-dev/mobile": patch
---

A `locator.swipe()` on a node that reaches under the soft keyboard now runs inside the part of the node above the keyboard, as `scrollTo` already does. It used to fail with `ENGINE_FAILURE`. When the keyboard covers the whole node, or is up with unknown bounds, the swipe fails with `ACTION_FAILED` before anything is sent.
