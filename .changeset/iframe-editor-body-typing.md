---
'@e2e-dev/web': patch
---

Fix `pressSequentially()` and `screen.keyboard.type()` failing with `ACTION_FAILED` on the editable `<body>` of an iframe rich-text editor (a `contenteditable` body or a `designMode` document). The text now goes into the editor.
