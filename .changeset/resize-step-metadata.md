---
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
---

Web records the dimensions passed to a successful `context.setViewport()` call even if the caller changes the size object while the resize is pending. It also records the configured device scale factor. Step reports omit invalid viewport metadata and discard extra fields supplied by an engine.
