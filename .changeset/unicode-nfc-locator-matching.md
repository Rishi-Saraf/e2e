---
'@e2e-dev/core': patch
---

Fix locator matching (`getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId`, `getByDisplayValue`, `filter`), text assertions (`toHaveText`, `toContainText`, `toHaveAccessibleName`, `toHaveTitle`), and `context.waitForScreen({ title })` / `context.screens({ title })` failing to match decomposed Unicode (NFD) strings and non-breaking spaces (`\u00A0`) from macOS Accessibility APIs against standard NFC queries and regular expressions.
