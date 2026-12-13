---
'@e2e-dev/html-reporter': patch
---

Show a test's annotations in the HTML report, rendering an `http` or `https` description as a link.

```ts
test('checkout', { annotation: { type: 'issue', description: 'https://example.com/issues/123' } }, async ({ app }) => {
  await app.open('/checkout');
});
```

See the [`annotation` reference](/reference/test#annotation).
