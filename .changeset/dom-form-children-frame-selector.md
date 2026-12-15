---
'@e2e-dev/dom': patch
'@e2e-dev/bidi': patch
---

Fix iframe frame selectors inside a form that has a control named `children`, which produced an invalid `nth-child(0)` path and broke reading and actions inside the frame.
