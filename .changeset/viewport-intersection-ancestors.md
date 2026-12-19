---
"@e2e-dev/electron": patch
---

Fix `toBeInViewport()` misreporting whether an element is in view inside scaled or rotated containers, inside `display: contents` wrappers, or when clipped by `<body>` or `<html>`.

It now matches `@e2e-dev/web` for `position: fixed` elements inside transformed or filtered ancestors, paint containment, nested SVGs, `content-visibility: hidden`, and top-layer dialogs and popovers.
