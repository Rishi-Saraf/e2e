---
"@e2e-dev/web": patch
---

Fix calls on a Chromium tab whose renderer crashed waiting out their full timeout. Actions, reads, `screen.title()`, and `screen.evaluate()` in flight or started after the crash now fail at once with `ENGINE_FAILURE` "the page crashed", or `ACTION_FAILED` when the action's input already went out, until `screen.navigate()` or `screen.reload()` loads a new page.
