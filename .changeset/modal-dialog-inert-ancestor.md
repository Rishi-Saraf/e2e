---
"@e2e-dev/dom": patch
---

Fix `screen.tree()` showing an empty page when a modal `<dialog>` is open inside an `inert` ancestor. The dialog and its controls now appear, as the browser keeps them interactive.
