---
'@e2e-dev/core': patch
'e2e': patch
---

Speed up single locators such as `screen.getByRole('button')` on engines that search a semantic tree. Scoped and chained locators keep the same lookup path.
