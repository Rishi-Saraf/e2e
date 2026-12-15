---
'@e2e-dev/desktop': minor
---

**Breaking:** Stop reading off-screen row contents in macOS lists and tables until scrolled into view.

#### Migration

```diff
- await screen.getByText('Row 150').tap();
+ await screen.getByRole('list').scrollUntilVisible(screen.getByText('Row 150'));
+ await screen.getByText('Row 150').tap();
```

See [Visibility](https://e2e.com/docs/reference/desktop#visibility).
