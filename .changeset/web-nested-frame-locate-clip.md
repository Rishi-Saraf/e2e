---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Fix `frameLocator` chains reporting a visible box for an element that an outer iframe clips. Every frame around the element now clips its box, so locators and agent observations agree on what is visible.
