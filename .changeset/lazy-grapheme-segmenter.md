---
'e2e': patch
---

Start `e2e` commands and runner workers a few milliseconds faster: the grapheme segmenter that measures terminal text is built on first use, not when the reporter loads.
