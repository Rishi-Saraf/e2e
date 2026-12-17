---
'@e2e-dev/desktop': patch
---

Add `dragTo` on locators and coordinate drags when `desktop({ physicalInput: true })` is enabled.

```ts
// e2e.config.ts
targets: [{ name: 'mac', engine: desktop({ physicalInput: true }), app: { appPath: 'build/MyApp.app' } }];

// tests/board.e2e.ts
await screen.getByText('Card A').dragTo(screen.getByRole('region', 'Done'));
```

Drags move across interpolated steps and attempt to release the mouse button if cancelled or timed out, failing with `ACTION_FAILED` if posting the release fails. See [Desktop](https://e2e.com/docs/desktop).
