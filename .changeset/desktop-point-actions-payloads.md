---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
---

Fix point-addressed agent actions (`tap_at`, `type_at`, `press_at`, `hover_at`, `drag_at`, `select_at`) to omit redundant screenshot PNGs when acting on listed accessibility nodes or failing before touching unlisted content, while still attaching screenshots after acting on unlisted content.

On `@e2e-dev/desktop` without `physicalInput: true`, refusing coordinate pointer actions on unlisted content now returns an actionable `UNSUPPORTED_CAPABILITY` error pointing to `desktop({ physicalInput: true })`.
