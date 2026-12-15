---
'@e2e-dev/bidi': patch
---

Compact the observation `read` wire payload between the page and host by omitting default fields, bit-packing node states, and tuple-encoding geometry.
