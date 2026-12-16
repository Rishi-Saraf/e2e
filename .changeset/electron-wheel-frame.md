---
'@e2e-dev/electron': patch
---

Fix `screen.mouse.wheel()` resolving before hidden Linux windows (`show: false`) apply the scroll.
