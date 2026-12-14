---
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
---

Stop reading PNG screenshot headers in engines, letting `@e2e-dev/core` resolve screenshot dimensions and scale from the returned PNG bytes.
