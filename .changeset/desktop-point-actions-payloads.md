---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
---

Fix point-addressed agent actions (`tap_at`, `type_at`, `press_at`, `hover_at`, `drag_at`, `select_at`) to omit redundant screenshot PNGs when resolved by id to a listed accessibility node or refused before dispatching input, while still attaching fresh screenshots for bare-point actions, keyboard fallbacks, and post-dispatch failures.

On `@e2e-dev/desktop` without `physicalInput: true`, refusing coordinate pointer actions on unlisted content now returns an actionable `UNSUPPORTED_CAPABILITY` error pointing to `desktop({ physicalInput: true })`. Custom engines can supply equivalent guidance by implementing the optional `pointerActionHint(kind)` method on `EngineSessionHandle`:

```ts
pointerActionHint: (kind) => (kind === 'tap' ? 'reopen with physicalInput: true' : undefined)
```

See [pointer actions](https://e2e.com/docs/reference/engine#pointer-actions).
