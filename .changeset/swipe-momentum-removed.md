---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Remove the `momentum` option from `screen.swipe()`, `locator.swipe()`, and `scrollUntilVisible()`, along with the `Momentum` type. Pass `distance` to set how much of the container to scroll and `duration` to set each touch drag in milliseconds. Swipes default to `distance: 0.5` and `duration: 400`, while each `scrollUntilVisible()` step defaults to `distance: 0.65` and `duration: 800`.

On both web and mobile, `screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the screen's center instead of the whole viewport. Mobile swipes run as one or more touch drags, while web swipes send a single wheel event and ignore `duration`.

#### Migration

Replace `momentum` with `distance`. On web, `'fast'` scrolled 1.5 viewports and `'slow'` scrolled 0.75. Because `distance` caps at `1`, swipe twice on web when you need to travel further than one container. On a device, screen swipes ignored `momentum`, while node swipes scrolled `0.8` of the node's box for `'fast'` and `0.25` for `'slow'`. Lower `duration` on a device if you want a fling.

```diff
  // Web
- await screen.swipe({ direction: 'down', momentum: 'fast' });
+ await screen.swipe({ direction: 'down', distance: 1 });
  // Device
- await list.swipe({ direction: 'down', momentum: 'fast' });
+ await list.swipe({ direction: 'down', distance: 0.8 });
- await screen.scrollUntilVisible(row, { momentum: 'none' });
+ await screen.scrollUntilVisible(row, { distance: 0.5 });
```

For engine authors, `SwipeAction` now requires `distance` and `durationMs` instead of `momentum`. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe) and [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).
