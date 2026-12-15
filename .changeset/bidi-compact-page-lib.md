---
'@e2e-dev/bidi': patch
---

Compact the injected in-page scripts at build time with `@swc-next/transformer`, evict cached document library handles on `browsingContext.navigationStarted`, and scan shadow roots once per read.
