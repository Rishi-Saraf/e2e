---
"@e2e-dev/mobile": patch
---

Add `context.keyboard.type(text)`, `context.keyboard.press(key)`, and `Backspace` support on iOS and Android.

```ts
await context.keyboard.type('hello');
await context.keyboard.press('Backspace');
```

Locator `press` also now focuses search fields, editable combo boxes, and unclassified iOS fields (Flutter/Compose) before typing.
