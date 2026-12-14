---
'@e2e-dev/mobile': patch
---

When agent-device reports that another view or the soft keyboard covers a target, locator actions in a test, such as `tap()` and `fill()`, retry with a fresh snapshot until the target is uncovered or the action times out. On Android, tapping right after a screen push or while a drawer slides away no longer fails right away with `ACTION_FAILED`. If the target stays covered, the action fails with `ACTION_FAILED` and the same message and hint as before. Live agent actions and agent steps replayed from the cache still fail right away with that message.
