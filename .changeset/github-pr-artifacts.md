---
'@e2e-dev/github': patch
---

Add `artifact` and `comment` options to `github()` to publish an HTML or Markdown report to the pull request's Artifacts tab.

```ts
import { github } from '@e2e-dev/github';
import { htmlReport } from '@e2e-dev/html-reporter';

export default {
  reporters: ['list', github({ artifact: htmlReport() })],
};
```

Pass `htmlReport()` from `@e2e-dev/html-reporter`, `'markdown'`, or any custom `(run, signal) => ({ format, body, name? })` renderer. See [Pull request artifacts](https://e2e.com/docs/github#pull-request-artifacts).
