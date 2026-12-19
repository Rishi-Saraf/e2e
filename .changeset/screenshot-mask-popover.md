---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix screenshots on Chromium and Electron picking up the app's own popover styles: a `::backdrop` rule for popovers no longer dims the image, and a page with no secure field to mask no longer matches `:popover-open` while it is captured.
