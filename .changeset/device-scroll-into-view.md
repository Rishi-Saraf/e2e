---
'@e2e-dev/mobile': patch
---

Add `locator.scrollIntoView()` support on mobile devices. When an element is clipped at the edge of its scroll container, it drags the element toward the middle. The agent's `scroll_to` with a node id now works on a device too. See [Mobile scrolling](https://e2e.com/docs/reference/mobile#scrolling).
