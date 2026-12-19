---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` and `locator('role=button[name="Close"]')` now find `<button><img role="presentation" alt="icon">Close</button>`.
