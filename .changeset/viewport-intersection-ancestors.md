---
"@e2e-dev/electron": patch
"@e2e-dev/bidi": patch
---

Fix `toBeInViewport` reporting the wrong visibility when an ancestor is scaled or rotated, has no box of its own, or is the containing block of a fixed element.
