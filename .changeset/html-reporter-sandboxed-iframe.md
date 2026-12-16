---
'@e2e-dev/html-reporter': patch
---

Add `htmlReport()` and `media: 'screenshots'` for rendering a compact self-contained HTML report in memory (such as for `github({ artifact: htmlReport() })`), and fix hash navigation, search, embedded screenshots, and fullscreen controls inside sandboxed `srcdoc` iframes.

```ts
import { htmlReport, htmlReporter } from '@e2e-dev/html-reporter';
import { github } from '@e2e-dev/github';

export default {
  reporters: ['list', htmlReporter({ media: 'screenshots' }), github({ artifact: htmlReport() })],
};
```

See [HTML report](https://e2e.com/docs/html-report#share-it-from-ci).
