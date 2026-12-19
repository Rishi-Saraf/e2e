---
'@e2e-dev/web': patch
---

Fix `fill()` and `clear()` on incompatible inputs and `setInputFiles()` with too many files in Firefox and WebKit so they fail the test (exit 1). On all three browsers, `screen.navigate()` now fails with `ACTION_FAILED` when the response is HTTP 204 or starts a download.
