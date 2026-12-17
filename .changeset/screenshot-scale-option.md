---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Add `scale: 'css' | 'device'` to `toHaveScreenshot` and `expect.toHaveScreenshot` in `e2e.config.ts` to capture native device pixels without downscaling.

```ts
await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay-button.png', {
  scale: 'device',
});
```

See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).
