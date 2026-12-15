---
'@e2e-dev/core': patch
'e2e': patch
---

Skip redundant PNG decoding, re-encoding, and RGBA buffer copies in `toHaveScreenshot`, `screen.screenshot({ clip })`, and `locator.screenshot()`: pass unmodified PNG bytes through for byte-equal matches and direct disk writes, crop clipped screenshots on the native thread pool, encode diff PNGs directly in Rust, paint masks in place, and run `readImageInfo` off the event loop.
