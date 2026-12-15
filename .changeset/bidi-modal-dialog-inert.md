---
'@e2e-dev/bidi': patch
'@e2e-dev/dom': patch
---

Fix node actions and DOM modal detection so controls behind an open modal `<dialog>` (including lower stacked and nested modals) are treated as inert consistently across reading and actions.
