---
'@e2e-dev/mobile': patch
---

A test's `screen.tapAt`, `screen.doubleTapAt`, and `screen.swipe({ from, to })` given as numbers now wait out the remaining `transition` budget after the last action, as screen swipes do, so a tap at a point in a modal that is still sliding in lands on the modal. A point placed from a read after the last action (a percentage, `tap({ position })`, `click({ position })`, a replayed `tap_at` or `swipe_at`) is sent at once, as before. The wait counts against the action's timeout: one too short for the rest of the budget fails with `ACTION_FAILED` and sends nothing.
