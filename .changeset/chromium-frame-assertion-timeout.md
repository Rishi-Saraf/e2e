---
"@e2e-dev/web": patch
---

Fix a failing assertion on a `frameLocator()` locator on Chromium sometimes failing with `LOCATOR_NOT_FOUND` ("the frame has no document to read yet") instead of `ASSERTION_FAILED` with the text it observed, when its last read ran out of time before it reached the frame.
