---
'@e2e-dev/bidi': patch
---

Fix `dragTo` so dragging a non-draggable container holding a default-draggable `<a>` or `<img>` (or a refused default-draggable link or image dragged past the drag threshold) falls back to pointer drag without navigating links.
