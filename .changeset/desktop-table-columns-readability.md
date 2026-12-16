---
'@e2e-dev/core': patch
'@e2e-dev/desktop': patch
---

Improve observation readability for desktop tables, summary panels, and navigation sidebars.

Desktop table, grid, and outline cells now include their column header name in observations (`column="..."`) without affecting locator matching, and desktop observations reorder out-of-order static-text summary groups into visual row order while preserving accessibility order for locators. In `e2e mcp` observations, compact, distinctly labeled `treeitem` runs and navigation `listitem` runs stay unfolded up to 30 items.
