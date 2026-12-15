---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `locator.getAttribute()` and `toHaveAttribute` to find an HTML attribute whatever the letter case of its name, as the page does. `getAttribute('tabIndex')` returned `null`, and `not.toHaveAttribute('readOnly')` passed on a read-only field.
