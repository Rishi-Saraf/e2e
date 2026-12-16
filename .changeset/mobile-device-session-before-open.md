---
'@e2e-dev/mobile': patch
---

Fix `context` device commands such as `context.setOrientation()`, `context.home()`, `context.lock()`, `context.unlock()`, and `context.isLocked()` failing with `APP_NOT_OPEN` when called before `app.open()`, including on the first test of a file after a failed test recycles the worker.
