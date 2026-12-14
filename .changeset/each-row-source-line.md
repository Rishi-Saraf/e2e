---
'e2e': patch
---

A `test.each` or `test.for` table that wraps onto more lines now reports its rows at the line the call opens on, the line `file:line` selects. Before, they pointed at the `])(` line. A table kept in a variable and called later in the same scope reports the table's line; one made in a helper or another module still reports the line that calls it.
