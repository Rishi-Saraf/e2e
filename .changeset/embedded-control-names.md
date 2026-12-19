---
"@e2e-dev/dom": patch
---

Fix row, cell, and other names computed from content dropping the controls inside them: a checkbox now adds its `<label>` text and a file input adds "Choose File", so `getByRole('row', { name: 'Done Audit' })` finds a row whose checkbox is labelled "Done".
