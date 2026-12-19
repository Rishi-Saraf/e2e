---
"@e2e-dev/web": patch
---

Fix `screen.navigate(url, { waitUntil: 'networkidle' })` timing out on Chromium when the page starts a dedicated `Worker`.
