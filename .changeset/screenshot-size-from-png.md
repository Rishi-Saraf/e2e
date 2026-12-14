---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Read screenshot dimensions from the PNG header in core, removing `readPngSize` from `@e2e-dev/core/engine` and `e2e/engine` and dropping `width` and `height` from `ObservationPixels`.

Engines pass optional `scale` or `logicalWidth` (defaulting to `viewport.width`), and kept captures without a readable PNG header fail with `ENGINE_FAILURE`.

#### Migration

```diff
- import { readPngSize } from '@e2e-dev/core/engine';
- const size = readPngSize(data);
- return { pixels: { data, mediaType: 'image/png', width: size.width, height: size.height, scale: size.width / viewport.width } };
+ return { pixels: { data, mediaType: 'image/png' } };
```
