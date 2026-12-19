---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix the first `getByRole()`, `getByLabel()`, or other locator read on Chromium taking tens of seconds on a page with thousands of form controls, such as a table with a checkbox and a button on each row.
