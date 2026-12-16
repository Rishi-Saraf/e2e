---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Remove the `momentum` option from `screen.swipe()`, `locator.swipe()`, and `scrollUntilVisible()`, along with the `Momentum` type. Use `distance` to set how much of the container to scroll (default `0.5` for swipes, `0.65` for `scrollUntilVisible` steps) and `duration` to set each touch drag in milliseconds (default `400` and `800`).

`screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the screen's center instead of the whole viewport on both web and mobile. Mobile swipes run as one or more touch drags, while web swipes send a single wheel event and ignore `duration`.

#### Migration

Previously, `momentum: 'fast'` scrolled 1.5 viewports on the web and 0.8 of a device node's box, and `momentum: 'slow'` scrolled 0.75 and 0.25. A device screen swipe ignored `momentum`. Set the same share with `distance`. Since `distance` caps at `1`, swipe twice on the web when you need a longer scroll, and lower `duration` on a device to fling.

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

For engine authors, `SwipeAction` now requires `distance` and `durationMs` and drops `momentum`. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe) and [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).
