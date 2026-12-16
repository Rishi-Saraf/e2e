---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
'e2e': patch
---

Stop false subtree truncation in small macOS windows (skipping transparent wrappers for `maxDepth` and falling back when ranged child reads under-return), fail desktop locators immediately with the specific truncation reason instead of looping as `node became stale`, preserve `NODE_STALE` error messages in core, and run `e2e mcp` test-line locator probes without retrying stale reads so actions return immediately without suppressing test lines on truncated observations.
