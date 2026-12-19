---
'e2e': patch
---

Fix `--last-failed` so the combined report marks a blocked rerun as `failed` when it carries a non-blockable failure, a run error, or a test that couldn't run because of a limit or failed prerequisite.
