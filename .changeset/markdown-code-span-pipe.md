---
'e2e': patch
---

The markdown summary (`summary.md`, and the pull request comment `@e2e-dev/github` posts) and each test's `trace.md` show a `|` inside code as written. A code span escaped it as `\|` everywhere, but GitHub drops that backslash only in a table cell, so a failure line read `` `locator.tap getByText(/Sign in\|Log in/)` ``. Table cells still escape it.
