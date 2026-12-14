---
'@e2e-dev/electron': patch
---

Fix `electron.mouse.wheel()` resolving before hidden Linux windows (`show: false`) apply the scroll.
