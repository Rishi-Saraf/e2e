---
'@e2e-dev/web': patch
---

Fix `pressSequentially()` and `screen.keyboard.type()` on Chromium succeeding on a read-only `<input role="combobox">` while the typed text was dropped. They now fail with `ACTION_FAILED`, as on WebKit and Firefox.
