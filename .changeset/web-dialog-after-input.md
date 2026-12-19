---
'@e2e-dev/web': patch
---

Fix a tap, click, or key press sometimes failing with `ACTION_FAILED` when the page opens an `alert`, `confirm`, or `prompt` from a timer or a finished request just after the input, and the `context.onDialog` handler answers it after the step's timeout. The action now finishes once the dialog opens if the handler has not answered yet.
