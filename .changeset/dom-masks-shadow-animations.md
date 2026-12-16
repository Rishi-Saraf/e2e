---
'@e2e-dev/dom': patch
---

Fix screenshot masks not stopping animations inside shadow roots, which could move a masked password field or nested document while the screenshot is taken.
