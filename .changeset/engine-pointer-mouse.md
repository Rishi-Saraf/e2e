---
"@e2e-dev/core": patch
"e2e": patch
---

Add optional `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`.

Engines that emulate a touchscreen can read `pointer === 'mouse'` to send mouse clicks for `click()` and `dblclick()` while keeping `tap()` as touch input. Existing engines can ignore it.
