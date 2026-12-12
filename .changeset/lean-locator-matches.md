---
'@e2e-dev/core': patch
'e2e': patch
---

Fix high memory use when locators such as `screen.getByRole()` match containers with many descendants.
