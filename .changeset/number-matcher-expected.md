---
'e2e': patch
---

Fail immediately with `INVALID_ARGUMENT` when passing invalid expected types (such as `undefined`) to `toBeGreaterThan`, `toBeLessThan` (and `OrEqual`), `toBeCloseTo`, `toHaveLength`, or `toHaveCount`.
